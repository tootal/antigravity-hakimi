  // =========================================================================
  // 本轮重置周期本机占比：默认关闭（拼车按需开启）、自动观测、百分比校准、预警与极简复制
  // =========================================================================
  const QC_ENABLED_STORAGE_KEY = 'ag_quota_local_share_enabled_v1';
  let quotaLocalShareEnabled = false;
  let currentQuotaCycleSummary = null;
  let qcConfigDrawerOpen = false;
  let qcConfigHydratedSig = '';
  let qcFeedbackTimer = null;
  let qcCopyBtnTimer = null;
  let qcResetConfirmKey = null;
  let qcResetConfirmTimer = null;
  let lastCopiedQuotaCycleReport = '';

  (() => {
    const bootUi = (typeof window !== 'undefined' && window.__AGContextMeterSettings?.uiPreferences) || null;
    if (bootUi && typeof bootUi.quotaLocalShareEnabled === 'boolean') {
      quotaLocalShareEnabled = bootUi.quotaLocalShareEnabled;
      return;
    }
    try {
      const saved = localStorage?.getItem(QC_ENABLED_STORAGE_KEY);
      if (saved === 'true' || saved === 'false') {
        quotaLocalShareEnabled = saved === 'true';
      }
    } catch {}
  })();

  const qcSettingsCardEl = el('quota-share-settings-card');
  const qcSettingsBadgeEl = el('quota-share-settings-badge');
  const qcSettingsToggleBtn = el('btn-toggle-quota-local-share');
  const qcCardEl = el('quota-cycle-card');
  const qcGroupsEl = el('qc-groups');
  const qcFeedbackEl = el('qc-feedback');
  const qcConfigDrawerEl = el('qc-config-drawer');
  const qcCfgGroupsEl = el('qc-cfg-groups');
  const qcBtnCopy = el('btn-qc-copy');
  const qcBtnConfig = el('btn-qc-config');
  const qcBtnResetAll = el('btn-qc-reset-all');
  const qcBtnResetWeights = el('btn-qc-reset-weights');
  const qcBtnSaveConfig = el('btn-qc-save-config');
  const qcInputWIn = el('qc-w-input');
  const qcInputWOut = el('qc-w-output');
  const qcInputWCache = el('qc-w-cache');

  function formatQcPct(pct) {
    const n = Math.max(0, Number(pct) || 0);
    if (n === 0) return '0%';
    if (n >= 10 || Math.abs(n - Math.round(n)) < 0.05) return `${Math.round(n)}%`;
    return `${Number(n.toFixed(1))}%`;
  }

  function formatQcTimeShort(tsOrIso) {
    if (!tsOrIso) return '—';
    const d = new Date(tsOrIso);
    if (Number.isNaN(d.getTime())) return '—';
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const h = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${m}/${day} ${h}:${min}`;
  }

  function formatQcReason(reason) {
    const key = `qc.reason.${reason || 'initial'}`;
    const res = t(key);
    return res !== key ? res : t('qc.reason.initial');
  }

  function showQcFeedback(text, tone = 'ok', ttlMs = 3600) {
    if (!qcFeedbackEl) return;
    if (qcFeedbackTimer) { clearTimeout(qcFeedbackTimer); qcFeedbackTimer = null; }
    if (!text) {
      qcFeedbackEl.hidden = true;
      qcFeedbackEl.textContent = '';
      return;
    }
    qcFeedbackEl.textContent = text;
    qcFeedbackEl.setAttribute('data-tone', tone);
    qcFeedbackEl.hidden = false;
    if (ttlMs > 0) {
      qcFeedbackTimer = setTimeout(() => {
        qcFeedbackTimer = null;
        if (!state.disposed && qcFeedbackEl) {
          qcFeedbackEl.hidden = true;
        }
      }, ttlMs);
    }
  }

  function clearQcResetConfirm() {
    if (qcResetConfirmTimer) { clearTimeout(qcResetConfirmTimer); qcResetConfirmTimer = null; }
    const hadConfirm = qcResetConfirmKey !== null;
    qcResetConfirmKey = null;
    if (qcBtnResetAll) {
      removeClass(qcBtnResetAll, 'is-confirm');
      qcBtnResetAll.textContent = t('qc.btn.resetAll');
    }
    if (hadConfirm && currentQuotaCycleSummary) {
      renderQuotaCycleGroupsList(currentQuotaCycleSummary);
    }
  }

  function armQcResetConfirm(key) {
    if (qcResetConfirmTimer) clearTimeout(qcResetConfirmTimer);
    qcResetConfirmKey = key;
    if (key === '__all__' && qcBtnResetAll) {
      addClass(qcBtnResetAll, 'is-confirm');
      qcBtnResetAll.textContent = t('qc.btn.resetConfirm');
    } else if (currentQuotaCycleSummary) {
      renderQuotaCycleGroupsList(currentQuotaCycleSummary);
    }
    qcResetConfirmTimer = setTimeout(() => {
      qcResetConfirmTimer = null;
      clearQcResetConfirm();
    }, 5000);
  }

  function normalizeQcGroupMatchKey(name) {
    return String(name || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'default';
  }

  function findQuotaCycleGroupForModel(modelCandidates) {
    const summary = currentQuotaCycleSummary;
    if (!summary || summary.supported === false || !Array.isArray(summary.groups) || !summary.groups.length) {
      return null;
    }
    const core = typeof __AGContextMeterCore !== 'undefined' ? __AGContextMeterCore : null;
    if (core && typeof core.findMatchedQuotaGroup === 'function') {
      const pseudoGroups = summary.groups.map(g => ({ displayName: g.displayName, buckets: [] }));
      const matched = core.findMatchedQuotaGroup(modelCandidates, pseudoGroups);
      if (matched) {
        const key = normalizeQcGroupMatchKey(matched.displayName);
        const found = summary.groups.find(g => g.groupKey === key);
        if (found) return found;
      }
    }
    return summary.groups.length === 1 ? summary.groups[0] : null;
  }

  function getGroupLocalPct(g) {
    if (!g || typeof g !== 'object') return 0;
    if (g.localPct != null && Number.isFinite(Number(g.localPct))) return Number(g.localPct);
    if (g.estimatedPct != null && Number.isFinite(Number(g.estimatedPct))) return Number(g.estimatedPct);
    if (g.observedLocalPct != null && Number.isFinite(Number(g.observedLocalPct))) return Number(g.observedLocalPct);
    return 0;
  }

  function buildQuotaCycleCopyText(summary = currentQuotaCycleSummary) {
    if (!summary || !Array.isArray(summary.groups) || !summary.groups.length) return '';
    const lang = typeof getPanelLanguage === 'function' ? getPanelLanguage() : 'zh-CN';
    const isEn = lang === 'en';
    const isTw = lang === 'zh-TW';

    const formatRow = (g) => {
      const localStr = formatQcPct(getGroupLocalPct(g));
      const totalStr = g.accountUsedPct != null ? `${g.accountUsedPct}%` : '--';
      const resetStr = g.resetTime
        ? (isEn
            ? `resets ${formatQcTimeShort(g.resetTime)}`
            : `${typeof formatResetTimeZh === 'function' ? formatResetTimeZh(g.resetTime) : formatQcTimeShort(g.resetTime)} 重置`)
        : '';
      if (isEn) {
        return `${g.displayName}: Local ~${localStr} / Account ${totalStr}${resetStr ? ` (${resetStr})` : ''}`;
      }
      if (isTw) {
        return `${g.displayName}：本機約 ${localStr} / 帳號總 ${totalStr}${resetStr ? `（${resetStr}）` : ''}`;
      }
      return `${g.displayName}：本机约 ${localStr} / 账号总 ${totalStr}${resetStr ? `（${resetStr}）` : ''}`;
    };

    if (summary.groups.length === 1) {
      const prefix = isEn ? 'Local cycle share — ' : (isTw ? '本輪本機用量 — ' : '本轮本机用量 — ');
      return `${prefix}${formatRow(summary.groups[0])}`;
    }

    const header = isEn ? 'Local cycle share:' : (isTw ? '本輪本機用量：' : '本轮本机用量：');
    return [header, ...summary.groups.map(g => `- ${formatRow(g)}`)].join('\n');
  }

  async function copyQuotaCycleReport() {
    const text = buildQuotaCycleCopyText(currentQuotaCycleSummary);
    if (!text) return false;
    lastCopiedQuotaCycleReport = text;
    let copied = false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {}
    if (!copied && typeof document !== 'undefined' && typeof document.execCommand === 'function') {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body?.appendChild(ta);
        ta.select?.();
        copied = Boolean(document.execCommand('copy'));
        ta.remove();
      } catch {}
    }
    if (qcBtnCopy) {
      if (qcCopyBtnTimer) clearTimeout(qcCopyBtnTimer);
      qcBtnCopy.textContent = copied ? t('qc.btn.copied') : t('qc.btn.copyFail');
      qcCopyBtnTimer = setTimeout(() => {
        qcCopyBtnTimer = null;
        if (!state.disposed && qcBtnCopy) qcBtnCopy.textContent = t('qc.btn.copy');
      }, 2200);
    }
    return copied;
  }

  function hydrateQuotaCycleConfigInputs(summary, force = false) {
    if (!summary || !qcCfgGroupsEl) return;
    const w = summary.weights || { input: 1, output: 4, cacheRead: 0.1 };
    const sig = `${currentPanelLanguage}|${summary.accountEmail || ''}|${w.input}:${w.output}:${w.cacheRead}|${(summary.groups || []).map(g => `${g.groupKey}:${g.pctSource || ''}:${g.warnThresholdPct ?? ''}`).join(',')}`;
    if (!force && sig === qcConfigHydratedSig && qcCfgGroupsEl.children.length > 0) return;
    qcConfigHydratedSig = sig;

    if (qcInputWIn) qcInputWIn.value = String(w.input ?? 1);
    if (qcInputWOut) qcInputWOut.value = String(w.output ?? 4);
    if (qcInputWCache) qcInputWCache.value = String(w.cacheRead ?? 0.1);

    qcCfgGroupsEl.replaceChildren();
    for (const g of (summary.groups || [])) {
      const row = document.createElement('div');
      row.className = 'qc-cfg-group-row';
      row.setAttribute('data-group-key', g.groupKey);

      const lbl = document.createElement('span');
      lbl.className = 'qc-cfg-group-lbl';
      lbl.textContent = g.displayName;
      lbl.title = g.displayName;

      const warnInput = document.createElement('input');
      warnInput.className = 'qc-cfg-input';
      warnInput.type = 'number';
      warnInput.min = '0';
      warnInput.max = '100';
      warnInput.step = '1';
      warnInput.setAttribute('data-qc-field', 'warnPct');
      warnInput.setAttribute('data-group-key', g.groupKey);
      warnInput.setAttribute('placeholder', t('qc.cfg.warnPlaceholder'));
      warnInput.value = g.warnThresholdPct != null ? String(g.warnThresholdPct) : '';

      const actualInput = document.createElement('input');
      actualInput.className = 'qc-cfg-input';
      actualInput.type = 'number';
      actualInput.min = '0';
      actualInput.max = '100';
      actualInput.step = '1';
      actualInput.setAttribute('data-qc-field', 'actualPct');
      actualInput.setAttribute('data-group-key', g.groupKey);
      actualInput.setAttribute('placeholder', t('qc.cfg.actualPlaceholder'));
      actualInput.value = '';

      row.appendChild(lbl);
      row.appendChild(warnInput);
      row.appendChild(actualInput);

      if (g.pctSource === 'calibrated') {
        const autoBtn = document.createElement('button');
        autoBtn.className = 'qc-mini-btn';
        autoBtn.type = 'button';
        autoBtn.textContent = t('qc.btn.clearCal');
        autoBtn.title = t('qc.btn.clearCalTip');
        autoBtn.addEventListener('click', () => { void triggerQuotaCycleCalibrate(g.groupKey, { clearReference: true }); });
        row.appendChild(autoBtn);
      } else {
        const spacer = document.createElement('span');
        row.appendChild(spacer);
      }

      qcCfgGroupsEl.appendChild(row);
    }
  }

  function applyUpdatedQuotaCycleSummary(nextSummary) {
    if (!nextSummary || typeof nextSummary !== 'object') return;
    currentQuotaCycleSummary = nextSummary;
    ANTIGRAVITY_TOKEN_DATA.quotaCycleSummary = nextSummary;
    if (ANTIGRAVITY_TOKEN_DATA.rawPayload && typeof ANTIGRAVITY_TOKEN_DATA.rawPayload === 'object') {
      ANTIGRAVITY_TOKEN_DATA.rawPayload.quotaCycleSummary = nextSummary;
    }
    renderQuotaCycleCard(nextSummary, { forceHydrateConfig: qcConfigDrawerOpen });
    if (typeof renderModelQuota === 'function') renderModelQuota(true);
  }

  async function saveQuotaCycleConfigFromUI() {
    const saveApi = typeof window !== 'undefined' ? window.contextMeterAPI?.saveQuotaCycleConfig : null;
    const calApi = typeof window !== 'undefined' ? window.contextMeterAPI?.calibrateQuotaCycle : null;
    if (typeof saveApi !== 'function') {
      showQcFeedback(t('msg.noHostBridge'), 'warn');
      return { ok: false, error: t('msg.noHostBridge') };
    }
    const weights = {
      input: Number(qcInputWIn?.value),
      output: Number(qcInputWOut?.value),
      cacheRead: Number(qcInputWCache?.value)
    };
    const groups = {};
    const pendingActualCalibrations = [];
    if (qcCfgGroupsEl) {
      for (const row of qcCfgGroupsEl.children) {
        const gk = row.getAttribute?.('data-group-key');
        if (!gk) continue;
        const warnEl = row.querySelector?.('[data-qc-field="warnPct"]');
        const actualEl = row.querySelector?.('[data-qc-field="actualPct"]');
        const rawWarn = String(warnEl?.value ?? '').trim();
        const rawActual = String(actualEl?.value ?? '').trim();
        const warnNum = rawWarn !== '' ? Number(rawWarn) : null;
        groups[gk] = {
          warnThresholdPct: Number.isFinite(warnNum) && warnNum > 0 && warnNum <= 100 ? warnNum : null
        };
        if (rawActual !== '') {
          const actualNum = Number(rawActual);
          if (Number.isFinite(actualNum) && actualNum > 0 && actualNum <= 100) {
            pendingActualCalibrations.push({ groupKey: gk, actualPct: actualNum });
          }
        }
      }
    }
    try {
      let lastRes = await saveApi({
        accountEmail: currentQuotaCycleSummary?.accountEmail || undefined,
        weights,
        groups
      });
      if (!lastRes?.ok) {
        showQcFeedback(lastRes?.error || t('msg.unknownErr'), 'warn');
        return lastRes || { ok: false };
      }
      if (pendingActualCalibrations.length && typeof calApi === 'function') {
        for (const item of pendingActualCalibrations) {
          const calRes = await calApi({
            accountEmail: currentQuotaCycleSummary?.accountEmail || undefined,
            groupKey: item.groupKey,
            actualPct: item.actualPct
          });
          if (!calRes?.ok) {
            if (lastRes.summary) applyUpdatedQuotaCycleSummary(lastRes.summary);
            showQcFeedback(calRes?.error || t('msg.unknownErr'), 'warn', 4200);
            return calRes || { ok: false };
          }
          lastRes = calRes;
        }
      }
      if (lastRes.summary) applyUpdatedQuotaCycleSummary(lastRes.summary);
      showQcFeedback(t('qc.cfg.saved'), 'ok');
      return lastRes;
    } catch (err) {
      showQcFeedback(err?.message || t('msg.unknownErr'), 'warn');
      return { ok: false, error: err?.message };
    }
  }

  async function triggerQuotaCycleReset(groupKey = null) {
    const apiFn = typeof window !== 'undefined' ? window.contextMeterAPI?.resetQuotaCycle : null;
    if (typeof apiFn !== 'function') {
      showQcFeedback(t('msg.noHostBridge'), 'warn');
      return { ok: false, error: t('msg.noHostBridge') };
    }
    try {
      const res = await apiFn({
        accountEmail: currentQuotaCycleSummary?.accountEmail || undefined,
        groupKey: groupKey || null
      });
      clearQcResetConfirm();
      if (!res?.ok) {
        showQcFeedback(res?.error || t('msg.unknownErr'), 'warn');
        return res || { ok: false };
      }
      if (res.summary) applyUpdatedQuotaCycleSummary(res.summary);
      showQcFeedback(t('qc.cfg.resetDone'), 'ok');
      return res;
    } catch (err) {
      clearQcResetConfirm();
      showQcFeedback(err?.message || t('msg.unknownErr'), 'warn');
      return { ok: false, error: err?.message };
    }
  }

  async function triggerQuotaCycleCalibrate(groupKey, extra = {}) {
    const apiFn = typeof window !== 'undefined' ? window.contextMeterAPI?.calibrateQuotaCycle : null;
    if (typeof apiFn !== 'function') {
      showQcFeedback(t('msg.noHostBridge'), 'warn');
      return { ok: false, error: t('msg.noHostBridge') };
    }
    try {
      const res = await apiFn({
        accountEmail: currentQuotaCycleSummary?.accountEmail || undefined,
        groupKey,
        ...(extra && typeof extra === 'object' ? extra : {})
      });
      if (!res?.ok) {
        showQcFeedback(res?.error || t('msg.unknownErr'), 'warn', 4200);
        return res || { ok: false };
      }
      if (res.summary) applyUpdatedQuotaCycleSummary(res.summary);
      showQcFeedback(extra?.clearReference ? t('qc.cfg.cleared') : t('qc.cfg.calibrated'), 'ok', 3600);
      return res;
    } catch (err) {
      showQcFeedback(err?.message || t('msg.unknownErr'), 'warn');
      return { ok: false, error: err?.message };
    }
  }

  function renderQuotaCycleGroupsList(summary) {
    if (!qcGroupsEl) return;
    qcGroupsEl.replaceChildren();
    if (!summary || !Array.isArray(summary.groups) || !summary.groups.length) {
      const empty = document.createElement('div');
      empty.className = 'qc-empty';
      empty.textContent = summary?.supported === false ? t('qc.sshUnsupported') : t('qc.empty');
      qcGroupsEl.appendChild(empty);
      return;
    }

    for (const g of summary.groups) {
      const localPct = getGroupLocalPct(g);
      const localPctStr = formatQcPct(localPct);
      const alertState = g.alertLevel || 'none';

      const row = document.createElement('div');
      row.className = 'qc-group-row';
      row.setAttribute('data-group-key', g.groupKey);
      row.setAttribute('data-alert', alertState);

      // Row 1: group name, countdown & reset reason, quick actions
      const top = document.createElement('div');
      top.className = 'qc-group-top';

      const nameWrap = document.createElement('div');
      nameWrap.className = 'qc-group-name-wrap';

      const nameEl = document.createElement('span');
      nameEl.className = 'qc-group-name';
      nameEl.textContent = g.displayName;
      nameWrap.appendChild(nameEl);

      const metaParts = [];
      if (g.resetTime && typeof formatQuotaResetCountdown === 'function') {
        const cd = formatQuotaResetCountdown(g.resetTime);
        if (cd) metaParts.push(cd);
      }
      if (g.resetReason && g.resetReason !== 'initial') {
        metaParts.push(formatQcReason(g.resetReason));
      }
      metaParts.push(t(g.pctSource === 'calibrated' ? 'qc.source.calibrated' : 'qc.source.observed'));

      const metaEl = document.createElement('span');
      metaEl.className = 'qc-group-meta';
      metaEl.textContent = metaParts.join(' · ');
      nameWrap.appendChild(metaEl);

      const rightActions = document.createElement('div');
      rightActions.className = 'qc-group-right';

      const calDrop = g.calibrationDrop != null ? g.calibrationDrop : g.observedAccountDrop;
      if (g.canCalibrate && calDrop && g.pctSource !== 'calibrated') {
        const calBtn = document.createElement('button');
        calBtn.className = 'qc-mini-btn';
        calBtn.type = 'button';
        calBtn.textContent = `⚡ ${t('qc.btn.calibrate')}`;
        calBtn.title = t('qc.btn.calibrateTip', { drop: Math.round(calDrop * 100) });
        calBtn.addEventListener('click', () => { void triggerQuotaCycleCalibrate(g.groupKey); });
        rightActions.appendChild(calBtn);
      }

      const resetBtn = document.createElement('button');
      const isArmed = qcResetConfirmKey === g.groupKey;
      resetBtn.className = `qc-mini-btn${isArmed ? ' is-confirm' : ''}`;
      resetBtn.type = 'button';
      resetBtn.textContent = isArmed ? t('qc.btn.resetConfirm') : '↻';
      resetBtn.title = t('qc.btn.resetGroupTip');
      resetBtn.setAttribute('aria-label', t('qc.btn.resetGroupTip'));
      resetBtn.addEventListener('click', () => {
        if (qcResetConfirmKey === g.groupKey) {
          void triggerQuotaCycleReset(g.groupKey);
        } else {
          armQcResetConfirm(g.groupKey);
        }
      });
      rightActions.appendChild(resetBtn);

      top.appendChild(nameWrap);
      top.appendChild(rightActions);
      row.appendChild(top);

      // Row 2: Prominent percentage hero + account total
      const hero = document.createElement('div');
      hero.className = 'qc-group-hero';

      const heroLeft = document.createElement('div');
      heroLeft.className = 'qc-hero-left';

      const pctEl = document.createElement('span');
      pctEl.className = 'qc-local-pct';
      pctEl.textContent = t('qc.localMain', { pct: localPctStr });
      heroLeft.appendChild(pctEl);

      if ((alertState === 'danger' || alertState === 'warn') && g.warnThresholdPct != null) {
        const pill = document.createElement('span');
        pill.className = 'qc-alert-pill';
        pill.setAttribute('data-alert', alertState);
        pill.textContent = t(alertState === 'danger' ? 'qc.warnTag' : 'qc.nearTag', { warn: g.warnThresholdPct });
        heroLeft.appendChild(pill);
      }

      const heroRight = document.createElement('span');
      heroRight.className = 'qc-hero-right';
      const rightParts = [
        g.accountUsedPct != null ? t('qc.accountTotal', { pct: g.accountUsedPct }) : t('qc.accountUnknown')
      ];
      if (g.warnThresholdPct != null) {
        rightParts.push(t('qc.warnLine', { warn: g.warnThresholdPct }));
      }
      heroRight.textContent = rightParts.join(' · ');

      hero.appendChild(heroLeft);
      hero.appendChild(heroRight);
      row.appendChild(hero);

      // Row 3: Stacked comparison bar (account total underlay + prominent local share overlay + alert tick)
      const track = document.createElement('div');
      track.className = 'qc-bar-track';

      if (g.accountUsedPct != null && g.accountUsedPct > 0) {
        const accBar = document.createElement('div');
        accBar.className = 'qc-bar-account';
        accBar.style.width = `${Math.min(100, Math.max(0, g.accountUsedPct))}%`;
        track.appendChild(accBar);
      }

      const localBar = document.createElement('div');
      localBar.className = 'qc-bar-local';
      localBar.style.width = `${Math.min(100, Math.max(0, localPct))}%`;
      track.appendChild(localBar);

      if (g.warnThresholdPct != null && g.warnThresholdPct > 0 && g.warnThresholdPct < 100) {
        const mark = document.createElement('div');
        mark.className = 'qc-bar-warn-mark';
        mark.style.left = `${g.warnThresholdPct}%`;
        track.appendChild(mark);
      }
      row.appendChild(track);

      qcGroupsEl.appendChild(row);
    }
  }

  function isQuotaLocalShareEnabled() {
    return Boolean(quotaLocalShareEnabled);
  }

  function renderQuotaCycleSettingsUI() {
    if (qcSettingsCardEl) {
      qcSettingsCardEl.hidden = Boolean(getRemoteSshMeta());
    }
    const enabled = Boolean(quotaLocalShareEnabled);
    if (qcSettingsToggleBtn) {
      qcSettingsToggleBtn.setAttribute('aria-checked', String(enabled));
      qcSettingsToggleBtn.setAttribute('data-checked', String(enabled));
    }
    if (qcSettingsBadgeEl) {
      qcSettingsBadgeEl.textContent = t(enabled ? 'settings.quotaShare.badgeOn' : 'settings.quotaShare.badgeOff');
      qcSettingsBadgeEl.className = `key-pill ${enabled ? 'pill-ok' : 'pill-muted'}`;
    }
  }

  function setQuotaLocalShareEnabled(next, persist = true) {
    const val = Boolean(next);
    quotaLocalShareEnabled = val;
    if (persist) {
      userActionSeq++;
      try { localStorage?.setItem(QC_ENABLED_STORAGE_KEY, String(val)); } catch {}
      try {
        if (typeof window !== 'undefined' && window.__AGContextMeterSettings && typeof window.__AGContextMeterSettings === 'object') {
          window.__AGContextMeterSettings.uiPreferences = {
            ...(window.__AGContextMeterSettings.uiPreferences || {}),
            quotaLocalShareEnabled: val
          };
        }
      } catch {}
      if (typeof saveSettingsPayloadBridge === 'function') {
        void saveSettingsPayloadBridge({ uiPreferences: { quotaLocalShareEnabled: val } });
      }
    }
    renderQuotaCycleSettingsUI();
    renderQuotaCycleCard();
    if (typeof renderModelQuota === 'function') renderModelQuota(true);
    return val;
  }

  function hydrateQuotaLocalSharePref(uiPrefs) {
    if (!uiPrefs || typeof uiPrefs !== 'object' || typeof uiPrefs.quotaLocalShareEnabled !== 'boolean') {
      return false;
    }
    const changed = uiPrefs.quotaLocalShareEnabled !== quotaLocalShareEnabled;
    quotaLocalShareEnabled = uiPrefs.quotaLocalShareEnabled;
    try { localStorage?.setItem(QC_ENABLED_STORAGE_KEY, String(quotaLocalShareEnabled)); } catch {}
    renderQuotaCycleSettingsUI();
    if (changed) {
      renderQuotaCycleCard();
      if (typeof renderModelQuota === 'function') renderModelQuota(true);
    }
    return changed;
  }

  qcSettingsToggleBtn?.addEventListener('click', () => {
    setQuotaLocalShareEnabled(!quotaLocalShareEnabled, true);
  });

  function renderQuotaCycleCard(summary = currentQuotaCycleSummary, opts = {}) {
    if (!qcCardEl) return;
    if (summary !== undefined) currentQuotaCycleSummary = summary;
    const data = currentQuotaCycleSummary;
    const isSsh = Boolean(getRemoteSshMeta()) || data?.supported === false;
    if (!quotaLocalShareEnabled || isSsh || !data || !data.ready) {
      qcCardEl.hidden = true;
      return;
    }

    qcCardEl.hidden = false;
    renderQuotaCycleGroupsList(data);
    if (qcConfigDrawerEl) {
      qcConfigDrawerEl.hidden = !qcConfigDrawerOpen;
    }
    if (qcBtnConfig) {
      qcBtnConfig.setAttribute('aria-expanded', String(qcConfigDrawerOpen));
    }
    if (qcConfigDrawerOpen || opts.forceHydrateConfig) {
      hydrateQuotaCycleConfigInputs(data, Boolean(opts.forceHydrateConfig));
    }
  }

  qcBtnCopy?.addEventListener('click', () => { void copyQuotaCycleReport(); });
  qcBtnConfig?.addEventListener('click', () => {
    qcConfigDrawerOpen = !qcConfigDrawerOpen;
    if (qcConfigDrawerEl) qcConfigDrawerEl.hidden = !qcConfigDrawerOpen;
    qcBtnConfig.setAttribute('aria-expanded', String(qcConfigDrawerOpen));
    if (qcConfigDrawerOpen && currentQuotaCycleSummary) {
      hydrateQuotaCycleConfigInputs(currentQuotaCycleSummary, true);
    }
  });
  qcBtnResetAll?.addEventListener('click', () => {
    if (qcResetConfirmKey === '__all__') {
      void triggerQuotaCycleReset(null);
    } else {
      armQcResetConfirm('__all__');
    }
  });
  qcBtnResetWeights?.addEventListener('click', () => {
    if (qcInputWIn) qcInputWIn.value = '1';
    if (qcInputWOut) qcInputWOut.value = '4';
    if (qcInputWCache) qcInputWCache.value = '0.1';
  });
  qcBtnSaveConfig?.addEventListener('click', () => { void saveQuotaCycleConfigFromUI(); });

  function getQuotaCycleSnapshotForTest() {
    return {
      enabled: Boolean(quotaLocalShareEnabled),
      visible: Boolean(qcCardEl && !qcCardEl.hidden),
      configOpen: qcConfigDrawerOpen,
      groupsCount: currentQuotaCycleSummary?.groups?.length || 0,
      lastCopiedReport: lastCopiedQuotaCycleReport,
      summary: currentQuotaCycleSummary
    };
  }

  function disposeQuotaCycle() {
    if (qcFeedbackTimer) { clearTimeout(qcFeedbackTimer); qcFeedbackTimer = null; }
    if (qcCopyBtnTimer) { clearTimeout(qcCopyBtnTimer); qcCopyBtnTimer = null; }
    if (qcResetConfirmTimer) { clearTimeout(qcResetConfirmTimer); qcResetConfirmTimer = null; }
    qcResetConfirmKey = null;
  }
