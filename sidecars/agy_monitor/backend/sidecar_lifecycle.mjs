/**
 * Sidecar process lifecycle guards:
 * 1. Owner Language Server loopback TCP watchdog — ensures orphaned Windows sidecars
 *    cleanly self-terminate shortly after Antigravity closes, preventing zombie processes
 *    from competing over shared HUD files or CDP ports.
 * 2. Single-leader lease (`sidecar_leader.json`) — ensures that when multiple sidecar
 *    instances coexist (e.g. multiple panes or overlapping restarts), only ONE leader
 *    writes `hud_telemetry.json`, manages `cdp_theme_bridge`, and owns `agy_backdrop.exe`.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseLsAddress } from './quota.mjs';

const execFileAsync = promisify(execFile);

const SIDECAR_MAIN_CMD_RE = /sidecar_sdk[\\/]register_loader\.js["']?\s+main\.mjs\b/i;

/**
 * Pure classifier: given a snapshot of OS processes, return orphaned AGY Monitor
 * sidecar PIDs (and their orphaned `cmd.exe` wrappers) whose owning `language_server`
 * ancestor is already dead. Never touches `selfPid` or live Antigravity windows.
 */
export function selectOrphanedSidecarTargets(processList = [], { selfPid = process.pid } = {}) {
  const byPid = new Map();
  for (const p of Array.isArray(processList) ? processList : []) {
    const pid = Number(p?.ProcessId ?? p?.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    byPid.set(pid, {
      pid,
      ppid: Number(p?.ParentProcessId ?? p?.ppid) || 0,
      name: String(p?.Name ?? p?.name ?? '').toLowerCase(),
      cmd: String(p?.CommandLine ?? p?.cmd ?? ''),
    });
  }

  const sidecarPids = [];
  const wrapperPids = [];
  const backdropPids = [];

  for (const proc of byPid.values()) {
    if (proc.pid === selfPid) continue;
    if (!SIDECAR_MAIN_CMD_RE.test(proc.cmd)) continue;
    if (proc.name === 'cmd.exe') continue;

    const parent = byPid.get(proc.ppid) || null;
    // Orphan check:
    // 1. Direct parent is already gone, OR
    // 2. Direct parent is a `cmd.exe` shim (`agy-node.cmd`) whose own parent (`language_server.exe`) is gone.
    const isOrphaned =
      !parent ||
      (parent.name === 'cmd.exe' && !byPid.has(parent.ppid));
    if (!isOrphaned) continue;

    sidecarPids.push(proc.pid);
    if (parent && parent.name === 'cmd.exe' && parent.pid !== selfPid) {
      wrapperPids.push(parent.pid);
    }
    for (const child of byPid.values()) {
      if (child.ppid === proc.pid && child.name === 'agy_backdrop.exe') {
        backdropPids.push(child.pid);
      }
    }
  }

  return {
    sidecarPids: [...new Set(sidecarPids)],
    wrapperPids: [...new Set(wrapperPids)],
    backdropPids: [...new Set(backdropPids)],
  };
}

/**
 * One-shot Windows startup cleanup for legacy pre-watchdog orphaned `main.mjs` sidecars.
 */
export async function reapOrphanedLegacySidecars({
  selfPid = process.pid,
  platform = process.platform,
  killFn = (pid) => {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // ignore
    }
  },
} = {}) {
  if (platform !== 'win32') {
    return { reaped: 0, sidecarPids: [], wrapperPids: [], backdropPids: [] };
  }
  try {
    const psScript =
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress';
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { timeout: 6000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
    );
    const parsed = JSON.parse(String(stdout || '[]').trim() || '[]');
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const targets = selectOrphanedSidecarTargets(list, { selfPid });
    for (const pid of [...targets.backdropPids, ...targets.sidecarPids, ...targets.wrapperPids]) {
      killFn(pid);
    }
    return {
      reaped: targets.sidecarPids.length,
      ...targets,
    };
  } catch {
    return { reaped: 0, sidecarPids: [], wrapperPids: [], backdropPids: [] };
  }
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function probeLoopbackTcp({ hostname, port, timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      resolve(ok);
    };
    const sock = net.createConnection({ host: hostname, port });
    sock.setTimeout(Math.max(200, timeoutMs));
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

/**
 * Watches the owning Antigravity Language Server loopback port.
 * Fires `onOrphaned` after `maxConsecutiveFailures` consecutive TCP connect failures.
 */
export function createOwnerLsWatchdog({
  lsAddress = '',
  checkIntervalMs = 5_000,
  probeTimeoutMs = 1_500,
  maxConsecutiveFailures = 3,
  requireInitialReachable = false,
  probeFn = probeLoopbackTcp,
  onOrphaned = null,
} = {}) {
  const parsed = parseLsAddress(lsAddress);
  const limit = Math.max(1, Math.round(Number(maxConsecutiveFailures) || 3));
  let timer = null;
  let stopped = false;
  let checking = false;
  let seenAlive = false;
  let consecutiveFailures = 0;
  let orphanedTriggered = false;

  const checkOnce = async () => {
    if (stopped || orphanedTriggered || checking || !parsed) return false;
    checking = true;
    try {
      const alive = await probeFn({
        hostname: parsed.hostname,
        port: parsed.port,
        timeoutMs: probeTimeoutMs,
      }).catch(() => false);
      if (stopped || orphanedTriggered) return false;
      if (alive) {
        seenAlive = true;
        consecutiveFailures = 0;
        return true;
      }
      if (requireInitialReachable && !seenAlive) {
        return false;
      }
      consecutiveFailures += 1;
      if (consecutiveFailures >= limit) {
        orphanedTriggered = true;
        stop();
        if (typeof onOrphaned === 'function') {
          void Promise.resolve(onOrphaned({ consecutiveFailures, lsAddress })).catch(() => {});
        }
      }
      return false;
    } finally {
      checking = false;
    }
  };

  const start = () => {
    if (!parsed || stopped || timer) return false;
    if (requireInitialReachable) {
      void checkOnce();
    }
    timer = setInterval(() => {
      void checkOnce();
    }, Math.max(200, Number(checkIntervalMs) || 5_000));
    timer.unref?.();
    return true;
  };

  const stop = () => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  return {
    start,
    stop,
    checkOnce,
    isActive: () => Boolean(parsed && !stopped),
    getFailureCount: () => consecutiveFailures,
  };
}

function readJsonFileSyncSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonFileAtomicSync(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    try {
      fs.renameSync(tmp, filePath);
    } catch {
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Cooperative file-backed leader lease so at most one sidecar process writes global HUD
 * telemetry, manages CDP sessions, and owns the desktop backdrop companion.
 */
export function createSidecarLeaderLease({
  leaseFile = '',
  pid = process.pid,
  lsAddress = '',
  startedAtMs = Date.now(),
  leaseTtlMs = 15_000,
  heartbeatMs = 4_000,
  settleVerifyMs = 80,
  isPidAliveFn = isPidAlive,
  now = () => Date.now(),
  onLeadershipChange = null,
  onUninstallDetected = null,
} = {}) {
  const normalizedLs = String(lsAddress || '').trim().toLowerCase();
  const myPid = Number(pid) || process.pid;
  const myStartedAtMs = Number(startedAtMs) || now();
  const uninstallSentinel = leaseFile ? path.join(path.dirname(leaseFile), 'uninstalling.lock') : '';
  let leading = !leaseFile;
  let stopped = false;
  let uninstallNotified = false;
  let timer = null;
  let settleTimer = null;
  let leaseWatcher = null;
  let watchDebounceTimer = null;

  const setLeading = (next) => {
    const boolNext = Boolean(next);
    if (boolNext === leading) return;
    leading = boolNext;
    if (typeof onLeadershipChange === 'function') {
      try {
        onLeadershipChange(leading);
      } catch {
        // ignore callback error
      }
    }
  };

  const evaluateAndClaim = ({ allowClaim = true } = {}) => {
    if (!leaseFile) return true;
    if (stopped) return false;
    if (uninstallSentinel && fs.existsSync(uninstallSentinel)) {
      setLeading(false);
      if (!uninstallNotified && typeof onUninstallDetected === 'function') {
        uninstallNotified = true;
        try {
          onUninstallDetected();
        } catch {
          // ignore callback error
        }
      }
      return false;
    }
    const currentNow = now();
    const existing = readJsonFileSyncSafe(leaseFile);

    let canTake = false;
    if (!existing) {
      canTake = true;
    } else {
      const existingPid = Number(existing.pid) || 0;
      const existingUpdated = Number(existing.updatedAtMs) || 0;
      const existingStarted = Number(existing.startedAtMs) || 0;
      const existingLs = String(existing.lsAddress || '').trim().toLowerCase();
      const stale = existingUpdated <= 0 || currentNow - existingUpdated > leaseTtlMs;
      const alive = existingPid > 0 && isPidAliveFn(existingPid);

      if (existingPid === myPid) {
        canTake = true;
      } else if (!alive || stale) {
        canTake = true;
      } else if (
        normalizedLs &&
        existingLs &&
        existingLs !== normalizedLs &&
        myStartedAtMs > existingStarted
      ) {
        // A newer Antigravity session's sidecar supersedes any previous session's leader immediately
        canTake = true;
      } else if (
        normalizedLs &&
        !existingLs &&
        myStartedAtMs > existingStarted
      ) {
        canTake = true;
      }
    }

    if (canTake) {
      if (allowClaim) {
        writeJsonFileAtomicSync(leaseFile, {
          pid: myPid,
          lsAddress: normalizedLs,
          startedAtMs: myStartedAtMs,
          updatedAtMs: currentNow,
        });
      }
      setLeading(true);
      return true;
    }

    setLeading(false);
    return false;
  };

  const start = () => {
    if (stopped) return leading;
    if (!leaseFile) {
      leading = true;
      return true;
    }
    const claimed = evaluateAndClaim({ allowClaim: true });
    if (claimed && settleVerifyMs > 0) {
      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (!stopped) {
          evaluateAndClaim({ allowClaim: true });
        }
      }, settleVerifyMs);
      settleTimer.unref?.();
    }
    if (!leaseWatcher) {
      const watchDir = path.dirname(leaseFile);
      const leaseBase = path.basename(leaseFile).toLowerCase();
      try {
        if (fs.existsSync(watchDir)) {
          leaseWatcher = fs.watch(watchDir, { persistent: false }, (_evt, filename) => {
            if (stopped) return;
            const lower = filename ? String(filename).toLowerCase() : '';
            if (!lower || lower === leaseBase || lower === 'uninstalling.lock') {
              if (watchDebounceTimer) clearTimeout(watchDebounceTimer);
              watchDebounceTimer = setTimeout(() => {
                watchDebounceTimer = null;
                if (!stopped) evaluateAndClaim({ allowClaim: true });
              }, 30);
              watchDebounceTimer.unref?.();
            }
          });
          leaseWatcher.on?.('error', () => {});
          leaseWatcher.unref?.();
        }
      } catch {
        leaseWatcher = null;
      }
    }
    if (!timer) {
      timer = setInterval(() => {
        if (!stopped) {
          evaluateAndClaim({ allowClaim: true });
        }
      }, Math.max(200, Number(heartbeatMs) || 4_000));
      timer.unref?.();
    }
    return claimed;
  };

  const stop = () => {
    stopped = true;
    if (watchDebounceTimer) {
      clearTimeout(watchDebounceTimer);
      watchDebounceTimer = null;
    }
    if (leaseWatcher) {
      try {
        leaseWatcher.close();
      } catch {
        // ignore
      }
      leaseWatcher = null;
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (leaseFile) {
      const existing = readJsonFileSyncSafe(leaseFile);
      if (existing && Number(existing.pid) === myPid) {
        try {
          fs.rmSync(leaseFile, { force: true });
        } catch {
          // ignore
        }
      }
    }
    leading = false;
  };

  return {
    start,
    stop,
    tick: () => evaluateAndClaim({ allowClaim: true }),
    isLeader: () => leading,
  };
}
