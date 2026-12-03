'use strict';

const { loadModulesConfig, saveModulesConfig } = require('./modules-config');

const BLOCKER_APP_SUSPENSION = 'prevent-app-suspension';
const BLOCKER_DISPLAY_SLEEP = 'prevent-display-sleep';
const PATCHED_FLAG = '__hakimiSleepBlockerPatched';

let activeBinding = null;

function normalizeSleepBlockerConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    keepDisplayAwake: src.keepDisplayAwake === true,
  };
}

function resolveBlockerType(config) {
  return config && config.keepDisplayAwake === true
    ? BLOCKER_DISPLAY_SLEEP
    : BLOCKER_APP_SUSPENSION;
}

function readStoredConfigSafe() {
  try {
    return normalizeSleepBlockerConfig(loadModulesConfig().sleepBlocker);
  } catch {
    return { keepDisplayAwake: false };
  }
}

function getTrackedInstance(binding = activeBinding) {
  if (!binding) return null;
  if (binding.lastInstance) return binding.lastInstance;
  if (binding.SleepBlockerClass && binding.SleepBlockerClass.instance) {
    return binding.SleepBlockerClass.instance;
  }
  return null;
}

function isBlockerActive(instance, powerSaveBlocker) {
  if (!instance) return false;
  if (instance._hakimiWantAwake === true) return true;
  if (instance.currentBlockerId === null || instance.currentBlockerId === undefined) return false;
  if (powerSaveBlocker && typeof powerSaveBlocker.isStarted === 'function') {
    try {
      return Boolean(powerSaveBlocker.isStarted(instance.currentBlockerId));
    } catch {
      return true;
    }
  }
  return true;
}

function applyBlockerState(instance, powerSaveBlocker, keep, config) {
  if (!instance || !powerSaveBlocker || typeof powerSaveBlocker.start !== 'function' || typeof powerSaveBlocker.stop !== 'function') {
    return;
  }
  const wantAwake = Boolean(keep);
  instance._hakimiWantAwake = wantAwake;

  if (wantAwake) {
    const desiredType = resolveBlockerType(config || readStoredConfigSafe());
    const hasCurrent = instance.currentBlockerId !== null && instance.currentBlockerId !== undefined;
    const stillStarted =
      hasCurrent &&
      (typeof powerSaveBlocker.isStarted !== 'function' || powerSaveBlocker.isStarted(instance.currentBlockerId));

    if (stillStarted && instance._hakimiBlockerType === desiredType) {
      return;
    }

    const prevId = hasCurrent ? instance.currentBlockerId : null;
    const nextId = powerSaveBlocker.start(desiredType);
    instance.currentBlockerId = nextId;
    instance._hakimiBlockerType = desiredType;
    if (prevId !== null && prevId !== nextId) {
      try {
        powerSaveBlocker.stop(prevId);
      } catch {}
    }
    try {
      console.log(`[HakimiPowerSave] Power save blocker started (${desiredType}):`, nextId);
    } catch {}
  } else {
    if (instance.currentBlockerId !== null && instance.currentBlockerId !== undefined) {
      const prevId = instance.currentBlockerId;
      powerSaveBlocker.stop(prevId);
      try {
        console.log('[HakimiPowerSave] Power save blocker stopped:', prevId);
      } catch {}
      instance.currentBlockerId = null;
    }
    instance._hakimiBlockerType = null;
  }
}

function patchSleepBlocker(SleepBlockerClass, powerSaveBlocker) {
  if (!SleepBlockerClass || !SleepBlockerClass.prototype || !powerSaveBlocker) {
    return false;
  }
  const proto = SleepBlockerClass.prototype;
  if (proto[PATCHED_FLAG]) {
    activeBinding = {
      SleepBlockerClass,
      powerSaveBlocker,
      lastInstance: (activeBinding && activeBinding.SleepBlockerClass === SleepBlockerClass)
        ? activeBinding.lastInstance
        : (SleepBlockerClass.instance || null),
    };
    return true;
  }

  const binding = {
    SleepBlockerClass,
    powerSaveBlocker,
    lastInstance: SleepBlockerClass.instance || null,
  };
  activeBinding = binding;

  proto.shouldKeepComputerAwake = function hakimiShouldKeepComputerAwake(keep) {
    binding.lastInstance = this;
    applyBlockerState(this, powerSaveBlocker, keep, readStoredConfigSafe());
  };
  Object.defineProperty(proto, PATCHED_FLAG, {
    value: true,
    enumerable: false,
    configurable: true,
  });

  // If a singleton already started before patching (e.g. non-standard boot order), reconcile immediately.
  if (SleepBlockerClass.instance && SleepBlockerClass.instance.currentBlockerId !== null && SleepBlockerClass.instance.currentBlockerId !== undefined) {
    binding.lastInstance = SleepBlockerClass.instance;
    applyBlockerState(SleepBlockerClass.instance, powerSaveBlocker, true, readStoredConfigSafe());
  }

  return true;
}

function syncActiveSleepBlocker(config = readStoredConfigSafe()) {
  if (!activeBinding) return false;
  const instance = getTrackedInstance(activeBinding);
  if (!instance) return false;
  if (!isBlockerActive(instance, activeBinding.powerSaveBlocker)) return false;
  applyBlockerState(instance, activeBinding.powerSaveBlocker, true, config);
  return true;
}

function getSleepBlockerSettings() {
  const stored = readStoredConfigSafe();
  const mode = resolveBlockerType(stored);
  const patched = Boolean(activeBinding);
  const instance = getTrackedInstance(activeBinding);
  const nativeKeepAwakeActive = patched && isBlockerActive(instance, activeBinding?.powerSaveBlocker);
  const activeBlockerType = nativeKeepAwakeActive
    ? (instance._hakimiBlockerType || mode)
    : null;
  return {
    keepDisplayAwake: stored.keepDisplayAwake,
    mode,
    nativeKeepAwakeActive,
    activeBlockerType,
    patched,
  };
}

function saveSleepBlockerSettings(input) {
  const next = normalizeSleepBlockerConfig(input);
  const cfg = loadModulesConfig();
  cfg.sleepBlocker = next;
  saveModulesConfig(cfg);
  syncActiveSleepBlocker(next);
  return getSleepBlockerSettings();
}

function resetSleepBlockerBindingForTest() {
  activeBinding = null;
}

module.exports = {
  BLOCKER_APP_SUSPENSION,
  BLOCKER_DISPLAY_SLEEP,
  normalizeSleepBlockerConfig,
  resolveBlockerType,
  patchSleepBlocker,
  syncActiveSleepBlocker,
  getSleepBlockerSettings,
  saveSleepBlockerSettings,
  resetSleepBlockerBindingForTest,
};
