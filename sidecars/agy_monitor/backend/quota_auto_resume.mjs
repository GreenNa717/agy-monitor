/**
 * Single-account Quota Reset Auto-Resume watcher for AGY Console ("增强 -> 额度重置续跑").
 *
 * Inspired by unsnooze, built natively on AGY Console's read-only local telemetry & official
 * quota reader:
 * - Default OFF: zero SQLite opens, zero quota RPCs, zero disk writes until boost.quotaAutoResume=true.
 * - Zero-ban-risk: never switches accounts, never touches credentials, never calls remote cloudcode APIs.
 * - Watches local `conversations/*.db` for halted `step_type = 17` QUOTA_EXHAUSTED errors.
 * - Sleeps quietly until the matching 5h / weekly reset window passes (+15s safety buffer).
 * - Before waking a conversation, re-checks `conversations/<id>.db`: if the user already resumed
 *   or typed anything manually, automatically disarms without double-sending.
 * - Strict At-Most-Once delivery persisted to `pluginDataDir/quota_auto_resume.json`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { detectRecentQuotaExhaustedError } from './accounts.mjs';
import { atomicWriteJson } from './paths.mjs';

export const DEFAULT_QUOTA_RESUME_PROMPT =
  '额度窗口已重置，请直接接着之前中断的步骤继续完成当前任务。';

const RESET_BUFFER_MS = 15_000;
const FALLBACK_POLL_INTERVAL_MS = 5 * 60_000;
const QUOTA_RECHECK_COOLDOWN_MS = 2 * 60_000;
const MANUAL_RESUME_CHECK_INTERVAL_MS = 60_000;
const MAX_PENDING_JOBS = 12;
const MAX_HANDLED_KEYS = 80;
const MAX_JOB_TTL_MS = 8 * 24 * 3600_000;
const QUOTA_ERROR_SCAN_FRESHNESS_MS = 30 * 60_000;

function readJsonFileSafe(filePath, fallback = null) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * Best-effort extraction of reset timestamp from an Antigravity QUOTA_EXHAUSTED message
 * (e.g. "will refresh in 2h 15m", "resets in 45m", or an ISO-8601 UTC timestamp).
 */
export function extractResetAtMsFromErrorText(rawText, nowMs = Date.now()) {
  const text = String(rawText || '').trim();
  if (!text) return 0;

  // 1. Explicit ISO-8601 timestamp (e.g. 2026-11-30T03:00:00Z)
  const isoMatch = text.match(/\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/);
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsed) && parsed > nowMs - 60_000 && parsed < nowMs + MAX_JOB_TTL_MS) {
      return parsed;
    }
  }

  // 2. Relative duration (e.g. "in 3h 20m", "in 45m", "in 1d 2h", "in 30s")
  const relMatch = text.match(
    /\b(?:in|after)\s+(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?\s*(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?/i,
  );
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3] || relMatch[4])) {
    const days = Number(relMatch[1] || 0);
    const hours = Number(relMatch[2] || 0);
    const mins = Number(relMatch[3] || 0);
    const secs = Number(relMatch[4] || 0);
    const deltaMs = (((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
    if (deltaMs >= 10_000 && deltaMs <= MAX_JOB_TTL_MS) {
      return nowMs + deltaMs;
    }
  }

  return 0;
}

function findMatchingQuotaGroup(quotaSummary, quotaGroup) {
  const groups = Array.isArray(quotaSummary?.groups) ? quotaSummary.groups : [];
  if (groups.length === 0) return null;
  if (quotaGroup) {
    const exact = groups.find((g) => g && g.key === quotaGroup);
    if (exact) return exact;
  }
  // Fallback: prefer any group that currently has an exhausted bucket
  const exhausted = groups.find((g) => {
    const fh = g?.fiveHour;
    const wk = g?.weekly;
    return (
      (fh && !fh.disabled && fh.remainingFraction !== null && fh.remainingFraction <= 0.01) ||
      (wk && !wk.disabled && wk.remainingFraction !== null && wk.remainingFraction <= 0.01)
    );
  });
  return exhausted || groups[0] || null;
}

/**
 * Pick the reset timestamp (ms) that is currently blocking execution for `quotaGroup`.
 * If weekly is depleted (<= 1%), returns weekly.resetTimeMs (since 5h reset alone won't unblock).
 * Otherwise returns fiveHour.resetTimeMs when depleted, or earliest future resetTimeMs.
 */
export function pickBlockingQuotaResetMs(quotaSummary, quotaGroup, nowMs = Date.now()) {
  const group = findMatchingQuotaGroup(quotaSummary, quotaGroup);
  if (!group) return { resetTimeMs: 0, windowKind: '', groupKey: quotaGroup || '' };

  const wk = group.weekly && !group.weekly.disabled ? group.weekly : null;
  const fh = group.fiveHour && !group.fiveHour.disabled ? group.fiveHour : null;

  const wkDepleted = wk && wk.remainingFraction !== null && wk.remainingFraction <= 0.01;
  const fhDepleted = fh && fh.remainingFraction !== null && fh.remainingFraction <= 0.01;

  if (wkDepleted && Number.isFinite(Number(wk.resetTimeMs)) && Number(wk.resetTimeMs) > 0) {
    return { resetTimeMs: Number(wk.resetTimeMs), windowKind: 'weekly', groupKey: group.key || quotaGroup || '' };
  }
  if (fhDepleted && Number.isFinite(Number(fh.resetTimeMs)) && Number(fh.resetTimeMs) > 0) {
    return { resetTimeMs: Number(fh.resetTimeMs), windowKind: '5h', groupKey: group.key || quotaGroup || '' };
  }

  // Fallback: pick earliest future resetTimeMs among non-full buckets
  const candidates = [fh, wk]
    .filter((b) => b && !b.isFull && Number.isFinite(Number(b.resetTimeMs)) && Number(b.resetTimeMs) > nowMs)
    .sort((a, b) => Number(a.resetTimeMs) - Number(b.resetTimeMs));
  if (candidates.length > 0) {
    return {
      resetTimeMs: Number(candidates[0].resetTimeMs),
      windowKind: candidates[0].window || '',
      groupKey: group.key || quotaGroup || '',
    };
  }

  return { resetTimeMs: 0, windowKind: '', groupKey: group.key || quotaGroup || '' };
}

/**
 * Determine whether the blocking quota group has genuinely recovered after reset.
 */
export function isQuotaGroupRecovered(quotaSummary, quotaGroup, { targetResetAtMs = 0, nowMs = Date.now() } = {}) {
  const group = findMatchingQuotaGroup(quotaSummary, quotaGroup);
  if (!group) return { recovered: false, nextResetTimeMs: 0, reason: 'no_group' };

  const wk = group.weekly && !group.weekly.disabled ? group.weekly : null;
  const fh = group.fiveHour && !group.fiveHour.disabled ? group.fiveHour : null;

  const wkDepleted = wk && wk.remainingFraction !== null && wk.remainingFraction <= 0.01;
  const fhDepleted = fh && fh.remainingFraction !== null && fh.remainingFraction <= 0.01;

  if (wkDepleted) {
    const nextReset = Number(wk.resetTimeMs || 0);
    return {
      recovered: false,
      nextResetTimeMs: nextReset > nowMs ? nextReset : 0,
      reason: 'weekly_still_depleted',
    };
  }
  if (fhDepleted) {
    const nextReset = Number(fh.resetTimeMs || 0);
    return {
      recovered: false,
      nextResetTimeMs: nextReset > nowMs ? nextReset : 0,
      reason: '5h_still_depleted',
    };
  }

  const hasKnownPositiveQuota =
    (fh && fh.remainingFraction !== null && fh.remainingFraction > 0.02) ||
    (wk && wk.remainingFraction !== null && wk.remainingFraction > 0.02);

  const windowRolledForward =
    targetResetAtMs > 0 &&
    ((fh && Number(fh.resetTimeMs || 0) > targetResetAtMs + 60_000) ||
      (wk && Number(wk.resetTimeMs || 0) > targetResetAtMs + 60_000) ||
      Boolean(fh?.isFull));

  if (hasKnownPositiveQuota || windowRolledForward) {
    return { recovered: true, nextResetTimeMs: 0, reason: 'quota_available' };
  }

  return { recovered: false, nextResetTimeMs: 0, reason: 'uncertain' };
}

/**
 * Strictly read-only SQLite verification that `convId` is STILL halted on `stepIndex` (`step_type = 17`).
 * Returns `false` if the user already resumed manually, sent another message, or the DB no longer exists.
 */
export function isConversationStillHaltedAtError(conversationsDir, convId, stepIndex) {
  if (!conversationsDir || !convId) return false;
  const dbPath = path.join(conversationsDir, `${convId}.db`);
  if (!fs.existsSync(dbPath)) return false;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 500 });
    const row = db
      .prepare(
        `SELECT idx, step_type
         FROM steps
         WHERE step_type IN (14, 15, 17)
         ORDER BY idx DESC
         LIMIT 1`,
      )
      .get();
    if (!row) return false;
    return Number(row.step_type) === 17 && Number(row.idx) === Number(stepIndex);
  } catch {
    // Transient lock: fail closed (don't falsely cancel, caller may retry next tick)
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

function normalizePersistedState(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const pending = Array.isArray(obj.pending)
    ? obj.pending
        .filter((j) => j && typeof j === 'object' && j.convId && j.errorKey)
        .slice(0, MAX_PENDING_JOBS)
    : [];
  const handledErrorKeys = Array.isArray(obj.handledErrorKeys)
    ? obj.handledErrorKeys.filter((k) => typeof k === 'string' && k).slice(-MAX_HANDLED_KEYS)
    : [];
  const lastResumed = obj.lastResumed && typeof obj.lastResumed === 'object' ? obj.lastResumed : null;
  const stats = {
    resumedTotal: Math.max(0, Number(obj.stats?.resumedTotal) || 0),
    supersededTotal: Math.max(0, Number(obj.stats?.supersededTotal) || 0),
  };
  return { version: 1, pending, handledErrorKeys, lastResumed, stats };
}

export function createQuotaAutoResumeWatcher({
  paths,
  storage,
  quotaClient = null,
  sidecarBridge = null,
  getAntiBanPolicy = null,
  now = () => Date.now(),
  intervalMs = 15_000,
  resumePrompt = DEFAULT_QUOTA_RESUME_PROMPT,
  detectQuotaError = detectRecentQuotaExhaustedError,
  checkStillHalted = isConversationStillHaltedAtError,
} = {}) {
  const stateFile =
    paths?.quotaAutoResumeFile ||
    (paths?.pluginDataDir ? path.join(paths.pluginDataDir, 'quota_auto_resume.json') : '');

  let state = normalizePersistedState(readJsonFileSafe(stateFile, null));
  const fileStampCache = new Map();
  let timer = null;
  let busy = false;
  let enabledAtMs = 0;

  async function persistState() {
    if (!stateFile) return;
    await atomicWriteJson(stateFile, state).catch(() => {});
  }

  function markHandled(errorKey) {
    if (!errorKey) return;
    if (!state.handledErrorKeys.includes(errorKey)) {
      state.handledErrorKeys.push(errorKey);
      if (state.handledErrorKeys.length > MAX_HANDLED_KEYS) {
        state.handledErrorKeys = state.handledErrorKeys.slice(-MAX_HANDLED_KEYS);
      }
    }
  }

  async function resolveQuotaSummary(prefs, { force = false } = {}) {
    if (!quotaClient || typeof quotaClient.getQuotaSummary !== 'function') return null;
    if (prefs?.quotaQueryEnabled === false) return null;
    const abPolicy = typeof getAntiBanPolicy === 'function' ? getAntiBanPolicy(prefs) : null;
    const passiveOnly = Boolean(abPolicy?.blockActiveQuotaRpc);
    try {
      const res = await quotaClient.getQuotaSummary({ force, passiveOnly });
      return res && res.ok ? res : null;
    } catch {
      return null;
    }
  }

  async function tick() {
    if (busy) return { skipped: true, reason: 'busy' };
    busy = true;
    try {
      const prefs = await storage?.getPrefs?.().catch(() => null);
      if (prefs?.boost?.quotaAutoResume !== true) {
        return { skipped: true, reason: 'disabled' };
      }

      const nowMs = now();
      if (!enabledAtMs) enabledAtMs = nowMs;
      let dirty = false;

      // 1. Scan for fresh QUOTA_EXHAUSTED step errors (only when conversationsDir exists; 0 SQLite opens when unchanged)
      if (paths?.conversationsDir) {
        const handledSet = new Set([
          ...state.handledErrorKeys,
          ...state.pending.map((j) => j.errorKey),
        ]);
        const quotaErr = await detectQuotaError(paths.conversationsDir, {
          nowMs,
          freshnessMs: QUOTA_ERROR_SCAN_FRESHNESS_MS,
          minCreatedAtMs: Math.max(0, enabledAtMs - QUOTA_ERROR_SCAN_FRESHNESS_MS),
          handledErrorKeys: handledSet,
          fileStampCache,
          summariesDbPath: paths.summariesDbPath || '',
        }).catch(() => null);

        if (quotaErr && quotaErr.convId && !handledSet.has(quotaErr.errorKey)) {
          const resumeConvId = quotaErr.resumeConvId || quotaErr.convId;
          const quotaSummary = await resolveQuotaSummary(prefs, { force: false });
          const picked = pickBlockingQuotaResetMs(quotaSummary, quotaErr.quotaGroup, nowMs);
          const textResetMs = extractResetAtMsFromErrorText(quotaErr.message, nowMs);
          const targetResetAtMs = picked.resetTimeMs || textResetMs || 0;

          // Replace any older pending job for the same conversation
          state.pending = state.pending.filter((j) => j.resumeConvId !== resumeConvId);
          state.pending.push({
            convId: quotaErr.convId,
            resumeConvId,
            resumeTitle: quotaErr.resumeTitle || '',
            stepIndex: Number(quotaErr.stepIndex || 0),
            errorKey: quotaErr.errorKey,
            quotaGroup: picked.groupKey || quotaErr.quotaGroup || '',
            windowKind: picked.windowKind || '',
            detectedAtMs: nowMs,
            targetResetAtMs,
            lastQuotaCheckAtMs: 0,
            lastHaltedCheckAtMs: nowMs,
            message: quotaErr.message || '',
          });
          if (state.pending.length > MAX_PENDING_JOBS) {
            state.pending = state.pending.slice(-MAX_PENDING_JOBS);
          }
          dirty = true;
        }
      }

      // 2. Process armed pending wake-ups
      if (state.pending.length > 0) {
        const remaining = [];
        for (const job of state.pending) {
          // Expire ancient jobs (>8 days)
          if (nowMs - Number(job.detectedAtMs || 0) > MAX_JOB_TTL_MS) {
            markHandled(job.errorKey);
            dirty = true;
            continue;
          }

          const readyAtMs =
            job.targetResetAtMs > 0
              ? Number(job.targetResetAtMs) + RESET_BUFFER_MS
              : Number(job.lastQuotaCheckAtMs || job.detectedAtMs || 0) + FALLBACK_POLL_INTERVAL_MS;

          // While sleeping before reset window, occasionally check if user already resumed manually
          if (nowMs < readyAtMs) {
            if (
              paths?.conversationsDir &&
              nowMs - Number(job.lastHaltedCheckAtMs || 0) >= MANUAL_RESUME_CHECK_INTERVAL_MS
            ) {
              job.lastHaltedCheckAtMs = nowMs;
              const stillHalted = checkStillHalted(paths.conversationsDir, job.convId, job.stepIndex);
              if (stillHalted === false) {
                markHandled(job.errorKey);
                state.stats.supersededTotal += 1;
                dirty = true;
                continue;
              }
            }
            remaining.push(job);
            continue;
          }

          // Reset window reached (or fallback poll due): rate-limit quota probes
          if (nowMs - Number(job.lastQuotaCheckAtMs || 0) < QUOTA_RECHECK_COOLDOWN_MS && job.lastQuotaCheckAtMs > 0) {
            remaining.push(job);
            continue;
          }

          // Verify conversation is STILL halted at the exact error step BEFORE querying/resuming
          if (paths?.conversationsDir) {
            const stillHalted = checkStillHalted(paths.conversationsDir, job.convId, job.stepIndex);
            job.lastHaltedCheckAtMs = nowMs;
            if (stillHalted === false) {
              markHandled(job.errorKey);
              state.stats.supersededTotal += 1;
              dirty = true;
              continue;
            }
            if (stillHalted === null) {
              // Transient DB lock; retry next tick
              remaining.push(job);
              continue;
            }
          }

          job.lastQuotaCheckAtMs = nowMs;
          dirty = true;

          const quotaSummary = await resolveQuotaSummary(prefs, { force: true });
          let canResumeNow = false;

          if (quotaSummary) {
            const check = isQuotaGroupRecovered(quotaSummary, job.quotaGroup, {
              targetResetAtMs: job.targetResetAtMs,
              nowMs,
            });
            if (check.recovered) {
              canResumeNow = true;
            } else if (check.nextResetTimeMs > nowMs) {
              job.targetResetAtMs = check.nextResetTimeMs;
            } else if (job.targetResetAtMs === 0) {
              const picked = pickBlockingQuotaResetMs(quotaSummary, job.quotaGroup, nowMs);
              if (picked.resetTimeMs > nowMs) {
                job.targetResetAtMs = picked.resetTimeMs;
                job.windowKind = picked.windowKind || job.windowKind;
              }
            }
          } else if (job.targetResetAtMs > 0 && nowMs >= Number(job.targetResetAtMs) + RESET_BUFFER_MS) {
            // Passive/offline fallback: explicit reset timestamp already passed + 15s buffer
            canResumeNow = true;
          }

          if (!canResumeNow) {
            remaining.push(job);
            continue;
          }

          // STRICT At-Most-Once: disarm, remove from pending & persist BEFORE sending the wake-up message
          markHandled(job.errorKey);
          state.pending = state.pending.filter((j) => j.errorKey !== job.errorKey);
          await persistState();
          dirty = false;

          if (sidecarBridge && typeof sidecarBridge.sendMessage === 'function') {
            try {
              await Promise.resolve(sidecarBridge.sendMessage(job.resumeConvId, resumePrompt));
              state.stats.resumedTotal += 1;
              state.lastResumed = {
                ok: true,
                convId: job.resumeConvId,
                title: job.resumeTitle || '',
                quotaGroup: job.quotaGroup || '',
                resumedAtMs: nowMs,
              };
            } catch (err) {
              state.lastResumed = {
                ok: false,
                convId: job.resumeConvId,
                title: job.resumeTitle || '',
                quotaGroup: job.quotaGroup || '',
                resumedAtMs: nowMs,
                error: String(err?.message || '自动续跑发送失败').slice(0, 160),
              };
            }
            dirty = true;
          }
        }
        state.pending = remaining;
      }

      if (dirty) {
        await persistState();
      }
      return {
        skipped: false,
        pendingCount: state.pending.length,
        resumedTotal: state.stats.resumedTotal,
      };
    } finally {
      busy = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      void tick();
    }, Math.max(2000, Number(intervalMs) || 15_000));
    timer.unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function onConfigChanged(boost) {
    if (boost?.quotaAutoResume === true) {
      enabledAtMs = now();
      void tick();
    } else if (boost && boost.quotaAutoResume === false && state.pending.length > 0) {
      // User explicitly disabled auto-resume: disarm queued wake-ups cleanly
      state.pending = [];
      void persistState();
    }
  }

  function getStatus() {
    const nowMs = now();
    const sortedPending = [...state.pending].sort((a, b) => {
      const ta = Number(a.targetResetAtMs || Number.MAX_SAFE_INTEGER);
      const tb = Number(b.targetResetAtMs || Number.MAX_SAFE_INTEGER);
      return ta - tb;
    });
    const nextJob = sortedPending[0] || null;
    const nextWakeAtMs =
      nextJob && Number(nextJob.targetResetAtMs) > 0
        ? Number(nextJob.targetResetAtMs) + RESET_BUFFER_MS
        : 0;
    return {
      ok: true,
      pendingCount: state.pending.length,
      nextWakeAtMs,
      nextWakeInMs: nextWakeAtMs > nowMs ? nextWakeAtMs - nowMs : 0,
      pending: sortedPending.map((j) => ({
        convId: j.resumeConvId,
        title: j.resumeTitle || '',
        quotaGroup: j.quotaGroup || '',
        windowKind: j.windowKind || '',
        targetResetAtMs: Number(j.targetResetAtMs || 0),
        detectedAtMs: Number(j.detectedAtMs || 0),
      })),
      resumedTotal: state.stats.resumedTotal,
      supersededTotal: state.stats.supersededTotal,
      lastResumed: state.lastResumed,
    };
  }

  return {
    start,
    stop,
    tick,
    onConfigChanged,
    getStatus,
  };
}
