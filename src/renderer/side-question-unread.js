  // =========================================================================
  // Side Question 完成未读提示与直达模块
  // - 纯前端事件驱动：通过 React Fiber 只读接入宿主 Redux store 与
  //   TrajectoriesContextProvider (Awb)，仅对运行中的 Side Question 临时持流
  //   防 30s GC 断流，流转 IDLE 后立即释放，零轮询、零外发请求拦截。
  // - 视觉区分（柔和靛紫 #a78bfa / #7c3aed）：
  //   · 仅主会话完成：原生 6px 实心蓝点
  //   · 仅 Side Question 完成：9px 靛紫空心圆环（替换空闲时间戳，占 16×16）
  //   · 两者都完成：纯 CSS ::after 用 13px 靛紫空心环同心包住 6px 原生蓝点
  //   · 主会话运行中 + 旁路完成：小紫环排在加载动画左侧，主会话结束后自动合体
  //   · Side Question 执行中：靛紫缺口环缓慢旋转（空闲单环 / 蓝点外同心旋转，
  //     主会话也在跑时不叠加双动画），跑完后闭合定格为完整空心环
  // - 交互与严格已读：
  //   · Hover 行操作栏（.agy-row-actions）最左侧出现直达旁路按钮
  //   · 选中父对话时侧边栏收起空心环，提示同步显示于右侧对应 Side Question Tab
  //     或折叠态 AuxPane 切换按钮；真正打开看到该 Tab（窗口聚焦）或标记已读后消除
  // =========================================================================
  const SQ_UNREAD_STYLE_ID = 'ag-side-question-unread-style';
  const SQ_UNREAD_STORAGE_KEY = 'ag_side_question_unread_v1';
  const SQ_UNREAD_ROW_ATTR = 'data-hakimi-sq-unread';
  const SQ_RUNNING_ROW_ATTR = 'data-hakimi-sq-running';
  const SQ_UNREAD_DOT_ATTR = 'data-hakimi-sq-dot';
  const SQ_UNREAD_JUMP_ATTR = 'data-hakimi-sq-jump';
  const SQ_UNREAD_TAB_ATTR = 'data-hakimi-sq-tab-unread';
  const SQ_RUNNING_TAB_ATTR = 'data-hakimi-sq-tab-running';
  const SQ_UNREAD_AUX_TOGGLE_ATTR = 'data-hakimi-sq-aux-toggle';
  const SQ_TAB_PREFIX = 'side_question__';
  const SQ_MAX_WATCHED = 12;
  const SQ_IDLE_HOLD_TIMEOUT_MS = 15000;
  const SQ_JUMP_TAB_RETRY_MS = 600;
  const SQ_JUMP_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path>' +
    '<path d="M9.5 11.5h5"></path><path d="M12 9v5"></path></svg>';

  const sqTracker = {
    store: null,
    storeUnsub: null,
    trajectoriesCtx: null,
    observer: null,
    retryTimer: null,
    renderScheduled: false,
    jumpTimer: null,
    initialized: false,
    knownSqIds: new Set(),
    activeWatches: new Map(),     // sqId -> { unsub, listener, sawRunning, sawCanceling, graceTimer }
    passiveWatch: null,           // { sqId, listener }
    leavingWatch: null,           // { sqId, listener, timer } 切离旁路 Tab 后的短窗口被动监听（防回车秒切漏抓）
    unreadByParent: new Map(),    // parentId -> Map<sqId, { completedAt, title }>
    lastParentViewSec: new Map(), // parentId -> number (epoch seconds)
    lastParentMarkedUnread: new Map(), // parentId -> boolean
    lastActiveAtMs: new Map(),    // parentId -> number (区分离开会话时的 lastUserViewTime 回写与后台手动标已读)
    hasRenderedBadges: false,
    mutationTimer: null,
    docBound: false
  };

  function sqTimestampToSec(ts) {
    if (ts == null) return 0;
    if (typeof ts === 'number') return Number.isFinite(ts) ? (ts > 1e11 ? ts / 1000 : ts) : 0;
    if (typeof ts === 'string') {
      const parsed = Date.parse(ts);
      return Number.isFinite(parsed) ? parsed / 1000 : 0;
    }
    if (typeof ts === 'object') {
      const sec = Number(ts.seconds ?? 0);
      const nanos = Number(ts.nanos ?? 0);
      if (Number.isFinite(sec) && sec > 0) return sec + (Number.isFinite(nanos) ? nanos / 1e9 : 0);
    }
    return 0;
  }

  function isSqStatusRunning(st) {
    return st === 2 || st === 4 || st === 'RUNNING' || st === 'BUSY' ||
      st === 'CASCADE_RUN_STATUS_RUNNING' || st === 'CASCADE_RUN_STATUS_BUSY';
  }

  function isSqStatusCanceling(st) {
    return st === 3 || st === 'CANCELING' || st === 'CASCADE_RUN_STATUS_CANCELING';
  }

  function isSqStatusIdle(st) {
    return st === 1 || st === 'IDLE' || st === 'CASCADE_RUN_STATUS_IDLE';
  }

  function isSqAgentRunning(agentState) {
    if (!agentState || typeof agentState !== 'object') return false;
    if (isSqStatusRunning(agentState.status)) return true;
    if (Array.isArray(agentState.pendingAgentMessages) && agentState.pendingAgentMessages.length > 0) return true;
    return false;
  }

  function isSqAgentUserCanceled(agentState) {
    if (!agentState || typeof agentState !== 'object') return false;
    const reason = agentState.latestExecutorTerminationReason ?? agentState.terminationReason;
    return reason === 2 || reason === 'USER_CANCELED' || reason === 'EXECUTOR_TERMINATION_REASON_USER_CANCELED';
  }

  function loadPersistedSqUnread() {
    sqTracker.unreadByParent.clear();
    try {
      const raw = localStorage?.getItem(SQ_UNREAD_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;
      for (const [parentId, items] of Object.entries(parsed)) {
        if (!parentId || !items || typeof items !== 'object') continue;
        const map = new Map();
        for (const [sqId, meta] of Object.entries(items)) {
          if (!sqId || !meta || typeof meta !== 'object') continue;
          const completedAt = Number(meta.completedAt);
          map.set(sqId, {
            completedAt: Number.isFinite(completedAt) && completedAt > 0 ? completedAt : Date.now(),
            title: typeof meta.title === 'string' ? meta.title : ''
          });
        }
        if (map.size > 0) sqTracker.unreadByParent.set(parentId, map);
      }
    } catch {}
  }

  function persistSqUnread() {
    try {
      if (sqTracker.unreadByParent.size === 0) {
        localStorage?.removeItem(SQ_UNREAD_STORAGE_KEY);
        return;
      }
      const out = {};
      for (const [parentId, map] of sqTracker.unreadByParent.entries()) {
        if (!map || map.size === 0) continue;
        const obj = {};
        for (const [sqId, meta] of map.entries()) {
          obj[sqId] = { completedAt: meta.completedAt, ...(meta.title ? { title: meta.title } : {}) };
        }
        out[parentId] = obj;
      }
      localStorage?.setItem(SQ_UNREAD_STORAGE_KEY, JSON.stringify(out));
    } catch {}
  }

  function ensureSideQuestionUnreadStyle() {
    if (typeof document === 'undefined' || !document.head) return;
    if (document.getElementById?.(SQ_UNREAD_STYLE_ID)) return;
    const styleEl = document.createElement('style');
    styleEl.id = SQ_UNREAD_STYLE_ID;
    styleEl.textContent =
      '@keyframes agSqSpin{to{transform:rotate(360deg)}}\n' +
      ':root{--hakimi-sq-color:#7c3aed;--hakimi-sq-glow:rgba(124,58,237,.14);--hakimi-sq-hover-bg:rgba(124,58,237,.12);}\n' +
      'body.dark,body.theme-dark,.dark,[data-theme="dark"]{--hakimi-sq-color:#a78bfa;--hakimi-sq-glow:rgba(167,139,250,.16);--hakimi-sq-hover-bg:rgba(167,139,250,.16);}\n' +
      // 两者都完成：纯 CSS ::after 给原生 6px 蓝点套上 13px 靛紫空心环（留白 2px，不增加宽度）
      `[data-testid="conversation-row-sidebar"][${SQ_UNREAD_ROW_ATTR}="true"] .agy-row-status [data-testid="status-unread-dot"]::after{content:"";position:absolute;width:13px;height:13px;border-radius:9999px;border:1.5px solid var(--hakimi-sq-color);box-sizing:border-box;pointer-events:none;}\n` +
      `[data-testid="conversation-row-sidebar"][${SQ_UNREAD_ROW_ATTR}="true"] .agy-row-status:has([data-testid="status-unread-dot"])>[${SQ_UNREAD_DOT_ATTR}="true"]{display:none!important;}\n` +
      // 仅旁路完成：隐藏原生空闲时间戳，单空心圆环落在 16×16 原位
      `[data-testid="conversation-row-sidebar"][${SQ_UNREAD_ROW_ATTR}="true"] .agy-row-status:not(:has([data-testid="status-unread-dot"],[data-testid="status-loading-spinner"],[data-testid="status-task-running"],[data-testid="attention-count"]))>[data-screenshot-volatile="true"]{display:none!important;}\n` +
      // 主会话运行中 + 旁路完成：独立小紫环轻排在加载动画左侧
      `[data-testid="conversation-row-sidebar"][${SQ_UNREAD_ROW_ATTR}="true"] .agy-row-status:has([data-testid="status-loading-spinner"],[data-testid="status-task-running"])>[${SQ_UNREAD_DOT_ATTR}="true"]{order:-1;width:14px;height:14px;}\n` +
      // 旁路执行中：蓝点外同心旋转缺口环；主会话空闲时单缺口环旋转；主会话也在跑时不叠加双动画
      `[data-testid="conversation-row-sidebar"][${SQ_RUNNING_ROW_ATTR}="true"] .agy-row-status [data-testid="status-unread-dot"]::after{content:"";position:absolute;width:13px;height:13px;border-radius:9999px;border:1.5px solid var(--hakimi-sq-color);border-right-color:transparent;box-sizing:border-box;pointer-events:none;animation:agSqSpin .95s linear infinite;}\n` +
      `[data-testid="conversation-row-sidebar"][${SQ_RUNNING_ROW_ATTR}="true"] .agy-row-status:has([data-testid="status-unread-dot"],[data-testid="status-loading-spinner"],[data-testid="status-task-running"],[data-testid="attention-count"])>[${SQ_UNREAD_DOT_ATTR}="true"]{display:none!important;}\n` +
      `[data-testid="conversation-row-sidebar"][${SQ_RUNNING_ROW_ATTR}="true"] .agy-row-status:not(:has([data-testid="status-unread-dot"],[data-testid="status-loading-spinner"],[data-testid="status-task-running"],[data-testid="attention-count"]))>[data-screenshot-volatile="true"]{display:none!important;}\n` +
      `[${SQ_UNREAD_DOT_ATTR}="true"]{position:relative;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex-shrink:0;pointer-events:none;}\n` +
      `[${SQ_UNREAD_DOT_ATTR}="true"] .ag-sq-glow{position:absolute;width:14px;height:14px;border-radius:9999px;background:var(--hakimi-sq-glow);}\n` +
      `[${SQ_UNREAD_DOT_ATTR}="true"] .ag-sq-ring{position:relative;width:9px;height:9px;border-radius:9999px;border:1.6px solid var(--hakimi-sq-color);box-sizing:border-box;}\n` +
      `[${SQ_UNREAD_DOT_ATTR}="true"][data-sq-mode="running"] .ag-sq-glow{display:none;}\n` +
      `[${SQ_UNREAD_DOT_ATTR}="true"][data-sq-mode="running"] .ag-sq-ring{width:9.5px;height:9.5px;border-right-color:transparent;animation:agSqSpin .95s linear infinite;}\n` +
      // Hover 行操作栏最左侧直达按钮（order:-1 避免改变 React 原生子节点下标）
      `button[${SQ_UNREAD_JUMP_ATTR}="true"]{order:-1;position:relative;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--hakimi-sq-color);cursor:pointer;flex-shrink:0;pointer-events:auto;transition:background-color 120ms ease,color 120ms ease;}\n` +
      `button[${SQ_UNREAD_JUMP_ATTR}="true"]:hover{background:var(--hakimi-sq-hover-bg);}\n` +
      `[data-testid="conversation-row-sidebar"][data-pill-rail="true"] button[${SQ_UNREAD_JUMP_ATTR}="true"]{border-radius:9999px;}\n` +
      `button[${SQ_UNREAD_JUMP_ATTR}="true"] .ag-sq-jump-badge{position:absolute;top:4px;right:4px;width:6px;height:6px;border-radius:9999px;border:1.4px solid var(--hakimi-sq-color);background:var(--row-bg,var(--sidebar,#1e1f22));box-sizing:border-box;pointer-events:none;}\n` +
      // 右侧 AuxPane 对应 Side Question Tab 同步未读静态紫环 / 执行中旋转缺口环
      `[data-tab-id^="${SQ_TAB_PREFIX}"][${SQ_UNREAD_TAB_ATTR}="true"]::after{content:"";display:inline-block;width:7.5px;height:7.5px;margin-left:5px;border-radius:9999px;border:1.6px solid var(--hakimi-sq-color);box-sizing:border-box;flex-shrink:0;pointer-events:none;}\n` +
      `[data-tab-id^="${SQ_TAB_PREFIX}"][${SQ_RUNNING_TAB_ATTR}="true"]::after{content:"";display:inline-block;width:7.5px;height:7.5px;margin-left:5px;border-radius:9999px;border:1.5px solid var(--hakimi-sq-color);border-right-color:transparent;box-sizing:border-box;flex-shrink:0;pointer-events:none;animation:agSqSpin .95s linear infinite;}\n` +
      // 右侧 AuxPane 折叠时：顶部面板切换按钮右上角同步显示紫环（未读静态 / 运行旋转）
      `[${SQ_UNREAD_AUX_TOGGLE_ATTR}]{position:relative;}\n` +
      `[${SQ_UNREAD_AUX_TOGGLE_ATTR}="true"]::after{content:"";position:absolute;top:3px;right:3px;width:7.5px;height:7.5px;border-radius:9999px;border:1.6px solid var(--hakimi-sq-color);box-shadow:0 0 0 2px var(--hakimi-sq-glow);box-sizing:border-box;pointer-events:none;}\n` +
      `[${SQ_UNREAD_AUX_TOGGLE_ATTR}="running"]::after{content:"";position:absolute;top:3px;right:3px;width:7.5px;height:7.5px;border-radius:9999px;border:1.5px solid var(--hakimi-sq-color);border-right-color:transparent;box-sizing:border-box;pointer-events:none;animation:agSqSpin .95s linear infinite;}`;
    document.head.appendChild(styleEl);
  }

  function getFiberFromNode(node) {
    if (!node || typeof node !== 'object') return null;
    try {
      const key = Object.keys(node).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      return key ? node[key] : null;
    } catch {
      return null;
    }
  }

  function isHostReduxStore(candidate) {
    if (!candidate || typeof candidate !== 'object') return false;
    if (typeof candidate.getState !== 'function' || typeof candidate.subscribe !== 'function' || typeof candidate.dispatch !== 'function') {
      return false;
    }
    try {
      const st = candidate.getState();
      return Boolean(st && typeof st === 'object' && ('trajectorySummaries' in st || 'sidePanelV2' in st || 'sideQuestion' in st));
    } catch {
      return false;
    }
  }

  function isHostTrajectoriesCtx(candidate) {
    return Boolean(
      candidate &&
      typeof candidate === 'object' &&
      typeof candidate.subscribe === 'function' &&
      typeof candidate.peek === 'function' &&
      typeof candidate.getAgentStates === 'function'
    );
  }

  function inspectFiberProviders(startFiber) {
    let foundStore = sqTracker.store;
    let foundCtx = sqTracker.trajectoriesCtx;
    if (!startFiber) return { store: foundStore, trajectoriesCtx: foundCtx };

    const checkFiber = (f) => {
      const val = f?.memoizedProps?.value;
      if (!val || typeof val !== 'object') return;
      if (!foundStore && isHostReduxStore(val.store)) foundStore = val.store;
      if (!foundCtx && isHostTrajectoriesCtx(val)) foundCtx = val;
    };

    // 向上回溯至 Fiber 根
    let cur = startFiber;
    let top = startFiber;
    for (let i = 0; cur && i < 160; i++, cur = cur.return) {
      top = cur;
      checkFiber(cur);
      if (foundStore && foundCtx) return { store: foundStore, trajectoriesCtx: foundCtx };
    }

    // 若从容器节点进入，再向下浅层 BFS 查找 Provider
    const queue = [top];
    const seen = new Set();
    let visited = 0;
    while (queue.length && visited < 120 && (!foundStore || !foundCtx)) {
      const f = queue.shift();
      if (!f || seen.has(f)) continue;
      seen.add(f);
      visited++;
      checkFiber(f);
      if (f.child) queue.push(f.child);
      if (f.sibling) queue.push(f.sibling);
    }
    return { store: foundStore, trajectoriesCtx: foundCtx };
  }

  function discoverHostRuntime() {
    if (sqTracker.store && sqTracker.trajectoriesCtx) return true;
    if (typeof document === 'undefined') return false;
    const anchors = [];
    const pushIf = (elNode) => { if (elNode) anchors.push(elNode); };
    try {
      pushIf(document.querySelector?.('[data-testid="conversation-row-sidebar"]'));
      pushIf(document.querySelector?.('[data-testid="conversation-view"]'));
      pushIf(document.querySelector?.('[data-side-panel-strip]'));
      const rootEl = document.getElementById?.('root');
      pushIf(rootEl?.firstElementChild);
      pushIf(rootEl);
      pushIf(document.body?.firstElementChild);
    } catch {}

    for (const anchor of anchors) {
      const fiber = getFiberFromNode(anchor);
      if (!fiber) continue;
      const found = inspectFiberProviders(fiber);
      let newlyBound = false;
      if (found.trajectoriesCtx && !sqTracker.trajectoriesCtx) {
        sqTracker.trajectoriesCtx = found.trajectoriesCtx;
        newlyBound = true;
      }
      if (found.store && !sqTracker.store) {
        bindHostStore(found.store);
      } else if (newlyBound && sqTracker.store) {
        onHostStoreChange();
      }
      if (sqTracker.store && sqTracker.trajectoriesCtx) return true;
    }
    return Boolean(sqTracker.store);
  }

  function resolveRootParentId(st, cascadeId) {
    if (!cascadeId) return '';
    const summaries = st?.trajectorySummaries?.summaries;
    const extSummaries = st?.trajectorySummaries?.externalSummaries;
    let cur = cascadeId;
    const seen = new Set([cur]);
    for (let i = 0; i < 16; i++) {
      const sum = summaries?.[cur] ?? extSummaries?.[cur];
      const next = sum?.trajectoryMetadata?.parentConversationId;
      if (!next || seen.has(next)) break;
      seen.add(next);
      cur = next;
    }
    return cur;
  }

  function collectSideQuestionGraph(st) {
    const sqToParent = new Map();
    const parentToSqs = new Map();
    if (!st || typeof st !== 'object') return { sqToParent, parentToSqs };

    const summaries = st.trajectorySummaries?.summaries || {};
    const extSummaries = st.trajectorySummaries?.externalSummaries || {};
    const getSummary = (id) => summaries[id] ?? extSummaries[id];

    const link = (sqId, ownerId, title, source) => {
      if (!sqId || !ownerId || sqId === ownerId) return;
      const rootParentId = resolveRootParentId(st, ownerId);
      if (!rootParentId) return;
      const rootSum = getSummary(rootParentId);
      if (rootSum?.annotations?.archived === true) return;
      const existing = sqToParent.get(sqId);
      const cleanTitle = (typeof title === 'string' && title.trim()) || existing?.title || '';
      sqToParent.set(sqId, {
        parentId: existing?.parentId || ownerId,
        rootParentId,
        title: cleanTitle,
        isLegacyOnly: existing ? (existing.isLegacyOnly && source === 'legacy') : (source === 'legacy')
      });
      let set = parentToSqs.get(rootParentId);
      if (!set) { set = new Set(); parentToSqs.set(rootParentId, set); }
      set.add(sqId);
    };

    const scanSummaryMap = (mapObj) => {
      if (!mapObj || typeof mapObj !== 'object') return;
      for (const [ownerId, sum] of Object.entries(mapObj)) {
        const ids = sum?.annotations?.sideQuestionCascadeIds;
        if (!Array.isArray(ids) || ids.length === 0) continue;
        const titles = sum.annotations?.sideQuestionTitles || {};
        for (const sqId of ids) {
          if (typeof sqId === 'string' && sqId) link(sqId, ownerId, titles[sqId] || '', 'annotations');
        }
      }
    };
    scanSummaryMap(summaries);
    scanSummaryMap(extSummaries);

    const forks = st.ephemeralFork?.forks;
    if (forks && typeof forks === 'object') {
      for (const [sqId, fork] of Object.entries(forks)) {
        if (fork?.parentConversationId) link(sqId, fork.parentConversationId, fork.question || '', 'ephemeralFork');
      }
    }

    const legacyStates = st.sideQuestion?.states;
    if (legacyStates && typeof legacyStates === 'object') {
      for (const [ownerId, sqSt] of Object.entries(legacyStates)) {
        if (!sqSt || typeof sqSt !== 'object') continue;
        if (sqSt.cascadeId) link(sqSt.cascadeId, ownerId, sqSt.question || '', 'legacy');
        if (Array.isArray(sqSt.history)) {
          for (const h of sqSt.history) {
            if (h?.cascadeId) link(h.cascadeId, ownerId, h.question || '', 'legacy');
          }
        }
      }
    }

    const convPanes = st.sidePanelV2?.conversationPanes;
    if (convPanes && typeof convPanes === 'object') {
      for (const [paneId, pane] of Object.entries(convPanes)) {
        if (!pane || !Array.isArray(pane.tabs)) continue;
        for (const tab of pane.tabs) {
          if (tab?.content?.type === 'sideQuestionView') {
            const sqv = tab.content.sideQuestionView;
            if (sqv?.cascadeId) {
              const ownerId = sqv.parentCascadeId || paneId;
              const title = getSummary(ownerId)?.annotations?.sideQuestionTitles?.[sqv.cascadeId] || '';
              link(sqv.cascadeId, ownerId, title, 'sidePanelV2');
            }
          }
        }
      }
    }

    return { sqToParent, parentToSqs };
  }

  function collectMultiLayoutCascadeIds(node, out) {
    if (!node || typeof node !== 'object') return;
    if (typeof node.cascadeId === 'string' && node.cascadeId) out.add(node.cascadeId);
    if (Array.isArray(node.children)) {
      for (const c of node.children) collectMultiLayoutCascadeIds(c, out);
    }
    if (node.first) collectMultiLayoutCascadeIds(node.first, out);
    if (node.second) collectMultiLayoutCascadeIds(node.second, out);
  }

  function getActiveParentIds(st) {
    const out = new Set();
    const convo = st?.conversation?.convoState;
    if (convo?.type === 'active' && convo.cascadeId) out.add(convo.cascadeId);
    const routeId = typeof route === 'function' ? route() : null;
    if (routeId) out.add(routeId);
    if (st?.multiConvoLayout?.rootNode) collectMultiLayoutCascadeIds(st.multiConvoLayout.rootNode, out);
    return out;
  }

  function getPrimaryActiveParentId(st) {
    const convo = st?.conversation?.convoState;
    if (convo?.type === 'active' && convo.cascadeId) return convo.cascadeId;
    return (typeof route === 'function' ? route() : null) || null;
  }

  function isAuxPaneOpenForParent(st, parentId) {
    if (!parentId) return false;
    const sp = st?.sidePanel?.conversationPanes?.[parentId];
    if (sp && typeof sp.isPaneOpen === 'boolean') return sp.isPaneOpen;
    if (parentId === getPrimaryActiveParentId(st) && typeof document !== 'undefined') {
      const domOpen = document.querySelector?.('[data-aux-pane-open],[data-side-panel-open]');
      if (domOpen) {
        return domOpen.getAttribute?.('data-aux-pane-open') === 'true' ||
          domOpen.getAttribute?.('data-side-panel-open') === 'true';
      }
    }
    return false;
  }

  function getEffectiveActiveTabId(st, parentId) {
    if (!parentId) return null;
    const isPrimary = parentId === getPrimaryActiveParentId(st);
    if (isPrimary) {
      try {
        const search = typeof location !== 'undefined' ? location.search : '';
        if (search) {
          const urlTab = new URLSearchParams(search).get('tab');
          if (urlTab) return urlTab;
        }
      } catch {}
      if (typeof document !== 'undefined') {
        const strip = document.querySelector?.('[data-side-panel-strip][data-active-tab-id]');
        const domTab = strip?.getAttribute?.('data-active-tab-id');
        if (domTab) return domTab;
      }
    }
    const stored = st?.sidePanelV2?.conversationPanes?.[parentId]?.activeTabId;
    if (typeof stored === 'string' && stored) return stored;
    return null;
  }

  function isWindowActivelyFocused() {
    if (typeof document === 'undefined') return true;
    if (document.hidden === true) return false;
    if (typeof document.hasFocus === 'function') {
      try { return document.hasFocus(); } catch { return true; }
    }
    return true;
  }

  function isSqCurrentlyViewed(st, parentId, sqId) {
    if (!parentId || !sqId || !isWindowActivelyFocused()) return false;
    const activeParents = getActiveParentIds(st);
    if (!activeParents.has(parentId)) return false;
    // 新版 AuxPane Tab 视图
    if (isAuxPaneOpenForParent(st, parentId) && getEffectiveActiveTabId(st, parentId) === `${SQ_TAB_PREFIX}${sqId}`) {
      return true;
    }
    // 旧版内联抽屉视图
    const legacy = st?.sideQuestion?.states?.[parentId];
    if (legacy && legacy.cascadeId === sqId && !legacy.minimized) return true;
    return false;
  }

  function releaseSqWatch(sqId) {
    const entry = sqTracker.activeWatches.get(sqId);
    if (!entry) return;
    const wasRunning = entry.sawRunning;
    sqTracker.activeWatches.delete(sqId);
    if (entry.graceTimer) { clearTimeout(entry.graceTimer); entry.graceTimer = null; }
    try { entry.listener?.dispose?.(); } catch {}
    try { entry.unsub?.(); } catch {}
    if (wasRunning && !state.disposed) scheduleSqRender();
  }

  function releaseLeavingWatch() {
    if (!sqTracker.leavingWatch) return;
    if (sqTracker.leavingWatch.timer) clearTimeout(sqTracker.leavingWatch.timer);
    try { sqTracker.leavingWatch.listener?.dispose?.(); } catch {}
    sqTracker.leavingWatch = null;
  }

  function releaseAllSqWatches() {
    for (const sqId of Array.from(sqTracker.activeWatches.keys())) releaseSqWatch(sqId);
    if (sqTracker.passiveWatch) {
      try { sqTracker.passiveWatch.listener?.dispose?.(); } catch {}
      sqTracker.passiveWatch = null;
    }
    releaseLeavingWatch();
  }

  function markSqUnread(parentId, sqId, title) {
    if (!parentId || !sqId) return false;
    const st = sqTracker.store?.getState?.();
    if (st && isSqCurrentlyViewed(st, parentId, sqId)) return false;
    let map = sqTracker.unreadByParent.get(parentId);
    if (!map) { map = new Map(); sqTracker.unreadByParent.set(parentId, map); }
    const prev = map.get(sqId);
    const nextTitle = (typeof title === 'string' && title.trim()) || prev?.title || '';
    map.set(sqId, { completedAt: Date.now(), title: nextTitle });
    if (st) {
      const sum = st.trajectorySummaries?.summaries?.[parentId] ?? st.trajectorySummaries?.externalSummaries?.[parentId];
      if (sum) {
        sqTracker.lastParentViewSec.set(parentId, sqTimestampToSec(sum.annotations?.lastUserViewTime));
        sqTracker.lastParentMarkedUnread.set(parentId, Boolean(sum.annotations?.markedAsUnread));
      }
    }
    persistSqUnread();
    scheduleSqRender();
    return true;
  }

  function handleSqCompleted(sqId) {
    if (state.disposed || !sqId) return;
    const st = sqTracker.store?.getState?.();
    if (!st) return;
    const { sqToParent } = collectSideQuestionGraph(st);
    const info = sqToParent.get(sqId);
    if (!info || !info.rootParentId) return;
    markSqUnread(info.rootParentId, sqId, info.title);
  }

  function watchSideQuestion(sqId, opts = {}) {
    if (state.disposed || !sqId || sqTracker.activeWatches.has(sqId)) return false;
    const ctx = sqTracker.trajectoriesCtx;
    if (!ctx || typeof ctx.subscribe !== 'function') return false;

    // 并发上限保护，优先淘汰最久未进入运行态的句柄
    if (sqTracker.activeWatches.size >= SQ_MAX_WATCHED) {
      for (const [oldId, oldEntry] of sqTracker.activeWatches.entries()) {
        if (!oldEntry.sawRunning) { releaseSqWatch(oldId); break; }
      }
      if (sqTracker.activeWatches.size >= SQ_MAX_WATCHED) {
        const oldestKey = sqTracker.activeWatches.keys().next().value;
        if (oldestKey) releaseSqWatch(oldestKey);
      }
    }

    let sub;
    try {
      sub = ctx.subscribe(sqId);
    } catch {
      return false;
    }
    const provider = sub?.agentStateProvider;
    const unsub = typeof sub?.unsubscribe === 'function' ? sub.unsubscribe : null;
    if (!provider || typeof provider.onDidChange !== 'function') {
      try { unsub?.(); } catch {}
      return false;
    }

    const entry = {
      unsub,
      listener: null,
      sawRunning: Boolean(opts.alreadyRunning),
      sawCanceling: false,
      graceTimer: null
    };
    sqTracker.activeWatches.set(sqId, entry);

    const inspectAgentState = (agState) => {
      if (state.disposed || sqTracker.activeWatches.get(sqId) !== entry) return;
      if (!agState || typeof agState !== 'object') return;
      if (isSqStatusCanceling(agState.status)) {
        const changed = !entry.sawCanceling;
        entry.sawCanceling = true;
        if (changed) scheduleSqRender();
      }
      if (isSqAgentRunning(agState)) {
        const becameRunning = !entry.sawRunning;
        entry.sawRunning = true;
        if (entry.graceTimer) { clearTimeout(entry.graceTimer); entry.graceTimer = null; }
        if (becameRunning) scheduleSqRender();
        return;
      }
      if (isSqStatusIdle(agState.status) && !(agState.pendingAgentMessages?.length > 0)) {
        if (entry.sawRunning) {
          const canceled = entry.sawCanceling || isSqAgentUserCanceled(agState);
          releaseSqWatch(sqId);
          if (!canceled) handleSqCompleted(sqId);
        }
      }
    };

    try {
      entry.listener = provider.onDidChange((nextState) => inspectAgentState(nextState));
    } catch {
      releaseSqWatch(sqId);
      return false;
    }

    try {
      if (typeof provider.getState === 'function') inspectAgentState(provider.getState());
    } catch {}
    if (sqTracker.activeWatches.get(sqId) === entry && entry.sawRunning) scheduleSqRender();

    // 若刚发现时还未看到 RUNNING，设定短宽限期防止常驻订阅已空闲的历史对话
    if (sqTracker.activeWatches.get(sqId) === entry && !entry.sawRunning) {
      const graceMs = Number(opts.graceMs) > 0 ? Number(opts.graceMs) : SQ_IDLE_HOLD_TIMEOUT_MS;
      entry.graceTimer = setTimeout(() => {
        if (sqTracker.activeWatches.get(sqId) === entry && !entry.sawRunning) {
          releaseSqWatch(sqId);
        }
      }, graceMs);
    }
    return true;
  }

  function syncActivePassiveObserver(st, sqToParent) {
    const activeParentId = getPrimaryActiveParentId(st);
    let activeSqId = null;
    if (activeParentId) {
      const tabId = getEffectiveActiveTabId(st, activeParentId);
      if (tabId && tabId.startsWith(SQ_TAB_PREFIX)) {
        const candidate = tabId.slice(SQ_TAB_PREFIX.length);
        if (candidate && candidate !== 'draft' && sqToParent.has(candidate)) activeSqId = candidate;
      }
      if (!activeSqId) {
        const legacyId = st?.sideQuestion?.states?.[activeParentId]?.cascadeId;
        if (legacyId && sqToParent.has(legacyId)) activeSqId = legacyId;
      }
    }

    if (sqTracker.passiveWatch?.sqId === activeSqId) return;
    const prevPassive = sqTracker.passiveWatch;
    sqTracker.passiveWatch = null;
    if (prevPassive) {
      // 离开刚看过的 Side Question 时，将原被动监听保留 5s 以防「回车发送后秒切对话」漏抓 RUNNING
      releaseLeavingWatch();
      if (!sqTracker.activeWatches.has(prevPassive.sqId)) {
        sqTracker.leavingWatch = {
          sqId: prevPassive.sqId,
          listener: prevPassive.listener,
          timer: setTimeout(() => releaseLeavingWatch(), 5000)
        };
      } else {
        try { prevPassive.listener?.dispose?.(); } catch {}
      }
    }
    if (!activeSqId || sqTracker.activeWatches.has(activeSqId)) return;
    if (sqTracker.leavingWatch?.sqId === activeSqId) releaseLeavingWatch();
    const provider = sqTracker.trajectoriesCtx?.peek?.(activeSqId);
    if (!provider || typeof provider.onDidChange !== 'function') return;

    try {
      const curState = typeof provider.getState === 'function' ? provider.getState() : null;
      if (isSqAgentRunning(curState)) {
        watchSideQuestion(activeSqId, { alreadyRunning: true });
        return;
      }
      const listener = provider.onDidChange((nextState) => {
        if (state.disposed) return;
        if (isSqAgentRunning(nextState)) {
          watchSideQuestion(activeSqId, { alreadyRunning: true });
        }
      });
      sqTracker.passiveWatch = { sqId: activeSqId, listener };
    } catch {}
  }

  function scanRunningSideQuestionsFromHost(st, sqToParent) {
    const startingIds = new Set();
    const starting = st?.conversation?.startingConversations;
    if (Array.isArray(starting)) {
      for (const s of starting) {
        if (s?.conversationId && s.status !== 'cancelled' && s.status !== 'failed') {
          startingIds.add(s.conversationId);
        }
      }
    }
    const ephemeralForks = st?.ephemeralFork?.forks || {};
    const snapshotLoading = Boolean(
      st?.trajectorySummaries &&
      (st.trajectorySummaries.hasLoadedInitialSummaries === false || st.trajectorySummaries.snapshotInFlight === true)
    );

    // 1) 新出现的 Side Question（跳过初始快照灌入期的历史条目；ephemeralFork / starting 始终监听）
    for (const sqId of sqToParent.keys()) {
      const isEphemeral = Boolean(ephemeralForks[sqId]);
      const isStarting = startingIds.has(sqId);
      const isNew = !sqTracker.knownSqIds.has(sqId);
      sqTracker.knownSqIds.add(sqId);
      if ((isNew && sqTracker.initialized && !snapshotLoading) || (isNew && isEphemeral) || isStarting) {
        watchSideQuestion(sqId, { alreadyRunning: isStarting, graceMs: SQ_IDLE_HOLD_TIMEOUT_MS });
      }
    }

    // 2) 检查 Awb 当前已持有的 agentState 池，捕获老 Side Question 上的追问或刚切走仍在跑的任务
    const statesMap = sqTracker.trajectoriesCtx?.getAgentStates?.();
    if (statesMap && typeof statesMap.forEach === 'function') {
      statesMap.forEach((entry, sqId) => {
        if (!sqToParent.has(sqId) || sqTracker.activeWatches.has(sqId)) return;
        try {
          const agState = entry?.provider?.getState?.();
          if (isSqAgentRunning(agState)) {
            watchSideQuestion(sqId, { alreadyRunning: true });
          }
        } catch {}
      });
    }

    // 3) 监听当前正在浏览的 Side Question，一发追问即自动升级为持流监听
    syncActivePassiveObserver(st, sqToParent);
  }

  function reconcileSqReadAndPrune(st, sqToParent) {
    let dirty = false;
    const summaries = st?.trajectorySummaries?.summaries || {};
    const extSummaries = st?.trajectorySummaries?.externalSummaries || {};
    const activeParents = getActiveParentIds(st);
    const nowMs = Date.now();
    for (const pid of activeParents) sqTracker.lastActiveAtMs.set(pid, nowMs);
    const summariesSettled = Boolean(
      st?.trajectorySummaries?.hasLoadedInitialSummaries && !st?.trajectorySummaries?.snapshotInFlight
    );

    for (const [parentId, sqMap] of Array.from(sqTracker.unreadByParent.entries())) {
      const sum = summaries[parentId] ?? extSummaries[parentId];
      // 父会话被归档或删除：清空
      if (sum?.annotations?.archived === true || (summariesSettled && !sum)) {
        sqTracker.unreadByParent.delete(parentId);
        dirty = true;
        continue;
      }

      // 显式「标记为已读」检测：
      // (a) markedAsUnread 从 true -> false
      const prevMarked = sqTracker.lastParentMarkedUnread.get(parentId);
      const curMarked = Boolean(sum?.annotations?.markedAsUnread);
      const clearedExplicitUnread = prevMarked === true && curMarked === false;
      // (b) 非当前激活会话（且非刚离开会话 3s 内的 viewChanged 回写），lastUserViewTime 主动推进且晚于未读旁路完成时间
      const prevViewSec = sqTracker.lastParentViewSec.get(parentId) ?? 0;
      const curViewSec = sqTimestampToSec(sum?.annotations?.lastUserViewTime);
      let maxCompletedSec = 0;
      for (const meta of sqMap.values()) {
        maxCompletedSec = Math.max(maxCompletedSec, (meta?.completedAt || 0) / 1000);
      }
      const recentlyActive = activeParents.has(parentId) ||
        (nowMs - (sqTracker.lastActiveAtMs.get(parentId) || 0) < 3000);
      const explicitMarkReadInactive = !recentlyActive &&
        prevViewSec > 0 && curViewSec > prevViewSec && curViewSec >= maxCompletedSec - 1;

      if (clearedExplicitUnread || explicitMarkReadInactive) {
        sqTracker.unreadByParent.delete(parentId);
        dirty = true;
        continue;
      }

      // 逐条检查严格已读与已删除剪枝
      for (const [sqId, meta] of Array.from(sqMap.entries())) {
        const graphInfo = sqToParent.get(sqId);
        if (summariesSettled && !graphInfo) {
          sqMap.delete(sqId);
          dirty = true;
          continue;
        }
        if (graphInfo?.title && graphInfo.title !== meta.title) {
          meta.title = graphInfo.title;
          dirty = true;
        }
        if (isSqCurrentlyViewed(st, parentId, sqId)) {
          sqMap.delete(sqId);
          dirty = true;
        }
      }
      if (sqMap.size === 0) {
        sqTracker.unreadByParent.delete(parentId);
        dirty = true;
      }
    }

    // 刷新所有存在未读或追踪中的父会话基线时间戳与 markedAsUnread
    for (const parentId of sqTracker.unreadByParent.keys()) {
      const sum = summaries[parentId] ?? extSummaries[parentId];
      if (!sum) continue;
      sqTracker.lastParentViewSec.set(parentId, sqTimestampToSec(sum.annotations?.lastUserViewTime));
      sqTracker.lastParentMarkedUnread.set(parentId, Boolean(sum.annotations?.markedAsUnread));
    }

    if (dirty) persistSqUnread();
    return dirty;
  }

  function onHostStoreChange() {
    if (state.disposed) return;
    const st = sqTracker.store?.getState?.();
    if (!st) return;
    const { sqToParent } = collectSideQuestionGraph(st);
    scanRunningSideQuestionsFromHost(st, sqToParent);
    const snapshotLoading = Boolean(
      st.trajectorySummaries &&
      (st.trajectorySummaries.hasLoadedInitialSummaries === false || st.trajectorySummaries.snapshotInFlight === true)
    );
    if (!sqTracker.initialized && !snapshotLoading) {
      sqTracker.initialized = true;
    }
    reconcileSqReadAndPrune(st, sqToParent);
    scheduleSqRender();
  }

  function bindHostStore(store) {
    if (!store || sqTracker.store === store) return;
    try { sqTracker.storeUnsub?.(); } catch {}
    sqTracker.store = store;
    sqTracker.initialized = false;
    try {
      const st = store.getState();
      const { sqToParent } = collectSideQuestionGraph(st);
      for (const sqId of sqToParent.keys()) sqTracker.knownSqIds.add(sqId);
      const snapshotLoading = Boolean(
        st?.trajectorySummaries &&
        (st.trajectorySummaries.hasLoadedInitialSummaries === false || st.trajectorySummaries.snapshotInFlight === true)
      );
      sqTracker.initialized = !snapshotLoading;
      scanRunningSideQuestionsFromHost(st, sqToParent);
      reconcileSqReadAndPrune(st, sqToParent);
    } catch {}
    try {
      sqTracker.storeUnsub = store.subscribe(() => onHostStoreChange());
    } catch {}
    scheduleSqRender();
  }

  function getSortedUnreadForParent(parentId) {
    const map = sqTracker.unreadByParent.get(parentId);
    if (!map || map.size === 0) return [];
    return Array.from(map.entries())
      .map(([sqId, meta]) => ({ sqId, completedAt: meta.completedAt || 0, title: meta.title || '' }))
      .sort((a, b) => b.completedAt - a.completedAt);
  }

  function collectRunningSideQuestions(st) {
    const runningSqIds = new Set();
    const runningByParent = new Map();
    if (sqTracker.activeWatches.size === 0) return { runningSqIds, runningByParent };
    const { sqToParent } = collectSideQuestionGraph(st);
    for (const [sqId, entry] of sqTracker.activeWatches.entries()) {
      if (!entry?.sawRunning || entry.sawCanceling) continue;
      runningSqIds.add(sqId);
      const info = sqToParent.get(sqId);
      if (!info?.rootParentId) continue;
      let list = runningByParent.get(info.rootParentId);
      if (!list) { list = []; runningByParent.set(info.rootParentId, list); }
      list.push({ sqId, title: info.title || '' });
    }
    return { runningSqIds, runningByParent };
  }

  function formatSqRunningTooltip(runningList) {
    if (!runningList.length) return '';
    if (runningList.length === 1) {
      const title = runningList[0].title;
      return title ? t('sq.running.singleWithTitle', { title }) : t('sq.running.single');
    }
    return t('sq.running.multiple', { count: runningList.length });
  }

  function formatSqTooltip(unreadList, withJumpHint = false) {
    if (!unreadList.length) return '';
    if (unreadList.length === 1) {
      const title = unreadList[0].title;
      if (withJumpHint) {
        return title
          ? t('sq.unread.jumpSingleWithTitle', { title })
          : t('sq.unread.jumpSingle');
      }
      return title
        ? t('sq.unread.singleWithTitle', { title })
        : t('sq.unread.single');
    }
    return withJumpHint
      ? t('sq.unread.jumpMultiple', { count: unreadList.length })
      : t('sq.unread.multiple', { count: unreadList.length });
  }

  function jumpToUnreadSideQuestion(parentId, rowEl = null, preferredSqId = null) {
    if (state.disposed || !parentId) return false;
    const unreadList = getSortedUnreadForParent(parentId);
    const targetSqId = preferredSqId || unreadList[0]?.sqId;
    if (!targetSqId) return false;

    const st = sqTracker.store?.getState?.();
    const { sqToParent } = collectSideQuestionGraph(st);
    const info = sqToParent.get(targetSqId);
    const ownerId = info?.parentId || parentId;
    const tabId = `${SQ_TAB_PREFIX}${targetSqId}`;

    if (sqTracker.store?.dispatch) {
      if (info?.isLegacyOnly) {
        const legacy = st?.sideQuestion?.states?.[ownerId];
        if (Array.isArray(legacy?.history)) {
          const idx = legacy.history.findIndex((h) => h?.cascadeId === targetSqId);
          if (idx >= 0) {
            try {
              sqTracker.store.dispatch({
                type: 'sideQuestion/setSideQuestionIndex',
                payload: { conversationId: ownerId, index: idx }
              });
            } catch {}
          }
        }
        try {
          sqTracker.store.dispatch({ type: 'sideQuestion/restoreSideQuestion', payload: ownerId });
        } catch {}
      } else {
        const panelScope = { kind: 'cascadeId', cascadeId: parentId };
        try {
          sqTracker.store.dispatch({
            type: 'sidePanelV2/setContent',
            payload: {
              panelScope,
              content: {
                type: 'sideQuestionView',
                sideQuestionView: { cascadeId: targetSqId, parentCascadeId: ownerId }
              },
              tabId
            }
          });
        } catch {}
        try {
          sqTracker.store.dispatch({
            type: 'sidePanel/setSidePanelOpen',
            payload: { panelScope, isOpen: true }
          });
        } catch {}
      }
    }

    // 若不在目标父对话，点击原生行链接无刷新切换
    const curPrimary = getPrimaryActiveParentId(st);
    if (curPrimary !== parentId) {
      let row = rowEl;
      if (!row && typeof document !== 'undefined') {
        for (const r of document.querySelectorAll?.('[data-testid="conversation-row-sidebar"][data-cascade-id]') || []) {
          if (r.getAttribute?.('data-cascade-id') === parentId) { row = r; break; }
        }
      }
      const link = row?.querySelector?.('a[href]') || row?.querySelector?.('a') || row;
      try { link?.click?.(); } catch {}
    }

    // 同步点击目标 Tab 按钮以覆盖可能残留在 URL 的 ?tab= 参数
    if (!info?.isLegacyOnly && typeof document !== 'undefined') {
      if (sqTracker.jumpTimer) { clearInterval(sqTracker.jumpTimer); sqTracker.jumpTimer = null; }
      const tryClickTab = () => {
        const strip = document.querySelector?.('[data-side-panel-strip]');
        if (!strip) return false;
        if (strip.getAttribute?.('data-active-tab-id') === tabId) return true;
        const buttons = strip.querySelectorAll?.('[data-tab-id]') || [];
        for (const tabBtn of buttons) {
          if (tabBtn.getAttribute?.('data-tab-id') === tabId && typeof tabBtn.click === 'function') {
            tabBtn.click();
            return true;
          }
        }
        return false;
      };
      if (!tryClickTab()) {
        const deadline = Date.now() + SQ_JUMP_TAB_RETRY_MS;
        sqTracker.jumpTimer = setInterval(() => {
          if (state.disposed || tryClickTab() || Date.now() >= deadline) {
            clearInterval(sqTracker.jumpTimer);
            sqTracker.jumpTimer = null;
          }
        }, 60);
      }
    }

    // 立刻复检已读并刷新视图
    setTimeout(() => {
      if (!state.disposed) onHostStoreChange();
    }, 80);
    return true;
  }

  function createSqDotEl() {
    const wrap = document.createElement('span');
    wrap.setAttribute(SQ_UNREAD_DOT_ATTR, 'true');
    wrap.setAttribute('role', 'img');
    const glow = document.createElement('span');
    glow.className = 'ag-sq-glow';
    const ring = document.createElement('span');
    ring.className = 'ag-sq-ring';
    wrap.appendChild(glow);
    wrap.appendChild(ring);
    return wrap;
  }

  function createSqJumpButton(parentId, rowEl) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute(SQ_UNREAD_JUMP_ATTR, 'true');
    btn.setAttribute('data-cascade-id', parentId);
    btn.innerHTML = `${SQ_JUMP_SVG}<span class="ag-sq-jump-badge" aria-hidden="true"></span>`;
    btn.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
    btn.addEventListener('mousedown', (e) => { e.stopPropagation(); });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const cid = btn.getAttribute?.('data-cascade-id') || parentId;
      const targetSq = btn.getAttribute?.('data-sq-id') || null;
      jumpToUnreadSideQuestion(cid, rowEl, targetSq);
    });
    return btn;
  }

  function syncSideQuestionUnreadDom() {
    if (state.disposed || typeof document === 'undefined') return;
    ensureSideQuestionUnreadStyle();

    const st = sqTracker.store?.getState?.();
    const activeParents = getActiveParentIds(st);
    const allUnreadSqIds = new Set();
    for (const sqMap of sqTracker.unreadByParent.values()) {
      for (const sqId of sqMap.keys()) allUnreadSqIds.add(sqId);
    }
    const { runningSqIds, runningByParent } = collectRunningSideQuestions(st);

    let renderedAny = false;
    // 1) 同步侧边栏每一行：未读圆环（优先于运行态） / 运行中缺口旋转环 + Hover 旁路直达按钮
    const rows = document.querySelectorAll?.('[data-testid="conversation-row-sidebar"][data-cascade-id]') || [];
    for (const row of rows) {
      const cascadeId = row.getAttribute?.('data-cascade-id') || '';
      const unreadList = cascadeId ? getSortedUnreadForParent(cascadeId) : [];
      const runningList = cascadeId ? (runningByParent.get(cascadeId) || []) : [];
      const hasUnread = unreadList.length > 0;
      const showRowUnread = hasUnread && !activeParents.has(cascadeId);
      const showRowRunning = !showRowUnread && runningList.length > 0;

      const statusBox = row.querySelector?.('.agy-row-status');
      const existingDot = statusBox?.querySelector?.(`[${SQ_UNREAD_DOT_ATTR}="true"]`) || null;
      if ((showRowUnread || showRowRunning) && statusBox) {
        renderedAny = true;
        const mode = showRowUnread ? 'unread' : 'running';
        if (showRowUnread) {
          if (row.getAttribute?.(SQ_UNREAD_ROW_ATTR) !== 'true') row.setAttribute(SQ_UNREAD_ROW_ATTR, 'true');
          if (row.hasAttribute?.(SQ_RUNNING_ROW_ATTR)) row.removeAttribute(SQ_RUNNING_ROW_ATTR);
        } else {
          if (row.getAttribute?.(SQ_RUNNING_ROW_ATTR) !== 'true') row.setAttribute(SQ_RUNNING_ROW_ATTR, 'true');
          if (row.hasAttribute?.(SQ_UNREAD_ROW_ATTR)) row.removeAttribute(SQ_UNREAD_ROW_ATTR);
        }
        const tip = showRowUnread ? formatSqTooltip(unreadList, false) : formatSqRunningTooltip(runningList);
        const dotEl = existingDot || createSqDotEl();
        if (dotEl.getAttribute?.('data-sq-mode') !== mode) dotEl.setAttribute('data-sq-mode', mode);
        if (dotEl.getAttribute?.('aria-label') !== tip) dotEl.setAttribute('aria-label', tip);
        if (dotEl.getAttribute?.('title') !== tip) dotEl.setAttribute('title', tip);
        if (!existingDot) statusBox.appendChild(dotEl);
      } else {
        if (row.hasAttribute?.(SQ_UNREAD_ROW_ATTR)) row.removeAttribute(SQ_UNREAD_ROW_ATTR);
        if (row.hasAttribute?.(SQ_RUNNING_ROW_ATTR)) row.removeAttribute(SQ_RUNNING_ROW_ATTR);
        if (existingDot) existingDot.remove?.();
      }

      const actionsBox = row.querySelector?.('.agy-row-actions');
      const existingJump = actionsBox?.querySelector?.(`button[${SQ_UNREAD_JUMP_ATTR}="true"]`) || null;
      if (hasUnread && actionsBox) {
        renderedAny = true;
        const jumpTip = formatSqTooltip(unreadList, true);
        const topSqId = unreadList[0]?.sqId || '';
        const btn = existingJump || createSqJumpButton(cascadeId, row);
        if (btn.getAttribute?.('data-cascade-id') !== cascadeId) btn.setAttribute('data-cascade-id', cascadeId);
        if (btn.getAttribute?.('data-sq-id') !== topSqId) btn.setAttribute('data-sq-id', topSqId);
        if (btn.getAttribute?.('aria-label') !== jumpTip) btn.setAttribute('aria-label', jumpTip);
        if (btn.getAttribute?.('title') !== jumpTip) btn.setAttribute('title', jumpTip);
        if (!existingJump) actionsBox.appendChild(btn);
      } else if (existingJump) {
        existingJump.remove?.();
      }
    }

    // 2) 同步右侧 AuxPane 的 Side Question Tab 未读紫环 / 执行中旋转缺口环
    const sqTabs = document.querySelectorAll?.(`[data-tab-id^="${SQ_TAB_PREFIX}"]`) || [];
    for (const tabBtn of sqTabs) {
      const tabId = tabBtn.getAttribute?.('data-tab-id') || '';
      const sqId = tabId.startsWith(SQ_TAB_PREFIX) ? tabId.slice(SQ_TAB_PREFIX.length) : '';
      const isRunning = Boolean(sqId && runningSqIds.has(sqId));
      const isUnread = Boolean(sqId && !isRunning && allUnreadSqIds.has(sqId));
      if (isRunning) {
        renderedAny = true;
        if (tabBtn.getAttribute?.(SQ_RUNNING_TAB_ATTR) !== 'true') tabBtn.setAttribute(SQ_RUNNING_TAB_ATTR, 'true');
        if (tabBtn.hasAttribute?.(SQ_UNREAD_TAB_ATTR)) tabBtn.removeAttribute(SQ_UNREAD_TAB_ATTR);
      } else if (isUnread) {
        renderedAny = true;
        if (tabBtn.getAttribute?.(SQ_UNREAD_TAB_ATTR) !== 'true') tabBtn.setAttribute(SQ_UNREAD_TAB_ATTR, 'true');
        if (tabBtn.hasAttribute?.(SQ_RUNNING_TAB_ATTR)) tabBtn.removeAttribute(SQ_RUNNING_TAB_ATTR);
      } else {
        if (tabBtn.hasAttribute?.(SQ_UNREAD_TAB_ATTR)) tabBtn.removeAttribute(SQ_UNREAD_TAB_ATTR);
        if (tabBtn.hasAttribute?.(SQ_RUNNING_TAB_ATTR)) tabBtn.removeAttribute(SQ_RUNNING_TAB_ATTR);
      }
    }

    // 3) 当选中对话右侧 AuxPane 处于折叠状态时，在顶部「切换侧面板」按钮亮紫环（未读优先于运行中）
    const primaryActive = getPrimaryActiveParentId(st);
    const activeUnread = primaryActive ? getSortedUnreadForParent(primaryActive) : [];
    const activeRunning = primaryActive ? (runningByParent.get(primaryActive) || []) : [];
    const auxClosed = primaryActive ? !isAuxPaneOpenForParent(st, primaryActive) : false;
    const auxToggleMode = auxClosed ? (activeUnread.length > 0 ? 'true' : (activeRunning.length > 0 ? 'running' : '')) : '';
    const auxToggles = document.querySelectorAll?.('[data-testid="toggle-aux-sidebar"],[data-testid="mobile-toggle-aux-sidebar"]') || [];
    for (const toggleBtn of auxToggles) {
      if (auxToggleMode) {
        renderedAny = true;
        if (toggleBtn.getAttribute?.(SQ_UNREAD_AUX_TOGGLE_ATTR) !== auxToggleMode) {
          toggleBtn.setAttribute(SQ_UNREAD_AUX_TOGGLE_ATTR, auxToggleMode);
        }
      } else if (toggleBtn.hasAttribute?.(SQ_UNREAD_AUX_TOGGLE_ATTR)) {
        toggleBtn.removeAttribute(SQ_UNREAD_AUX_TOGGLE_ATTR);
      }
    }
    sqTracker.hasRenderedBadges = renderedAny;
  }

  function scheduleSqRender() {
    if (state.disposed || sqTracker.renderScheduled) return;
    sqTracker.renderScheduled = true;
    const flush = () => {
      sqTracker.renderScheduled = false;
      if (state.disposed) return;
      syncSideQuestionUnreadDom();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flush);
    else setTimeout(flush, 0);
  }

  function onSqWindowAttention() {
    if (state.disposed) return;
    if (!sqTracker.store || !sqTracker.trajectoriesCtx) discoverHostRuntime();
    onHostStoreChange();
  }

  function onSqDocClick(e) {
    if (state.disposed) return;
    const tabBtn = e?.target?.closest?.(`[data-tab-id^="${SQ_TAB_PREFIX}"]`);
    if (tabBtn) {
      setTimeout(() => {
        if (!state.disposed) onHostStoreChange();
      }, 30);
    }
  }

  function notifySideQuestionRouteChange() {
    if (state.disposed) return;
    if (!sqTracker.store || !sqTracker.trajectoriesCtx) discoverHostRuntime();
    onHostStoreChange();
  }

  function initSideQuestionUnread() {
    if (state.disposed) return;
    loadPersistedSqUnread();
    ensureSideQuestionUnreadStyle();
    discoverHostRuntime();

    if (!sqTracker.docBound && typeof window !== 'undefined' && typeof document !== 'undefined') {
      sqTracker.docBound = true;
      window.addEventListener?.('focus', onSqWindowAttention);
      window.addEventListener?.('popstate', onSqWindowAttention);
      document.addEventListener?.('visibilitychange', onSqWindowAttention);
      document.addEventListener?.('click', onSqDocClick, true);
    }

    if (!sqTracker.observer && typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      const target = document.body || document.documentElement;
      if (target) {
        sqTracker.observer = new MutationObserver((records) => {
          if (state.disposed) return;
          if (!sqTracker.store || !sqTracker.trajectoriesCtx) discoverHostRuntime();
          let auxAttrChanged = false;
          if (Array.isArray(records)) {
            for (const r of records) {
              if (r?.type === 'attributes') { auxAttrChanged = true; break; }
            }
          }
          if (auxAttrChanged) {
            onHostStoreChange();
            return;
          }
          if (sqTracker.unreadByParent.size === 0 && sqTracker.activeWatches.size === 0 && !sqTracker.hasRenderedBadges) return;
          if (!sqTracker.mutationTimer) {
            sqTracker.mutationTimer = setTimeout(() => {
              sqTracker.mutationTimer = null;
              if (!state.disposed) scheduleSqRender();
            }, 120);
          }
        });
        try {
          sqTracker.observer.observe(target, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-active-tab-id', 'data-aux-pane-open', 'data-side-panel-open']
          });
        } catch {}
      }
    }

    if (!sqTracker.store || !sqTracker.trajectoriesCtx) {
      let attempts = 0;
      sqTracker.retryTimer = setInterval(() => {
        attempts++;
        if (state.disposed || (discoverHostRuntime() && sqTracker.store && sqTracker.trajectoriesCtx) || attempts >= 40) {
          clearInterval(sqTracker.retryTimer);
          sqTracker.retryTimer = null;
        }
      }, 500);
    }

    syncSideQuestionUnreadDom();
  }

  function disposeSideQuestionUnread() {
    if (sqTracker.retryTimer) { clearInterval(sqTracker.retryTimer); sqTracker.retryTimer = null; }
    if (sqTracker.jumpTimer) { clearInterval(sqTracker.jumpTimer); sqTracker.jumpTimer = null; }
    if (sqTracker.mutationTimer) { clearTimeout(sqTracker.mutationTimer); sqTracker.mutationTimer = null; }
    try { sqTracker.storeUnsub?.(); } catch {}
    sqTracker.storeUnsub = null;
    sqTracker.store = null;
    sqTracker.trajectoriesCtx = null;
    sqTracker.hasRenderedBadges = false;
    releaseAllSqWatches();
    try { sqTracker.observer?.disconnect?.(); } catch {}
    sqTracker.observer = null;
    if (sqTracker.docBound && typeof window !== 'undefined' && typeof document !== 'undefined') {
      window.removeEventListener?.('focus', onSqWindowAttention);
      window.removeEventListener?.('popstate', onSqWindowAttention);
      document.removeEventListener?.('visibilitychange', onSqWindowAttention);
      document.removeEventListener?.('click', onSqDocClick, true);
      sqTracker.docBound = false;
    }
    if (typeof document !== 'undefined') {
      try {
        for (const elNode of document.querySelectorAll?.(`[${SQ_UNREAD_ROW_ATTR}]`) || []) {
          elNode.removeAttribute?.(SQ_UNREAD_ROW_ATTR);
        }
        for (const elNode of document.querySelectorAll?.(`[${SQ_RUNNING_ROW_ATTR}]`) || []) {
          elNode.removeAttribute?.(SQ_RUNNING_ROW_ATTR);
        }
        for (const elNode of document.querySelectorAll?.(`[${SQ_UNREAD_DOT_ATTR}]`) || []) {
          elNode.remove?.();
        }
        for (const elNode of document.querySelectorAll?.(`[${SQ_UNREAD_JUMP_ATTR}]`) || []) {
          elNode.remove?.();
        }
        for (const elNode of document.querySelectorAll?.(`[${SQ_UNREAD_TAB_ATTR}]`) || []) {
          elNode.removeAttribute?.(SQ_UNREAD_TAB_ATTR);
        }
        for (const elNode of document.querySelectorAll?.(`[${SQ_RUNNING_TAB_ATTR}]`) || []) {
          elNode.removeAttribute?.(SQ_RUNNING_TAB_ATTR);
        }
        for (const elNode of document.querySelectorAll?.(`[${SQ_UNREAD_AUX_TOGGLE_ATTR}]`) || []) {
          elNode.removeAttribute?.(SQ_UNREAD_AUX_TOGGLE_ATTR);
        }
        document.getElementById?.(SQ_UNREAD_STYLE_ID)?.remove?.();
      } catch {}
    }
  }

  function getSideQuestionUnreadSnapshotForTest() {
    const unread = {};
    for (const [parentId, map] of sqTracker.unreadByParent.entries()) {
      unread[parentId] = Array.from(map.entries()).map(([sqId, meta]) => ({
        sqId,
        completedAt: meta.completedAt,
        title: meta.title || ''
      }));
    }
    return {
      connectedStore: Boolean(sqTracker.store),
      connectedTrajectoriesCtx: Boolean(sqTracker.trajectoriesCtx),
      watchedSqIds: Array.from(sqTracker.activeWatches.keys()),
      runningSqIds: Array.from(sqTracker.activeWatches.entries())
        .filter(([, e]) => e?.sawRunning && !e?.sawCanceling)
        .map(([id]) => id),
      passiveSqId: sqTracker.passiveWatch?.sqId || null,
      unread
    };
  }
