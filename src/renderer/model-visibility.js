  // =========================================================================
  // 原生模型下拉列表显示 / 隐藏管理模块
  // - 纯本地 Electron DOM 增强，不触碰提示词、外发请求或官方原版包
  // - 在 [data-testid="model-selector-panel"] 标题栏注入齿轮按钮进入编辑态，
  //   隐藏后的模型同步从下拉列表与 modelNext / modelPrev 快捷键循环中过滤，
  //   当前使用中的模型自动显示 Active 锁定不可隐藏，直达模型预设仍保留可用。
  // =========================================================================
  const MODEL_VIS_STYLE_ID = 'ag-model-visibility-style';
  const MODEL_VIS_LOCAL_STORAGE_KEY = 'ag_hidden_models_v1';
  const MODEL_VIS_MAX_HIDDEN = 200;
  const MODEL_VIS_GEAR_SVG =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="3"></circle>' +
    '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>' +
    '</svg>';

  let hiddenModelsList = [];
  let hiddenModelsSet = new Set();
  let modelVisibilityEditMode = false;
  let modelVisibilityObserver = null;
  let isSyncingModelVisibility = false;
  let modelVisibilityRowMeta = new WeakMap();
  const boundModelVisibilityPanels = new WeakSet();

  function sanitizeHiddenModelsList(raw) {
    const src = raw instanceof Set ? Array.from(raw) : (Array.isArray(raw) ? raw : []);
    const out = [];
    const seen = new Set();
    for (const item of src) {
      if (typeof item !== 'string') continue;
      const key = normalizeModelVisibilityKey(item);
      if (!key || key.length > 160 || seen.has(key)) continue;
      seen.add(key);
      out.push(key);
      if (out.length >= MODEL_VIS_MAX_HIDDEN) break;
    }
    return out;
  }

  function applyHiddenModelsState(nextList) {
    const clean = sanitizeHiddenModelsList(nextList);
    const changed = clean.length !== hiddenModelsList.length || clean.some((k, i) => k !== hiddenModelsList[i]);
    hiddenModelsList = clean;
    hiddenModelsSet = new Set(clean);
    return changed;
  }

  function getHiddenModelsList() {
    return [...hiddenModelsList];
  }

  function getHiddenModelsSet() {
    return hiddenModelsSet;
  }

  function hydrateHiddenModelsPrefs(uiPrefs) {
    if (!uiPrefs || typeof uiPrefs !== 'object' || !Array.isArray(uiPrefs.hiddenModels)) return false;
    const changed = applyHiddenModelsState(uiPrefs.hiddenModels);
    try {
      localStorage?.setItem(MODEL_VIS_LOCAL_STORAGE_KEY, JSON.stringify(hiddenModelsList));
    } catch {}
    if (changed) syncModelVisibilityPanels();
    return changed;
  }

  function persistHiddenModels(nextList) {
    applyHiddenModelsState(nextList);
    userActionSeq++;
    const snapshot = [...hiddenModelsList];
    try {
      localStorage?.setItem(MODEL_VIS_LOCAL_STORAGE_KEY, JSON.stringify(snapshot));
    } catch {}
    try {
      if (typeof window !== 'undefined' && window.__AGContextMeterSettings && typeof window.__AGContextMeterSettings === 'object') {
        window.__AGContextMeterSettings.uiPreferences = {
          ...(window.__AGContextMeterSettings.uiPreferences || {}),
          hiddenModels: snapshot
        };
      }
    } catch {}
    if (typeof saveSettingsPayloadBridge === 'function') {
      void saveSettingsPayloadBridge({ uiPreferences: { hiddenModels: snapshot } });
    }
    syncModelVisibilityPanels();
    return snapshot;
  }

  function setHiddenModelsList(nextList) {
    return persistHiddenModels(nextList);
  }

  function toggleHiddenModel(rawKey, extraMatchKeys = null) {
    const key = normalizeModelVisibilityKey(rawKey);
    if (!key) return getHiddenModelsList();
    const keysToCheck = new Set([key]);
    if (Array.isArray(extraMatchKeys)) {
      for (const k of extraMatchKeys) {
        const nk = normalizeModelVisibilityKey(k);
        if (nk) keysToCheck.add(nk);
      }
    }
    const currentlyHidden = Array.from(keysToCheck).some(k => hiddenModelsSet.has(k));
    const next = currentlyHidden
      ? hiddenModelsList.filter(k => !keysToCheck.has(k))
      : [...hiddenModelsList, key];
    return persistHiddenModels(next);
  }

  function showAllHiddenModels() {
    if (!hiddenModelsList.length) return [];
    return persistHiddenModels([]);
  }

  // 启动时优先从宿主持久化快照恢复，无快照时回退 localStorage
  (() => {
    const bootUi = (typeof window !== 'undefined' && window.__AGContextMeterSettings?.uiPreferences) || null;
    if (Array.isArray(bootUi?.hiddenModels)) {
      applyHiddenModelsState(bootUi.hiddenModels);
      return;
    }
    try {
      const saved = localStorage?.getItem(MODEL_VIS_LOCAL_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) applyHiddenModelsState(parsed);
      }
    } catch {}
  })();

  function ensureModelVisibilityStyles() {
    try {
      if (typeof document === 'undefined' || !document.head) return;
      if (document.getElementById(MODEL_VIS_STYLE_ID)) return;
      const styleEl = document.createElement('style');
      styleEl.id = MODEL_VIS_STYLE_ID;
      styleEl.textContent =
        '[data-testid="model-selector-header"][data-hakimi-vis-header="true"]{' +
        'display:flex!important;align-items:center!important;gap:6px!important;' +
        '}' +
        '[data-hakimi-vis-el="badge"]{' +
        'display:inline-flex;align-items:center;padding:1px 6px;border-radius:5px;' +
        'font-size:11px;line-height:1.3;font-weight:500;letter-spacing:0;' +
        'background:color-mix(in srgb,currentColor 12%,transparent);' +
        'color:var(--muted-foreground,inherit);white-space:nowrap;user-select:none;' +
        '}' +
        '[data-hakimi-vis-el="badge"][hidden]{display:none!important}' +
        '[data-hakimi-vis-el="actions"]{' +
        'margin-left:auto;display:inline-flex;align-items:center;gap:6px;flex-shrink:0;' +
        '}' +
        '[data-hakimi-vis-el="hidden-count"],[data-hakimi-vis-el="show-all"]{' +
        'border:0;margin:0;padding:1px 5px;border-radius:5px;background:transparent;' +
        'color:var(--muted-foreground,inherit);font:inherit;font-size:11.5px;font-weight:500;' +
        'line-height:1.3;cursor:pointer;white-space:nowrap;opacity:0.78;' +
        'transition:opacity .14s ease,background-color .14s ease,color .14s ease;' +
        '}' +
        '[data-hakimi-vis-el="hidden-count"]:hover,[data-hakimi-vis-el="show-all"]:hover{' +
        'opacity:1;color:var(--foreground,inherit);background:var(--secondary,rgba(128,128,128,0.16));' +
        '}' +
        '[data-hakimi-vis-el="hidden-count"][hidden],[data-hakimi-vis-el="show-all"][hidden]{display:none!important}' +
        '[data-hakimi-vis-el="gear"]{' +
        'display:inline-flex;align-items:center;justify-content:center;' +
        'width:22px;height:22px;padding:0;margin:0;border:0;border-radius:6px;' +
        'background:transparent;color:var(--muted-foreground,inherit);cursor:pointer;flex-shrink:0;' +
        'opacity:0.72;transition:opacity .14s ease,background-color .14s ease,color .14s ease;' +
        '}' +
        '[data-hakimi-vis-el="gear"]:hover{' +
        'opacity:1;color:var(--foreground,inherit);background:var(--secondary,rgba(128,128,128,0.16));' +
        '}' +
        '[data-hakimi-vis-el="gear"][data-active="true"]{' +
        'opacity:1;color:var(--foreground,inherit);background:var(--secondary,rgba(128,128,128,0.22));' +
        '}' +
        '[data-hakimi-model-hidden="true"],[data-hakimi-group-hidden="true"],[data-hakimi-sep-hidden="true"]{' +
        'display:none!important;' +
        '}' +
        '[data-testid="model-selector-panel"][data-hakimi-edit-mode="true"] [data-hakimi-model-row="true"]{' +
        'cursor:pointer!important;' +
        '}' +
        '[data-testid="model-selector-panel"][data-hakimi-edit-mode="true"] [data-hakimi-model-row="true"]:hover{' +
        'background:color-mix(in srgb,var(--secondary,rgba(128,128,128,0.16)) 75%,transparent);' +
        '}' +
        '[data-testid="model-selector-panel"][data-hakimi-edit-mode="true"] [data-hakimi-model-row="true"][data-hakimi-model-active="true"]{' +
        'cursor:default!important;' +
        '}' +
        '[data-testid="model-selector-panel"][data-hakimi-edit-mode="true"] [data-hakimi-model-row="true"][data-hakimi-model-active="true"]:hover{' +
        'background:transparent;' +
        '}' +
        '[data-testid="model-selector-panel"][data-hakimi-edit-mode="true"] [data-hakimi-model-row="true"] > [data-hakimi-native-trailing="true"]{' +
        'display:none!important;' +
        '}' +
        '[data-testid="model-selector-panel"][data-hakimi-edit-mode="true"] [data-hakimi-custom-wrap="true"] > button:not([data-hakimi-model-row="true"]){' +
        'display:none!important;' +
        '}' +
        '[data-testid="model-selector-panel"][data-hakimi-edit-mode="true"] [data-hakimi-model-row="true"][data-hakimi-row-dimmed="true"] > :not([data-hakimi-model-ctrl="true"]){' +
        'opacity:0.4!important;transition:opacity .15s ease;' +
        '}' +
        '[data-hakimi-model-ctrl="true"]{' +
        'margin-left:auto;display:inline-flex;align-items:center;justify-content:flex-end;' +
        'flex-shrink:0;padding-left:8px;' +
        '}' +
        '.ag-mv-active-tag{' +
        'font-size:11.5px;line-height:1.2;font-weight:500;' +
        'color:var(--muted-foreground,#8a8a94);user-select:none;padding:0 2px;' +
        '}' +
        '.ag-mv-switch{' +
        'position:relative;display:inline-flex;align-items:center;box-sizing:border-box;' +
        'width:28px;height:16px;padding:2px;margin:0;border:0;border-radius:999px;cursor:pointer;' +
        'background:color-mix(in srgb,var(--foreground,#a1a1aa) 14%,transparent);' +
        'box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--foreground,#a1a1aa) 20%,transparent);' +
        'transition:background-color .16s ease,box-shadow .16s ease;' +
        '}' +
        '.ag-mv-switch[data-checked="true"]{' +
        'background:color-mix(in srgb,var(--foreground,#e4e4e7) 34%,transparent);' +
        'box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--foreground,#e4e4e7) 28%,transparent);' +
        '}' +
        '.ag-mv-switch-thumb{' +
        'display:block;width:12px;height:12px;border-radius:999px;' +
        'background:color-mix(in srgb,var(--foreground,#a1a1aa) 48%,transparent);' +
        'transform:translateX(0);transition:transform .16s cubic-bezier(0.22,1,0.36,1),background-color .16s ease;' +
        '}' +
        '.ag-mv-switch[data-checked="true"] .ag-mv-switch-thumb{' +
        'background:#ffffff;box-shadow:0 1px 2px rgba(0,0,0,0.32);transform:translateX(12px);' +
        '}';
      document.head.appendChild(styleEl);
    } catch {}
  }

  function isBestOfNSelectorPanel(panel, header) {
    if (!panel) return false;
    if (panel.querySelector?.('[role="menuitemcheckbox"]')) return true;
    const hdrText = String(header?.firstChild?.nodeType === 3 ? header.firstChild.nodeValue : (header?.textContent || '')).trim();
    return /best[\s-]*of[\s-]*n/i.test(hdrText);
  }

  function isNativeTrailingChild(ch, idx) {
    if (!ch || ch.nodeType !== 1) return false;
    if (ch.getAttribute?.('data-hakimi-model-ctrl') === 'true') return false;
    if (ch.hasAttribute?.('data-icon')) return false;
    if (ch.querySelector?.('[data-testid="model-selector-effort-group"], [data-testid="model-selector-orchestrator-model"]')) {
      return false;
    }
    if (ch.querySelector?.('[data-testid="menu-item-check"]')) return true;
    const cls = typeof ch.className === 'string' ? ch.className : '';
    if (cls.includes('ml-auto') && cls.includes('shrink-0')) return true;
    if (idx > 0 && cls.includes('shrink-0') && cls.includes('pl-1')) {
      const txt = String(ch.textContent || '').trim();
      if (!txt || txt === 'chevron_right' || txt === 'check') return true;
    }
    return false;
  }

  function inspectRowFiberSelected(row) {
    if (!row || typeof row !== 'object') return null;
    try {
      const fiberKey = Object.keys(row).find(
        k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
      );
      if (!fiberKey) return null;
      let fiber = row[fiberKey];
      for (let depth = 0; fiber && depth < 6; depth++, fiber = fiber.return) {
        if (typeof fiber.memoizedProps?.selected === 'boolean') {
          return fiber.memoizedProps.selected;
        }
      }
    } catch {}
    return null;
  }

  function collectPanelModelRows(panel, switcherState) {
    if (!panel || typeof panel.querySelectorAll !== 'function') return [];
    const selector =
      '[data-testid="model-selector-effort-group"], ' +
      '[data-testid="model-selector-orchestrator"], ' +
      '[data-testid="model-selector-item"], ' +
      '[data-testid="model-selector-custom-item"]';
    const matches = panel.querySelectorAll(selector);
    const liveModels = Array.isArray(switcherState?.models) ? switcherState.models : [];
    const activeModel = (switcherState?.supported && switcherState.modelIndex >= 0)
      ? liveModels[switcherState.modelIndex] || null
      : null;
    const activeKeys = activeModel ? getModelGroupVisibilityKeys(activeModel) : null;
    const fallbackSelected = !activeKeys && typeof extractHostSelectedModel === 'function'
      ? extractHostSelectedModel()
      : null;
    const fallbackSelectedKey = fallbackSelected
      ? normalizeModelVisibilityKey(fallbackSelected.productLabel || fallbackSelected.rawText || '')
      : '';

    const seenRows = new Set();
    const entries = [];

    for (const node of matches) {
      if (!node) continue;
      const testId = node.getAttribute?.('data-testid') || '';
      const row = testId === 'model-selector-effort-group'
        ? (node.closest?.('[role="menuitem"], .agy-overlay-item, button') || node.parentElement)
        : node;
      if (!row || seenRows.has(row)) continue;
      if (row.closest?.('[data-testid="model-selector-plan-locked-group"]')) continue;
      if (row.getAttribute?.('role') === 'menuitemcheckbox') continue;
      seenRows.add(row);

      let canonicalKey = '';
      let displayLabel = '';
      if (testId === 'model-selector-orchestrator') {
        canonicalKey = 'orchestrator';
        displayLabel = 'Orchestrator';
      } else if (testId === 'model-selector-effort-group') {
        displayLabel = String(node.getAttribute?.('data-model-base') || node.textContent || '').trim();
        canonicalKey = normalizeModelVisibilityKey(displayLabel);
      } else {
        displayLabel = String(row.getAttribute?.('data-model-label') || '').trim();
        canonicalKey = normalizeModelVisibilityKey(displayLabel);
        if (canonicalKey === 'orchestrator') displayLabel = 'Orchestrator';
      }
      if (!canonicalKey) continue;

      const matchKeySet = new Set([canonicalKey]);
      const matchedModel = liveModels.find(m => getModelGroupVisibilityKeys(m).has(canonicalKey)) || null;
      if (matchedModel) {
        for (const k of getModelGroupVisibilityKeys(matchedModel)) matchKeySet.add(k);
      }
      const matchKeys = Array.from(matchKeySet);

      let isActive = false;
      if (activeKeys && activeKeys.size > 0) {
        isActive = matchKeys.some(k => activeKeys.has(k));
      } else {
        const fiberSelected = inspectRowFiberSelected(row);
        if (typeof fiberSelected === 'boolean') {
          isActive = fiberSelected;
        } else if (
          row.querySelector?.('[data-testid="menu-item-check"]') ||
          row.getAttribute?.('aria-checked') === 'true' ||
          row.getAttribute?.('data-selected') === 'true'
        ) {
          isActive = true;
        } else {
          const children = Array.from(row.children || []);
          const hasCheckSpan = children.some(ch => {
            const cls = typeof ch.className === 'string' ? ch.className : '';
            if (!cls.includes('ml-auto') || !cls.includes('shrink-0')) return false;
            const txt = String(ch.textContent || '').trim();
            return txt === 'check' || Boolean(ch.querySelector?.('svg'));
          });
          if (hasCheckSpan) {
            isActive = true;
          } else if (fallbackSelectedKey && matchKeys.includes(fallbackSelectedKey)) {
            isActive = true;
          }
        }
      }

      const isCustom = testId === 'model-selector-custom-item';
      const parentCls = typeof row.parentElement?.className === 'string' ? row.parentElement.className : '';
      const customWrap = isCustom && row.parentElement && parentCls.includes('relative') ? row.parentElement : null;
      const hideTarget = customWrap || row;
      const isHiddenPref = matchKeys.some(k => hiddenModelsSet.has(k));

      entries.push({
        row,
        hideTarget,
        customWrap,
        canonicalKey,
        displayLabel: displayLabel || canonicalKey,
        matchKeys,
        isActive,
        isHiddenPref
      });
    }

    return entries;
  }

  function ensureHeaderControls(header) {
    if (!header) return null;
    header.setAttribute('data-hakimi-vis-header', 'true');

    let badge = header.querySelector?.('[data-hakimi-vis-el="badge"]') || null;
    if (!badge) {
      badge = document.createElement('span');
      badge.setAttribute('data-hakimi-vis-el', 'badge');
      badge.setAttribute('translate', 'no');
      badge.hidden = true;
      header.appendChild(badge);
    }

    let actions = header.querySelector?.('[data-hakimi-vis-el="actions"]') || null;
    if (!actions) {
      actions = document.createElement('span');
      actions.setAttribute('data-hakimi-vis-el', 'actions');
      actions.setAttribute('translate', 'no');
      header.appendChild(actions);
    }

    const stopPointerDown = (e) => {
      e?.stopPropagation?.();
    };
    const stopMouseDown = (e) => {
      e?.preventDefault?.();
      e?.stopPropagation?.();
    };
    const stopPress = (e) => {
      e?.preventDefault?.();
      e?.stopPropagation?.();
    };

    let hiddenCountBtn = actions.querySelector?.('[data-hakimi-vis-el="hidden-count"]') || null;
    if (!hiddenCountBtn) {
      hiddenCountBtn = document.createElement('button');
      hiddenCountBtn.type = 'button';
      hiddenCountBtn.setAttribute('data-hakimi-vis-el', 'hidden-count');
      hiddenCountBtn.setAttribute('translate', 'no');
      hiddenCountBtn.hidden = true;
      hiddenCountBtn.addEventListener('pointerdown', stopPointerDown);
      hiddenCountBtn.addEventListener('mousedown', stopMouseDown);
      hiddenCountBtn.addEventListener('click', (e) => {
        stopPress(e);
        setModelVisibilityEditMode(true);
      });
      actions.appendChild(hiddenCountBtn);
    }

    let showAllBtn = actions.querySelector?.('[data-hakimi-vis-el="show-all"]') || null;
    if (!showAllBtn) {
      showAllBtn = document.createElement('button');
      showAllBtn.type = 'button';
      showAllBtn.setAttribute('data-hakimi-vis-el', 'show-all');
      showAllBtn.setAttribute('translate', 'no');
      showAllBtn.hidden = true;
      showAllBtn.addEventListener('pointerdown', stopPointerDown);
      showAllBtn.addEventListener('mousedown', stopMouseDown);
      showAllBtn.addEventListener('click', (e) => {
        stopPress(e);
        showAllHiddenModels();
      });
      actions.appendChild(showAllBtn);
    }

    let gearBtn = actions.querySelector?.('[data-hakimi-vis-el="gear"]') || null;
    if (!gearBtn) {
      gearBtn = document.createElement('button');
      gearBtn.type = 'button';
      gearBtn.setAttribute('data-hakimi-vis-el', 'gear');
      gearBtn.setAttribute('translate', 'no');
      gearBtn.innerHTML = MODEL_VIS_GEAR_SVG;
      gearBtn.addEventListener('pointerdown', stopPointerDown);
      gearBtn.addEventListener('mousedown', stopMouseDown);
      gearBtn.addEventListener('click', (e) => {
        stopPress(e);
        const nextEdit = !modelVisibilityEditMode;
        setModelVisibilityEditMode(nextEdit);
        if (nextEdit) {
          try { gearBtn.focus?.({ preventScroll: true }); } catch {}
        }
      });
      actions.appendChild(gearBtn);
    }

    return { badge, actions, hiddenCountBtn, showAllBtn, gearBtn };
  }

  function removeRowEditControl(row) {
    const ctrl = row?.querySelector?.('[data-hakimi-model-ctrl="true"]');
    if (ctrl) ctrl.remove();
  }

  function syncRowEditControl(entry) {
    const { row, displayLabel, isActive, isHiddenPref } = entry;
    let ctrl = row.querySelector?.('[data-hakimi-model-ctrl="true"]') || null;
    if (!ctrl) {
      ctrl = document.createElement('span');
      ctrl.setAttribute('data-hakimi-model-ctrl', 'true');
      ctrl.setAttribute('translate', 'no');
      row.appendChild(ctrl);
    }
    if (isActive) {
      let tag = ctrl.querySelector?.('[data-hakimi-vis-active="true"]') || null;
      if (!tag) {
        ctrl.replaceChildren();
        tag = document.createElement('span');
        tag.className = 'ag-mv-active-tag';
        tag.setAttribute('data-hakimi-vis-active', 'true');
        tag.setAttribute('translate', 'no');
        ctrl.appendChild(tag);
      }
      const activeText = t('modelVis.active');
      if (tag.textContent !== activeText) tag.textContent = activeText;
      return;
    }

    const visible = !isHiddenPref;
    let sw = ctrl.querySelector?.('[data-hakimi-vis-toggle="true"]') || null;
    if (!sw) {
      ctrl.replaceChildren();
      sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'ag-mv-switch';
      sw.setAttribute('role', 'switch');
      sw.setAttribute('data-hakimi-vis-toggle', 'true');
      sw.setAttribute('translate', 'no');
      const thumb = document.createElement('span');
      thumb.className = 'ag-mv-switch-thumb';
      sw.appendChild(thumb);
      ctrl.appendChild(sw);
    }
    sw.setAttribute('aria-checked', String(visible));
    sw.setAttribute('data-checked', String(visible));
    sw.setAttribute('aria-label', t('modelVis.toggleAria', { model: displayLabel }));
  }

  function toggleRowEntryVisibility(row) {
    const meta = modelVisibilityRowMeta.get(row);
    if (!meta || meta.isActive) return false;
    toggleHiddenModel(meta.canonicalKey, meta.matchKeys);
    return true;
  }

  function bindPanelEditListeners(panel) {
    if (!panel || boundModelVisibilityPanels.has(panel) || typeof panel.addEventListener !== 'function') return;
    boundModelVisibilityPanels.add(panel);

    const isEdit = () => panel.getAttribute?.('data-hakimi-edit-mode') === 'true';

    const suppressHover = (e) => {
      if (!isEdit()) return;
      if (e.target?.closest?.('[data-hakimi-model-row="true"]')) {
        e.stopPropagation?.();
      }
    };
    const suppressPointerOnly = (e) => {
      if (!isEdit()) return;
      if (e.target?.closest?.('[data-hakimi-model-row="true"]')) {
        e.stopPropagation?.();
      }
    };
    const suppressMouseDown = (e) => {
      if (!isEdit()) return;
      if (e.target?.closest?.('[data-hakimi-model-row="true"]')) {
        e.preventDefault?.();
        e.stopPropagation?.();
      }
    };
    const handleEditClick = (e) => {
      if (!isEdit()) return;
      const row = e.target?.closest?.('[data-hakimi-model-row="true"]');
      if (!row) return;
      e.preventDefault?.();
      e.stopPropagation?.();
      toggleRowEntryVisibility(row);
    };
    const handleEditKeydown = (e) => {
      if (!isEdit()) return;
      if (e.key === 'Escape' || e.code === 'Escape') {
        e.preventDefault?.();
        e.stopPropagation?.();
        setModelVisibilityEditMode(false);
        return;
      }
      if (e.key === 'Enter' || e.key === ' ' || e.code === 'Space') {
        const row = e.target?.closest?.('[data-hakimi-model-row="true"]');
        if (row) {
          e.preventDefault?.();
          e.stopPropagation?.();
          toggleRowEntryVisibility(row);
        }
      }
    };

    panel.addEventListener('pointerenter', suppressHover, true);
    panel.addEventListener('mouseenter', suppressHover, true);
    panel.addEventListener('pointerover', suppressHover, true);
    panel.addEventListener('mouseover', suppressHover, true);
    panel.addEventListener('pointermove', suppressHover, true);
    panel.addEventListener('mousemove', suppressHover, true);
    panel.addEventListener('pointerdown', suppressPointerOnly, true);
    panel.addEventListener('mousedown', suppressMouseDown, true);
    panel.addEventListener('mouseup', suppressPointerOnly, true);
    panel.addEventListener('click', handleEditClick, true);
    panel.addEventListener('keydown', handleEditKeydown, true);
  }

  function syncGroupAndSeparatorVisibility(panel, entries, editMode) {
    // 清理旧的分组/分隔线隐藏标记
    if (typeof panel.querySelectorAll === 'function') {
      for (const el of panel.querySelectorAll('[data-hakimi-group-hidden="true"]')) {
        el.removeAttribute('data-hakimi-group-hidden');
      }
      for (const el of panel.querySelectorAll('[data-hakimi-sep-hidden="true"]')) {
        el.removeAttribute('data-hakimi-sep-hidden');
      }
    }
    if (editMode) return;

    const groupContainers = new Map();
    for (const entry of entries) {
      const container = entry.hideTarget?.parentElement;
      if (!container || container === panel) continue;
      if (container.querySelector?.('[data-testid="model-selector-header"]')) continue;
      let stats = groupContainers.get(container);
      if (!stats) {
        stats = { total: 0, hidden: 0 };
        groupContainers.set(container, stats);
      }
      stats.total++;
      if (entry.isHiddenPref && !entry.isActive) stats.hidden++;
    }

    for (const [container, stats] of groupContainers.entries()) {
      if (stats.total > 0 && stats.hidden === stats.total) {
        const hasUnmanagedChild = Array.from(container.children || []).some(
          ch => ch && ch.getAttribute?.('data-hakimi-model-hidden') !== 'true' && !ch.hidden
        );
        if (!hasUnmanagedChild) {
          container.setAttribute('data-hakimi-group-hidden', 'true');
        }
      }
    }

    // 清理被隐藏分组相邻的孤立分隔线与连续重复分隔线
    const scrollBox = panel.querySelector?.('[data-testid="model-selector-header"]')?.parentElement;
    if (!scrollBox) return;
    const kids = Array.from(scrollBox.children || []);
    const isVisibleNode = (node) => {
      if (!node || node.hidden) return false;
      if (node.getAttribute?.('data-hakimi-group-hidden') === 'true') return false;
      if (node.getAttribute?.('data-hakimi-model-hidden') === 'true') return false;
      if (node.getAttribute?.('data-hakimi-sep-hidden') === 'true') return false;
      if (node.getAttribute?.('data-testid') === 'model-selector-header') return false;
      return true;
    };
    let seenVisibleContent = false;
    let lastVisibleSep = null;
    for (const node of kids) {
      if (!isVisibleNode(node)) continue;
      if (node.getAttribute?.('role') === 'separator') {
        if (!seenVisibleContent || lastVisibleSep) {
          node.setAttribute('data-hakimi-sep-hidden', 'true');
        } else {
          lastVisibleSep = node;
        }
      } else {
        seenVisibleContent = true;
        lastVisibleSep = null;
      }
    }
    if (lastVisibleSep) {
      lastVisibleSep.setAttribute('data-hakimi-sep-hidden', 'true');
    }
  }

  function syncSingleModelVisibilityPanel(panel) {
    const header = panel?.querySelector?.('[data-testid="model-selector-header"]') || null;
    if (!header || isBestOfNSelectorPanel(panel, header) || panel.querySelector?.('[data-testid="model-selector-loading"]')) {
      return { handled: false, totalRows: 0, hiddenRows: 0 };
    }

    const switcherState = typeof inspectHostModelSwitcherState === 'function'
      ? inspectHostModelSwitcherState()
      : null;
    const entries = collectPanelModelRows(panel, switcherState);
    if (!entries.length) {
      return { handled: false, totalRows: 0, hiddenRows: 0 };
    }

    ensureModelVisibilityStyles();
    bindPanelEditListeners(panel);

    const editMode = Boolean(modelVisibilityEditMode);
    if (editMode) panel.setAttribute('data-hakimi-edit-mode', 'true');
    else panel.removeAttribute('data-hakimi-edit-mode');

    let hiddenInPanel = 0;
    for (const entry of entries) {
      const { row, hideTarget, customWrap, canonicalKey, isActive, isHiddenPref } = entry;
      const effectivelyHidden = isHiddenPref && !isActive;
      if (effectivelyHidden) hiddenInPanel++;

      modelVisibilityRowMeta.set(row, entry);
      row.setAttribute('data-hakimi-model-row', 'true');
      row.setAttribute('data-hakimi-model-key', canonicalKey);
      if (isActive) row.setAttribute('data-hakimi-model-active', 'true');
      else row.removeAttribute('data-hakimi-model-active');

      if (customWrap) customWrap.setAttribute('data-hakimi-custom-wrap', 'true');

      if (editMode) {
        hideTarget.removeAttribute('data-hakimi-model-hidden');
        hideTarget.removeAttribute('aria-hidden');
        if (effectivelyHidden) row.setAttribute('data-hakimi-row-dimmed', 'true');
        else row.removeAttribute('data-hakimi-row-dimmed');

        const children = Array.from(row.children || []);
        children.forEach((ch, idx) => {
          if (isNativeTrailingChild(ch, idx)) {
            ch.setAttribute('data-hakimi-native-trailing', 'true');
          } else {
            ch.removeAttribute?.('data-hakimi-native-trailing');
          }
        });
        syncRowEditControl(entry);
      } else {
        row.removeAttribute('data-hakimi-row-dimmed');
        removeRowEditControl(row);
        for (const ch of Array.from(row.children || [])) {
          ch.removeAttribute?.('data-hakimi-native-trailing');
        }
        if (effectivelyHidden) {
          hideTarget.setAttribute('data-hakimi-model-hidden', 'true');
          hideTarget.setAttribute('aria-hidden', 'true');
        } else {
          hideTarget.removeAttribute('data-hakimi-model-hidden');
          hideTarget.removeAttribute('aria-hidden');
        }
      }
    }

    syncGroupAndSeparatorVisibility(panel, entries, editMode);

    const ctrls = ensureHeaderControls(header);
    if (ctrls) {
      ctrls.badge.textContent = t('modelVis.editBadge');
      ctrls.badge.hidden = !editMode;

      const countText = t('modelVis.hiddenCount', { n: hiddenInPanel });
      if (ctrls.hiddenCountBtn.textContent !== countText) ctrls.hiddenCountBtn.textContent = countText;
      ctrls.hiddenCountBtn.hidden = editMode || hiddenInPanel === 0;

      const showAllText = t('modelVis.showAll');
      if (ctrls.showAllBtn.textContent !== showAllText) ctrls.showAllBtn.textContent = showAllText;
      ctrls.showAllBtn.hidden = !editMode || hiddenInPanel === 0;

      const gearTitle = editMode ? t('modelVis.gearDoneTitle') : t('modelVis.gearTitle');
      ctrls.gearBtn.setAttribute('aria-label', gearTitle);
      ctrls.gearBtn.setAttribute('aria-pressed', String(editMode));
      ctrls.gearBtn.setAttribute('data-active', String(editMode));
      ctrls.gearBtn.title = gearTitle;
    }

    return { handled: true, totalRows: entries.length, hiddenRows: hiddenInPanel };
  }

  function syncModelVisibilityPanels() {
    if (state.disposed || isSyncingModelVisibility || typeof document === 'undefined') {
      return { panelCount: 0, totalRows: 0, hiddenRows: 0 };
    }
    isSyncingModelVisibility = true;
    try {
      const panels = typeof document.querySelectorAll === 'function'
        ? Array.from(document.querySelectorAll('[data-testid="model-selector-panel"]'))
        : [];
      if (!panels.length) {
        modelVisibilityEditMode = false;
        return { panelCount: 0, totalRows: 0, hiddenRows: 0 };
      }
      let panelCount = 0;
      let totalRows = 0;
      let hiddenRows = 0;
      for (const panel of panels) {
        const res = syncSingleModelVisibilityPanel(panel);
        if (res.handled) {
          panelCount++;
          totalRows += res.totalRows;
          hiddenRows += res.hiddenRows;
        }
      }
      if (panelCount === 0) modelVisibilityEditMode = false;
      return { panelCount, totalRows, hiddenRows };
    } finally {
      isSyncingModelVisibility = false;
    }
  }

  function setModelVisibilityEditMode(enabled) {
    const next = Boolean(enabled);
    if (next === modelVisibilityEditMode) return modelVisibilityEditMode;
    modelVisibilityEditMode = next;
    syncModelVisibilityPanels();
    return modelVisibilityEditMode;
  }

  function getModelVisibilityStateSnapshot() {
    const panels = typeof document !== 'undefined' && typeof document.querySelectorAll === 'function'
      ? Array.from(document.querySelectorAll('[data-testid="model-selector-panel"]'))
      : [];
    const panel = panels[0] || null;
    const header = panel?.querySelector?.('[data-testid="model-selector-header"]') || null;
    return {
      hiddenModels: getHiddenModelsList(),
      editMode: modelVisibilityEditMode,
      panelOpen: Boolean(panel),
      badgeVisible: Boolean(header?.querySelector?.('[data-hakimi-vis-el="badge"]') && !header.querySelector('[data-hakimi-vis-el="badge"]').hidden),
      showAllVisible: Boolean(header?.querySelector?.('[data-hakimi-vis-el="show-all"]') && !header.querySelector('[data-hakimi-vis-el="show-all"]').hidden),
      hiddenCountText: header?.querySelector?.('[data-hakimi-vis-el="hidden-count"]')?.hidden === false
        ? (header.querySelector('[data-hakimi-vis-el="hidden-count"]').textContent || '')
        : ''
    };
  }

  function isOwnModelVisibilityNode(node) {
    if (!node || node.nodeType !== 1) return false;
    return Boolean(
      node.hasAttribute?.('data-hakimi-vis-el') ||
      node.getAttribute?.('data-hakimi-model-ctrl') === 'true' ||
      node.id === MODEL_VIS_STYLE_ID
    );
  }

  function containsModelSelectorPanel(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.getAttribute?.('data-testid') === 'model-selector-panel') return true;
    return Boolean(node.querySelector?.('[data-testid="model-selector-panel"]'));
  }

  function initModelVisibility() {
    if (state.disposed) return;
    syncModelVisibilityPanels();
    if (modelVisibilityObserver || typeof MutationObserver !== 'function') return;
    const root = document.body || document.documentElement;
    if (!root) return;
    modelVisibilityObserver = new MutationObserver((mutations) => {
      if (state.disposed || isSyncingModelVisibility) return;
      let shouldSync = false;
      for (const m of mutations) {
        if (m.type !== 'childList') continue;
        const target = m.target;
        if (target?.closest?.('[data-hakimi-vis-el], [data-hakimi-model-ctrl="true"]')) continue;
        if (target?.closest?.('[data-testid="model-selector-panel"]')) {
          const allOwn = [...(m.addedNodes || []), ...(m.removedNodes || [])].every(isOwnModelVisibilityNode);
          if (!allOwn) {
            shouldSync = true;
            break;
          }
          continue;
        }
        for (const n of m.addedNodes || []) {
          if (containsModelSelectorPanel(n)) {
            shouldSync = true;
            break;
          }
        }
        if (shouldSync) break;
        for (const n of m.removedNodes || []) {
          if (containsModelSelectorPanel(n)) {
            shouldSync = true;
            break;
          }
        }
        if (shouldSync) break;
      }
      if (shouldSync) {
        // 同步在微任务内执行（首帧绘制前完成），避免打开下拉菜单时隐藏模型闪烁
        syncModelVisibilityPanels();
      }
    });
    try {
      modelVisibilityObserver.observe(root, { childList: true, subtree: true });
    } catch {}
  }

  function disposeModelVisibility() {
    try { modelVisibilityObserver?.disconnect(); } catch {}
    modelVisibilityObserver = null;
    modelVisibilityEditMode = false;
    modelVisibilityRowMeta = new WeakMap();
    try { document.getElementById(MODEL_VIS_STYLE_ID)?.remove?.(); } catch {}
    try {
      if (typeof document.querySelectorAll === 'function') {
        for (const panel of document.querySelectorAll('[data-testid="model-selector-panel"]')) {
          panel.removeAttribute('data-hakimi-edit-mode');
        }
        for (const el of document.querySelectorAll('[data-hakimi-vis-el], [data-hakimi-model-ctrl="true"]')) {
          el.remove?.();
        }
        for (const el of document.querySelectorAll('[data-hakimi-vis-header="true"]')) {
          el.removeAttribute('data-hakimi-vis-header');
        }
        for (const el of document.querySelectorAll('[data-hakimi-model-hidden="true"]')) {
          el.removeAttribute('data-hakimi-model-hidden');
          el.removeAttribute('aria-hidden');
        }
        for (const el of document.querySelectorAll('[data-hakimi-group-hidden="true"]')) {
          el.removeAttribute('data-hakimi-group-hidden');
        }
        for (const el of document.querySelectorAll('[data-hakimi-sep-hidden="true"]')) {
          el.removeAttribute('data-hakimi-sep-hidden');
        }
        for (const el of document.querySelectorAll('[data-hakimi-model-row="true"]')) {
          el.removeAttribute('data-hakimi-model-row');
          el.removeAttribute('data-hakimi-model-key');
          el.removeAttribute('data-hakimi-model-active');
          el.removeAttribute('data-hakimi-row-dimmed');
        }
        for (const el of document.querySelectorAll('[data-hakimi-native-trailing="true"]')) {
          el.removeAttribute('data-hakimi-native-trailing');
        }
        for (const el of document.querySelectorAll('[data-hakimi-custom-wrap="true"]')) {
          el.removeAttribute('data-hakimi-custom-wrap');
        }
      }
    } catch {}
  }
