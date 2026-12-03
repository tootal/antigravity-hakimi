'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { safeReadJsonSync, safeWriteJsonSync } = require('./meter-storage');
const { findMatchedQuotaGroup, groupModelProduct, formatResetTimeZh } = require('./meter-core');

const QUOTA_CYCLE_FILE_NAME = 'quota_cycles_v1.json';
const QUOTA_CYCLE_SCHEMA_VERSION = '1.0.0';
const RESET_TIME_SHIFT_TOLERANCE_MS = 10 * 60 * 1000;
const REBOUND_FRACTION_THRESHOLD = 0.10;
const FULL_REBOUND_MIN_PREV_FRACTION = 0.95;
const FULL_REBOUND_TARGET_FRACTION = 0.995;
const CALIBRATION_MIN_ACCOUNT_DROP = 0.02;
const WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_PREVIOUS_CYCLES = 5;

const DEFAULT_QUOTA_SHARE_WEIGHTS = Object.freeze({
  input: 1,
  output: 4,
  cacheRead: 0.1,
});
const DEFAULT_WARN_THRESHOLD_PCT = 50;

function getQuotaCycleStorePath(overridePathOrDir) {
  if (overridePathOrDir) {
    if (String(overridePathOrDir).endsWith('.json')) return overridePathOrDir;
    return path.join(overridePathOrDir, QUOTA_CYCLE_FILE_NAME);
  }
  if (process.env.AG_DIR) {
    return path.join(process.env.AG_DIR, QUOTA_CYCLE_FILE_NAME);
  }
  const home = process.env.USERPROFILE || os.homedir();
  return path.join(home, '.gemini', 'antigravity', QUOTA_CYCLE_FILE_NAME);
}

function normalizeEmailKey(email) {
  if (typeof email !== 'string') return '';
  return email.trim().toLowerCase();
}

function normalizeQuotaGroupKey(displayName) {
  const s = String(displayName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'default';
}

function classifyBucketWindowKind(bucket) {
  const w = String(bucket?.window || '').trim().toLowerCase();
  const d = String(bucket?.displayName || '').trim().toLowerCase();
  if (w === '5h' || w === '5_hour' || w === '5 hours' || /\b5\s*h(?:our)?s?\b/.test(w) || /\b5\s*h(?:our)?s?\b/.test(d)) {
    return '5h';
  }
  if (w === 'weekly' || w === 'week' || w === '7d' || /\bweek(?:ly)?\b/.test(w) || /\bweek(?:ly)?\b/.test(d)) {
    return 'weekly';
  }
  if (w === 'daily' || w === 'day' || w === '24h' || /\bdaily\b/.test(w)) {
    return 'daily';
  }
  return 'other';
}

function isValidFraction(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function pickPrimaryCycleBucket(group) {
  if (!group || !Array.isArray(group.buckets)) return null;
  const active = group.buckets.filter(
    (b) => b && !b.disabled && isValidFraction(b.remainingFraction)
  );
  if (!active.length) return null;

  const pickTightest = (list) =>
    list.reduce((best, item) => (!best || item.remainingFraction < best.remainingFraction ? item : best), null);

  const weekly = pickTightest(active.filter((b) => classifyBucketWindowKind(b) === 'weekly'));
  if (weekly) return { bucket: weekly, windowKind: 'weekly' };

  const non5h = pickTightest(active.filter((b) => classifyBucketWindowKind(b) !== '5h'));
  if (non5h) return { bucket: non5h, windowKind: classifyBucketWindowKind(non5h) };

  return null;
}

function parseIsoMs(isoStr) {
  if (!isoStr || typeof isoStr !== 'string') return null;
  const ms = Date.parse(isoStr);
  return Number.isFinite(ms) ? ms : null;
}

function sanitizeWeightNumber(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) return fallback;
  return Number(n.toFixed(4));
}

function sanitizeWeights(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    input: sanitizeWeightNumber(src.input, DEFAULT_QUOTA_SHARE_WEIGHTS.input),
    output: sanitizeWeightNumber(src.output, DEFAULT_QUOTA_SHARE_WEIGHTS.output),
    cacheRead: sanitizeWeightNumber(src.cacheRead, DEFAULT_QUOTA_SHARE_WEIGHTS.cacheRead),
  };
}

function sanitizeReferenceTokens(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n);
}

function sanitizeWarnThresholdPct(raw, fallback = DEFAULT_WARN_THRESHOLD_PCT) {
  if (raw === null || raw === '') return null;
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 100) return fallback;
  return Number(n.toFixed(1));
}

function sanitizeAccountConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const weights = sanitizeWeights(src.weights);
  const groups = {};
  if (src.groups && typeof src.groups === 'object' && !Array.isArray(src.groups)) {
    for (const [k, v] of Object.entries(src.groups)) {
      if (!v || typeof v !== 'object') continue;
      const gk = normalizeQuotaGroupKey(k);
      groups[gk] = {
        referenceWeightedTokens: sanitizeReferenceTokens(v.referenceWeightedTokens),
        warnThresholdPct: sanitizeWarnThresholdPct(v.warnThresholdPct, DEFAULT_WARN_THRESHOLD_PCT),
      };
    }
  }
  return { weights, groups };
}

function createEmptyStore() {
  return {
    version: QUOTA_CYCLE_SCHEMA_VERSION,
    updatedAt: '',
    accounts: {},
  };
}

function loadQuotaCycleStore(overridePathOrDir) {
  const p = getQuotaCycleStorePath(overridePathOrDir);
  const bakPath = p.replace(/\.json$/i, '') + '.bak.json';
  const res = safeReadJsonSync(p, null, {
    backupPath: bakPath,
    validate: (d) => d && typeof d === 'object' && d.accounts && typeof d.accounts === 'object',
  });
  if (!res.exists || !res.ok || !res.data) {
    return createEmptyStore();
  }
  const accounts = {};
  for (const [rawEmail, entry] of Object.entries(res.data.accounts || {})) {
    const email = normalizeEmailKey(rawEmail);
    if (!email || !entry || typeof entry !== 'object') continue;
    accounts[email] = {
      config: sanitizeAccountConfig(entry.config),
      groups: entry.groups && typeof entry.groups === 'object' ? { ...entry.groups } : {},
    };
  }
  return {
    version: res.data.version || QUOTA_CYCLE_SCHEMA_VERSION,
    updatedAt: typeof res.data.updatedAt === 'string' ? res.data.updatedAt : '',
    accounts,
  };
}

function saveQuotaCycleStore(store, overridePathOrDir) {
  const p = getQuotaCycleStorePath(overridePathOrDir);
  const bakPath = p.replace(/\.json$/i, '') + '.bak.json';
  const payload = {
    version: QUOTA_CYCLE_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    accounts: store?.accounts && typeof store.accounts === 'object' ? store.accounts : {},
  };
  const res = safeWriteJsonSync(p, payload, {
    validate: (d) => d && typeof d === 'object' && d.accounts && typeof d.accounts === 'object',
  });
  if (res.ok) {
    try {
      if (!fs.existsSync(bakPath) || Math.random() < 0.2) {
        fs.copyFileSync(p, bakPath);
      }
    } catch {}
  }
  return res;
}

function generateCycleId(nowMs) {
  const rand = crypto.randomBytes(3).toString('hex');
  return `cyc_${nowMs}_${rand}`;
}

function computeWeightedTokens(inputTokens, outputTokens, cacheReadTokens, weights = DEFAULT_QUOTA_SHARE_WEIGHTS) {
  const w = sanitizeWeights(weights);
  const inp = Math.max(0, Number(inputTokens) || 0);
  const out = Math.max(0, Number(outputTokens) || 0);
  const cache = Math.max(0, Number(cacheReadTokens) || 0);
  return Math.round(inp * w.input + out * w.output + cache * w.cacheRead);
}

function getWindowDurationMs(windowKind) {
  if (windowKind === 'weekly') return WEEKLY_WINDOW_MS;
  if (windowKind === 'daily') return DAILY_WINDOW_MS;
  return null;
}

function archivePreviousCycle(prev, endedAtMs, nextReason) {
  if (!prev || typeof prev !== 'object') return [];
  const prevList = Array.isArray(prev.previousCycles) ? prev.previousCycles.slice(0, MAX_PREVIOUS_CYCLES - 1) : [];
  const archived = {
    cycleId: prev.cycleId || null,
    startedAt: prev.startedAt || null,
    endedAt: endedAtMs,
    resetReason: prev.resetReason || 'initial',
    endedBy: nextReason,
    startRemainingFraction: prev.cycleStartRemainingFraction ?? null,
    endRemainingFraction: prev.lastRemainingFraction ?? null,
    lastResetTime: prev.lastResetTime || null,
  };
  return [archived, ...prevList].slice(0, MAX_PREVIOUS_CYCLES);
}

function sumGroupWeightedTokensForCycle(calls, email, groupKey, rawGroups, startedAt, allowUnassignedLegacy, weights) {
  if (!Array.isArray(calls) || !calls.length) return 0;
  let totalWeighted = 0;
  for (const call of calls) {
    if (!call || typeof call !== 'object' || call.remoteHostId) continue;
    const ts = getCallTimestampMs(call);
    if (!ts || ts < startedAt) continue;
    const callEmail = normalizeEmailKey(call.accountEmail || call.email || '');
    if (callEmail && callEmail !== email) continue;
    if (!callEmail && !allowUnassignedLegacy) continue;
    const candidates = [call.modelLabel, call.model, call.modelExactId, call.modelKey].filter(Boolean);
    if (!candidates.length) continue;
    const matched = findMatchedQuotaGroup(candidates, rawGroups);
    if (!matched || normalizeQuotaGroupKey(matched.displayName) !== groupKey) continue;
    const inp = Math.max(0, Number(call.inputTokens ?? call.input_tokens ?? 0) || 0);
    const out = Math.max(0, Number(call.outputTokens ?? call.output_tokens ?? 0) || 0);
    const cache = Math.max(0, Number(call.cacheReadTokens ?? call.cacheTokens ?? call.cache_read_tokens ?? 0) || 0);
    if (inp + out + cache <= 0) continue;
    totalWeighted += computeWeightedTokens(inp, out, cache, weights);
  }
  return totalWeighted;
}

/**
 * Reconcile persisted cycle anchors against live RetrieveUserQuotaSummary groups.
 * Detects natural reset (now >= lastResetMs), resetTime shift (>10m), sudden Google rebound,
 * and attributes observed quota drops to this machine when local calls occurred since last drop.
 */
function reconcileAccountQuotaCycles(store, accountEmail, quotaGroups, options = {}) {
  const email = normalizeEmailKey(accountEmail);
  if (!email || !Array.isArray(quotaGroups) || !quotaGroups.length) {
    return { changed: false, accountEntry: null };
  }
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const multiAccountDetected = Boolean(options.multiAccountDetected) || Object.keys(store.accounts || {}).length > 1;
  const calls = Array.isArray(options.calls) ? options.calls : null;

  if (!store.accounts) store.accounts = {};
  let changed = false;
  if (!store.accounts[email]) {
    store.accounts[email] = {
      config: sanitizeAccountConfig(null),
      groups: {},
    };
    changed = true;
  }
  const accountEntry = store.accounts[email];
  if (!accountEntry.config) {
    accountEntry.config = sanitizeAccountConfig(null);
    changed = true;
  }
  if (!accountEntry.groups || typeof accountEntry.groups !== 'object') {
    accountEntry.groups = {};
    changed = true;
  }
  const weights = sanitizeWeights(accountEntry.config?.weights);
  const activeRawGroups = quotaGroups.filter((g) => Boolean(pickPrimaryCycleBucket(g)));

  for (const group of quotaGroups) {
    if (!group || typeof group !== 'object') continue;
    const picked = pickPrimaryCycleBucket(group);
    if (!picked) continue;
    const { bucket, windowKind } = picked;
    const displayName = String(group.displayName || bucket.displayName || bucket.bucketId || '').trim();
    if (!displayName) continue;
    const groupKey = normalizeQuotaGroupKey(displayName);
    const remainingFraction = Number(bucket.remainingFraction);
    const resetTime = typeof bucket.resetTime === 'string' && bucket.resetTime.trim() ? bucket.resetTime.trim() : null;
    const resetMs = parseIsoMs(resetTime);
    const windowMs = getWindowDurationMs(windowKind);

    const prev = accountEntry.groups[groupKey] || null;
    if (!prev) {
      let startedAt = now;
      if (!multiAccountDetected && remainingFraction < FULL_REBOUND_TARGET_FRACTION && resetMs && resetMs > now && windowMs) {
        const inferred = resetMs - windowMs;
        if (inferred <= now) startedAt = inferred;
      }
      const allowLegacy = !multiAccountDetected;
      const initialSettled =
        calls && remainingFraction < FULL_REBOUND_TARGET_FRACTION
          ? sumGroupWeightedTokensForCycle(calls, email, groupKey, activeRawGroups, startedAt, allowLegacy, weights)
          : 0;
      accountEntry.groups[groupKey] = {
        groupKey,
        displayName,
        window: windowKind,
        cycleId: generateCycleId(now),
        startedAt,
        startedAtIso: new Date(startedAt).toISOString(),
        resetReason: 'initial',
        allowUnassignedLegacy: allowLegacy,
        cycleStartRemainingFraction: remainingFraction,
        observedLocalDrop: 0,
        lastSettledWeightedTokens: initialSettled,
        lastResetTime: resetTime,
        lastResetMs: resetMs,
        lastRemainingFraction: remainingFraction,
        lastSeenAt: now,
        previousCycles: [],
      };
      changed = true;
      continue;
    }

    let resetReason = null;
    let nextStartedAt = now;

    // 1. Natural expiry: previous reset deadline has passed
    if (prev.lastResetMs != null && now >= prev.lastResetMs) {
      resetReason = 'natural_reset';
      if (windowMs && now - prev.lastResetMs < windowMs) {
        nextStartedAt = prev.lastResetMs;
      } else if (windowMs && resetMs && resetMs > now && remainingFraction < FULL_REBOUND_TARGET_FRACTION) {
        nextStartedAt = Math.min(now, resetMs - windowMs);
      } else {
        nextStartedAt = now;
      }
    }
    // 2. Significant resetTime shift (excluding initial anchor from null -> concrete resetTime)
    else if (
      prev.lastResetMs != null &&
      resetMs != null &&
      Math.abs(resetMs - prev.lastResetMs) > RESET_TIME_SHIFT_TOLERANCE_MS
    ) {
      resetReason = 'reset_time_shifted';
      nextStartedAt = now;
    }
    // 3. Sudden quota rebound (Google mid-cycle reset or top-up without changing resetTime)
    else if (
      prev.lastRemainingFraction != null &&
      (
        (remainingFraction - prev.lastRemainingFraction) >= REBOUND_FRACTION_THRESHOLD ||
        (remainingFraction >= FULL_REBOUND_TARGET_FRACTION && prev.lastRemainingFraction <= FULL_REBOUND_MIN_PREV_FRACTION)
      )
    ) {
      resetReason = 'fraction_rebounded';
      nextStartedAt = now;
    }

    if (resetReason) {
      accountEntry.groups[groupKey] = {
        groupKey,
        displayName,
        window: windowKind,
        cycleId: generateCycleId(now),
        startedAt: nextStartedAt,
        startedAtIso: new Date(nextStartedAt).toISOString(),
        resetReason,
        allowUnassignedLegacy: false,
        cycleStartRemainingFraction: remainingFraction,
        observedLocalDrop: 0,
        lastSettledWeightedTokens: 0,
        lastResetTime: resetTime,
        lastResetMs: resetMs,
        lastRemainingFraction: remainingFraction,
        lastSeenAt: now,
        previousCycles: archivePreviousCycle(prev, now, resetReason),
      };
      changed = true;
    } else {
      const nextDisplayName = displayName || prev.displayName;
      const nextWindow = windowKind || prev.window;
      const nextStartFrac =
        prev.cycleStartRemainingFraction != null
          ? prev.cycleStartRemainingFraction
          : remainingFraction;
      let nextObservedLocalDrop = Math.max(0, Number(prev.observedLocalDrop) || 0);
      let nextSettledWeighted = Math.max(0, Number(prev.lastSettledWeightedTokens) || 0);

      if (
        calls &&
        isValidFraction(prev.lastRemainingFraction) &&
        remainingFraction < prev.lastRemainingFraction - 0.0001
      ) {
        const drop = prev.lastRemainingFraction - remainingFraction;
        const currentWeighted = sumGroupWeightedTokensForCycle(
          calls,
          email,
          groupKey,
          activeRawGroups,
          prev.startedAt || now,
          Boolean(prev.allowUnassignedLegacy),
          weights
        );
        if (currentWeighted > nextSettledWeighted) {
          const maxPossible = Math.max(0, (isValidFraction(nextStartFrac) ? nextStartFrac : 1) - remainingFraction);
          nextObservedLocalDrop = Number(Math.min(maxPossible, nextObservedLocalDrop + drop).toFixed(4));
          nextSettledWeighted = currentWeighted;
        }
      }

      const anchorChanged =
        prev.displayName !== nextDisplayName ||
        prev.window !== nextWindow ||
        prev.lastResetTime !== resetTime ||
        prev.lastResetMs !== resetMs ||
        prev.lastRemainingFraction !== remainingFraction ||
        prev.cycleStartRemainingFraction !== nextStartFrac ||
        (Number(prev.observedLocalDrop) || 0) !== nextObservedLocalDrop ||
        (Number(prev.lastSettledWeightedTokens) || 0) !== nextSettledWeighted;

      if (anchorChanged) {
        accountEntry.groups[groupKey] = {
          ...prev,
          displayName: nextDisplayName,
          window: nextWindow,
          cycleStartRemainingFraction: nextStartFrac,
          observedLocalDrop: nextObservedLocalDrop,
          lastSettledWeightedTokens: nextSettledWeighted,
          lastResetTime: resetTime,
          lastResetMs: resetMs,
          lastRemainingFraction: remainingFraction,
          lastSeenAt: now,
        };
        changed = true;
      }
    }
  }

  return { changed, accountEntry };
}

function getCallTimestampMs(call) {
  if (!call || typeof call !== 'object') return 0;
  if (Number.isFinite(Number(call.timestamp)) && Number(call.timestamp) > 0) {
    return Number(call.timestamp);
  }
  if (call.created_at) {
    const ms = Date.parse(call.created_at);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  if (call.date) {
    const ms = Date.parse(call.date);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return Number(call.updatedAt) || 0;
}

function calcUsedPctFromFraction(frac) {
  if (!isValidFraction(frac)) return null;
  return frac <= 0 ? 100 : Math.min(99, Math.max(0, Math.round((1 - frac) * 100)));
}

function computeAlertLevel(estimatedPct, warnThresholdPct) {
  if (estimatedPct == null || !Number.isFinite(estimatedPct)) return 'none';
  if (warnThresholdPct == null || !Number.isFinite(warnThresholdPct) || warnThresholdPct <= 0) return 'none';
  if (estimatedPct >= warnThresholdPct) return 'danger';
  if (estimatedPct >= warnThresholdPct * 0.8) return 'warn';
  return 'normal';
}

function buildQuotaCycleSummary(options = {}) {
  const email = normalizeEmailKey(options.accountEmail);
  const tierName = typeof options.tierName === 'string' && options.tierName.trim() ? options.tierName.trim() : null;
  const quotaGroups = Array.isArray(options.quotaGroups) ? options.quotaGroups : [];
  const calls = Array.isArray(options.calls) ? options.calls : [];
  const store = options.store || createEmptyStore();
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();

  if (!email) {
    return {
      supported: true,
      ready: false,
      reason: 'no_account',
      accountEmail: null,
      tierName,
      generatedAt: now,
      weights: { ...DEFAULT_QUOTA_SHARE_WEIGHTS },
      groups: [],
    };
  }

  const accountEntry = store.accounts?.[email] || {
    config: sanitizeAccountConfig(null),
    groups: {},
  };
  const config = sanitizeAccountConfig(accountEntry.config);
  const weights = config.weights;

  const liveGroupsMap = new Map();
  const orderedLiveGroups = [];
  for (const g of quotaGroups) {
    const picked = pickPrimaryCycleBucket(g);
    if (!picked) continue;
    const displayName = String(g.displayName || picked.bucket.displayName || picked.bucket.bucketId || '').trim();
    if (!displayName) continue;
    const groupKey = normalizeQuotaGroupKey(displayName);
    if (liveGroupsMap.has(groupKey)) continue;
    const info = {
      groupKey,
      displayName,
      rawGroup: g,
      bucket: picked.bucket,
      window: picked.windowKind,
    };
    liveGroupsMap.set(groupKey, info);
    orderedLiveGroups.push(info);
  }

  // Fallback to persisted groups when live quotaGroups temporarily unavailable
  if (!orderedLiveGroups.length && accountEntry.groups && typeof accountEntry.groups === 'object') {
    for (const [gk, persisted] of Object.entries(accountEntry.groups)) {
      if (!persisted || typeof persisted !== 'object') continue;
      const displayName = persisted.displayName || gk;
      const info = {
        groupKey: gk,
        displayName,
        rawGroup: { displayName, buckets: [] },
        bucket: {
          remainingFraction: persisted.lastRemainingFraction ?? null,
          resetTime: persisted.lastResetTime || null,
          window: persisted.window || 'weekly',
        },
        window: persisted.window || 'weekly',
      };
      liveGroupsMap.set(gk, info);
      orderedLiveGroups.push(info);
    }
  }

  const groupStates = new Map();
  for (const info of orderedLiveGroups) {
    const persisted = accountEntry.groups?.[info.groupKey] || null;
    const startedAt = persisted?.startedAt || now;
    const groupCfg = config.groups?.[info.groupKey] || {
      referenceWeightedTokens: null,
      warnThresholdPct: DEFAULT_WARN_THRESHOLD_PCT,
    };
    groupStates.set(info.groupKey, {
      info,
      persisted,
      startedAt,
      groupCfg,
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      weightedTokens: 0,
      callsCount: 0,
      bySource: {
        desktop: { weightedTokens: 0, totalTokens: 0, callsCount: 0 },
        cli: { weightedTokens: 0, totalTokens: 0, callsCount: 0 },
      },
      modelsMap: new Map(),
    });
  }

  const matchGroupsList = orderedLiveGroups.map((g) => g.rawGroup);

  for (const call of calls) {
    if (!call || typeof call !== 'object') continue;
    if (call.remoteHostId) continue;
    const ts = getCallTimestampMs(call);
    if (!ts) continue;

    const callEmail = normalizeEmailKey(call.accountEmail || call.email || '');
    if (callEmail && callEmail !== email) continue;

    const modelCandidates = [
      call.modelLabel,
      call.model,
      call.modelExactId,
      call.modelKey,
    ].filter(Boolean);
    if (!modelCandidates.length) continue;

    let matchedGroup = findMatchedQuotaGroup(modelCandidates, matchGroupsList);
    if (!matchedGroup && call.quotaGroupKey && liveGroupsMap.has(call.quotaGroupKey)) {
      matchedGroup = liveGroupsMap.get(call.quotaGroupKey).rawGroup;
    }
    if (!matchedGroup) continue;

    const matchedKey = normalizeQuotaGroupKey(matchedGroup.displayName);
    const acc = groupStates.get(matchedKey);
    if (!acc) continue;

    // Unassigned legacy records are only included during initial single-account cycle
    if (!callEmail && !acc.persisted?.allowUnassignedLegacy) continue;
    if (ts < acc.startedAt) continue;

    const inp = Math.max(0, Number(call.inputTokens ?? call.input_tokens ?? 0) || 0);
    const out = Math.max(0, Number(call.outputTokens ?? call.output_tokens ?? 0) || 0);
    const thinking = Math.max(0, Number(call.thinkingTokens ?? call.thinking_output_tokens ?? 0) || 0);
    const cache = Math.max(0, Number(call.cacheReadTokens ?? call.cacheTokens ?? call.cache_read_tokens ?? 0) || 0);
    const tot = inp + out + cache;
    if (tot <= 0) continue;

    const wTok = computeWeightedTokens(inp, out, cache, weights);
    acc.inputTokens += inp;
    acc.outputTokens += out;
    acc.thinkingTokens += thinking;
    acc.cacheReadTokens += cache;
    acc.totalTokens += tot;
    acc.weightedTokens += wTok;
    acc.callsCount += 1;

    const srcKey = call.source === 'cli' ? 'cli' : 'desktop';
    acc.bySource[srcKey].weightedTokens += wTok;
    acc.bySource[srcKey].totalTokens += tot;
    acc.bySource[srcKey].callsCount += 1;

    const prod = groupModelProduct({
      modelId: call.modelExactId || call.modelKey || call.model,
      label: call.modelLabel || call.model || call.modelExactId || 'Unknown',
      effort: call.effort,
    });
    const mKey = prod.productKey || String(call.modelKey || call.model || 'unknown').toLowerCase();
    const mLabel = prod.productLabel || call.modelLabel || call.model || 'Unknown';
    let mEntry = acc.modelsMap.get(mKey);
    if (!mEntry) {
      mEntry = {
        modelKey: mKey,
        label: mLabel,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        weightedTokens: 0,
        callsCount: 0,
      };
      acc.modelsMap.set(mKey, mEntry);
    }
    mEntry.inputTokens += inp;
    mEntry.outputTokens += out;
    mEntry.thinkingTokens += thinking;
    mEntry.cacheReadTokens += cache;
    mEntry.totalTokens += tot;
    mEntry.weightedTokens += wTok;
    mEntry.callsCount += 1;
  }

  const summaryGroups = [];
  for (const acc of groupStates.values()) {
    const remainingFraction = isValidFraction(acc.info.bucket?.remainingFraction)
      ? acc.info.bucket.remainingFraction
      : (isValidFraction(acc.persisted?.lastRemainingFraction) ? acc.persisted.lastRemainingFraction : null);
    const accountUsedPct = calcUsedPctFromFraction(remainingFraction);
    const startFrac = isValidFraction(acc.persisted?.cycleStartRemainingFraction)
      ? acc.persisted.cycleStartRemainingFraction
      : null;
    const observedAccountDrop =
      startFrac != null && remainingFraction != null
        ? Number(Math.max(0, startFrac - remainingFraction).toFixed(4))
        : null;
    const canCalibrate = Boolean(
      acc.weightedTokens > 0 &&
      observedAccountDrop != null &&
      observedAccountDrop >= CALIBRATION_MIN_ACCOUNT_DROP
    );
    const suggestedReferenceWeightedTokens = canCalibrate
      ? Math.round(acc.weightedTokens / observedAccountDrop)
      : null;

    const refTokens = acc.groupCfg.referenceWeightedTokens;
    const warnPct = acc.groupCfg.warnThresholdPct;
    const estimatedPct =
      refTokens && refTokens > 0
        ? Number(((acc.weightedTokens / refTokens) * 100).toFixed(1))
        : null;
    const observedLocalDrop = Math.max(0, Number(acc.persisted?.observedLocalDrop) || 0);
    const observedLocalPct = Number((observedLocalDrop * 100).toFixed(1));
    const pctSource = estimatedPct != null ? 'calibrated' : 'observed';
    const localPct = estimatedPct != null ? estimatedPct : observedLocalPct;
    const alertLevel = computeAlertLevel(localPct, warnPct);

    const byModel = Array.from(acc.modelsMap.values()).sort(
      (a, b) => b.weightedTokens - a.weightedTokens || b.totalTokens - a.totalTokens
    );

    summaryGroups.push({
      groupKey: acc.info.groupKey,
      displayName: acc.info.displayName,
      window: acc.info.window,
      cycleId: acc.persisted?.cycleId || null,
      startedAt: acc.startedAt,
      startedAtIso: new Date(acc.startedAt).toISOString(),
      resetReason: acc.persisted?.resetReason || 'initial',
      resetTime: acc.info.bucket?.resetTime || acc.persisted?.lastResetTime || null,
      remainingFraction,
      accountUsedPct,
      cycleStartRemainingFraction: startFrac,
      observedAccountDrop,
      observedLocalDrop,
      observedLocalPct,
      localPct,
      pctSource,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      thinkingTokens: acc.thinkingTokens,
      cacheReadTokens: acc.cacheReadTokens,
      totalTokens: acc.totalTokens,
      weightedTokens: acc.weightedTokens,
      callsCount: acc.callsCount,
      bySource: acc.bySource,
      byModel,
      referenceWeightedTokens: refTokens,
      warnThresholdPct: warnPct,
      estimatedPct,
      alertLevel,
      canCalibrate,
      suggestedReferenceWeightedTokens,
      previousCyclesCount: Array.isArray(acc.persisted?.previousCycles) ? acc.persisted.previousCycles.length : 0,
    });
  }

  return {
    supported: true,
    ready: summaryGroups.length > 0,
    reason: summaryGroups.length > 0 ? null : 'no_primary_groups',
    accountEmail: email,
    tierName,
    generatedAt: now,
    weights,
    groups: summaryGroups,
  };
}

function formatCompactTokens(n) {
  const val = Number(n) || 0;
  if (val >= 1e9) return `${parseFloat((val / 1e9).toFixed(2))}B`;
  if (val >= 1e6) return `${parseFloat((val / 1e6).toFixed(2))}M`;
  if (val >= 1e3) return `${parseFloat((val / 1e3).toFixed(1))}K`;
  return String(Math.round(val));
}

function formatShortDateTime(tsOrIso) {
  const d = new Date(tsOrIso);
  if (Number.isNaN(d.getTime())) return '—';
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${m}/${day} ${h}:${min}`;
}

function formatResetReasonLabel(reason, lang = 'zh-CN') {
  const map = {
    initial: { 'zh-CN': '首次监测', 'zh-TW': '首次監測', en: 'Initial' },
    natural_reset: { 'zh-CN': '自然重置', 'zh-TW': '自然重置', en: 'Scheduled reset' },
    reset_time_shifted: { 'zh-CN': '重置时间变更', 'zh-TW': '重置時間變更', en: 'Reset shifted' },
    fraction_rebounded: { 'zh-CN': '官方突发重置', 'zh-TW': '官方突發重置', en: 'Unexpected reset' },
    manual_reset: { 'zh-CN': '手动重置', 'zh-TW': '手動重置', en: 'Manual reset' },
  };
  const entry = map[reason] || map.initial;
  return entry[lang] || entry['zh-CN'];
}

function formatPctDisplay(pct) {
  const n = Math.max(0, Number(pct) || 0);
  if (n === 0) return '0%';
  if (n >= 10 || Math.abs(n - Math.round(n)) < 0.05) return `${Math.round(n)}%`;
  return `${Number(n.toFixed(1))}%`;
}

function formatQuotaCycleReport(summary, options = {}) {
  if (!summary || !Array.isArray(summary.groups) || !summary.groups.length) return '';
  const lang = options.lang || 'zh-CN';
  const isEn = lang === 'en';
  const isTw = lang === 'zh-TW';

  const formatRow = (g) => {
    const localStr = formatPctDisplay(g.localPct ?? g.estimatedPct ?? 0);
    const totalStr = g.accountUsedPct != null ? `${g.accountUsedPct}%` : '--';
    const resetStr = g.resetTime
      ? (isEn ? `resets ${formatShortDateTime(g.resetTime)}` : `${formatResetTimeZh(g.resetTime)} 重置`)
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
  return [header, ...summary.groups.map((g) => `- ${formatRow(g)}`)].join('\n');
}

function updateAccountQuotaShareConfig(store, accountEmail, payload = {}) {
  const email = normalizeEmailKey(accountEmail);
  if (!email) return { ok: false, error: '当前未识别到已登录账号' };
  if (!store.accounts) store.accounts = {};
  if (!store.accounts[email]) {
    store.accounts[email] = { config: sanitizeAccountConfig(null), groups: {} };
  }
  const currentCfg = sanitizeAccountConfig(store.accounts[email].config);

  const nextWeights = payload.resetWeights
    ? { ...DEFAULT_QUOTA_SHARE_WEIGHTS }
    : (payload.weights && typeof payload.weights === 'object'
        ? sanitizeWeights({ ...currentCfg.weights, ...payload.weights })
        : currentCfg.weights);

  const nextGroups = { ...currentCfg.groups };
  if (payload.groups && typeof payload.groups === 'object' && !Array.isArray(payload.groups)) {
    for (const [rawKey, entry] of Object.entries(payload.groups)) {
      if (!entry || typeof entry !== 'object') continue;
      const gk = normalizeQuotaGroupKey(rawKey);
      const prevGrp = nextGroups[gk] || {
        referenceWeightedTokens: null,
        warnThresholdPct: DEFAULT_WARN_THRESHOLD_PCT,
      };
      nextGroups[gk] = {
        referenceWeightedTokens:
          'referenceWeightedTokens' in entry
            ? sanitizeReferenceTokens(entry.referenceWeightedTokens)
            : prevGrp.referenceWeightedTokens,
        warnThresholdPct:
          'warnThresholdPct' in entry
            ? sanitizeWarnThresholdPct(entry.warnThresholdPct, DEFAULT_WARN_THRESHOLD_PCT)
            : prevGrp.warnThresholdPct,
      };
    }
  }

  store.accounts[email].config = {
    weights: nextWeights,
    groups: nextGroups,
  };
  return { ok: true, config: store.accounts[email].config };
}

function manualResetAccountQuotaCycle(store, accountEmail, options = {}) {
  const email = normalizeEmailKey(accountEmail);
  if (!email) return { ok: false, error: '当前未识别到已登录账号' };
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const targetGroupKey = options.groupKey ? normalizeQuotaGroupKey(options.groupKey) : null;
  const quotaGroups = Array.isArray(options.quotaGroups) ? options.quotaGroups : [];

  if (!store.accounts) store.accounts = {};
  if (!store.accounts[email]) {
    store.accounts[email] = { config: sanitizeAccountConfig(null), groups: {} };
  }
  const accGroups = store.accounts[email].groups || (store.accounts[email].groups = {});

  // Ensure live groups exist in store first
  for (const g of quotaGroups) {
    const picked = pickPrimaryCycleBucket(g);
    if (!picked) continue;
    const displayName = String(g.displayName || picked.bucket.displayName || picked.bucket.bucketId || '').trim();
    if (!displayName) continue;
    const gk = normalizeQuotaGroupKey(displayName);
    if (!accGroups[gk]) {
      accGroups[gk] = {
        groupKey: gk,
        displayName,
        window: picked.windowKind,
        cycleId: generateCycleId(now),
        startedAt: now,
        startedAtIso: new Date(now).toISOString(),
        resetReason: 'initial',
        allowUnassignedLegacy: false,
        cycleStartRemainingFraction: picked.bucket.remainingFraction,
        lastResetTime: picked.bucket.resetTime || null,
        lastResetMs: parseIsoMs(picked.bucket.resetTime),
        lastRemainingFraction: picked.bucket.remainingFraction,
        lastSeenAt: now,
        previousCycles: [],
      };
    }
  }

  const keysToReset = targetGroupKey
    ? (accGroups[targetGroupKey] ? [targetGroupKey] : [])
    : Object.keys(accGroups);

  if (!keysToReset.length) {
    return { ok: false, error: '未找到可重置的配额周期' };
  }

  const liveByKey = new Map();
  for (const g of quotaGroups) {
    const picked = pickPrimaryCycleBucket(g);
    if (!picked) continue;
    const displayName = String(g.displayName || picked.bucket.displayName || picked.bucket.bucketId || '').trim();
    if (!displayName) continue;
    liveByKey.set(normalizeQuotaGroupKey(displayName), picked);
  }

  for (const gk of keysToReset) {
    const prev = accGroups[gk];
    const live = liveByKey.get(gk);
    const curFrac = live ? live.bucket.remainingFraction : prev.lastRemainingFraction;
    const curResetTime = live ? (live.bucket.resetTime || null) : prev.lastResetTime;
    const curResetMs = parseIsoMs(curResetTime);
    accGroups[gk] = {
      ...prev,
      cycleId: generateCycleId(now),
      startedAt: now,
      startedAtIso: new Date(now).toISOString(),
      resetReason: 'manual_reset',
      allowUnassignedLegacy: false,
      cycleStartRemainingFraction: isValidFraction(curFrac) ? curFrac : null,
      observedLocalDrop: 0,
      lastSettledWeightedTokens: 0,
      lastResetTime: curResetTime,
      lastResetMs: curResetMs,
      lastRemainingFraction: isValidFraction(curFrac) ? curFrac : null,
      lastSeenAt: now,
      previousCycles: archivePreviousCycle(prev, now, 'manual_reset'),
    };
  }

  return { ok: true, resetKeys: keysToReset };
}

module.exports = {
  QUOTA_CYCLE_FILE_NAME,
  QUOTA_CYCLE_SCHEMA_VERSION,
  RESET_TIME_SHIFT_TOLERANCE_MS,
  REBOUND_FRACTION_THRESHOLD,
  FULL_REBOUND_MIN_PREV_FRACTION,
  FULL_REBOUND_TARGET_FRACTION,
  CALIBRATION_MIN_ACCOUNT_DROP,
  DEFAULT_QUOTA_SHARE_WEIGHTS,
  DEFAULT_WARN_THRESHOLD_PCT,
  getQuotaCycleStorePath,
  normalizeEmailKey,
  normalizeQuotaGroupKey,
  classifyBucketWindowKind,
  pickPrimaryCycleBucket,
  sanitizeWeights,
  sanitizeAccountConfig,
  computeWeightedTokens,
  loadQuotaCycleStore,
  saveQuotaCycleStore,
  reconcileAccountQuotaCycles,
  buildQuotaCycleSummary,
  formatQuotaCycleReport,
  updateAccountQuotaShareConfig,
  manualResetAccountQuotaCycle,
};
