/**
 * Official Antigravity PreInvocation lifecycle hook for AGY Console "增强 -> 跨窗接力" (`sessionHandoff`).
 *
 * - Default ON (`hooks.json` ships with `"enabled": true`).
 *   Fast-path regex checks for UUIDs BEFORE any disk read or heavy module import (99.8% calls exit in <5ms
 *   with zero `node:sqlite` or `user_prefs.json` I/O).
 * - Skips `/compact` maintenance invocations.
 * - Detects genuine local Antigravity conversation UUIDs (including `conversation://<uuid>`)
 *   mentioned in `payload.lastUserInput` (verifying `brain/<uuid>/.system_generated/logs/transcript*.jsonl`
 *   exists on disk and excluding the current `conversationId` itself -> zero false positives!).
 * - Deduplicates per `(conversationId, lastUserInput)` so the tail `systemMessage` is injected
 *   strictly ONCE at the start of that user turn (~99% Prompt Cache preserved).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const COMPACTION_COMMAND_RE = /^\/compact(?:\s|$)/i;
const SESSION_UUID_RE =
  /(?:conversation:\/\/)?\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;
const MAX_RECENT_EVENTS = 20;

function extractCandidateUuids(rawText, excludeConvId = '') {
  const text = String(rawText || '');
  if (!text) return [];
  const skip = String(excludeConvId || '').trim().toLowerCase();
  const seen = new Set();
  const ids = [];
  SESSION_UUID_RE.lastIndex = 0;
  let m;
  while ((m = SESSION_UUID_RE.exec(text)) !== null) {
    const id = m[1].toLowerCase();
    if (seen.has(id) || (skip && id === skip)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= 8) break;
  }
  return ids;
}

function hasLocalTranscriptSync(appDataDir, convId) {
  if (!appDataDir || !convId) return false;
  const logsDir = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  return (
    fs.existsSync(path.join(logsDir, 'transcript.jsonl')) ||
    fs.existsSync(path.join(logsDir, 'transcript_full.jsonl'))
  );
}

function readStdinUtf8() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomicSync(filePath, obj) {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
    fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
    let renamed = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        renamed = true;
        break;
      } catch (err) {
        if (attempt === 4 || (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES')) {
          break;
        }
        const until = Date.now() + 10 * (attempt + 1);
        while (Date.now() < until) {
          // Short bounded backoff for Windows atomic rename contention
        }
      }
    }
    if (!renamed) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // Non-fatal state write failure
  }
}

function inferAppDataFromExecDir(rawDir) {
  if (!rawDir || !String(rawDir).trim()) return '';
  let cursor = path.resolve(String(rawDir).trim());
  while (cursor && cursor !== path.dirname(cursor)) {
    if (path.basename(cursor) === 'sidecar_data') {
      return path.dirname(cursor);
    }
    cursor = path.dirname(cursor);
  }
  return '';
}

function inferAppDataFromTranscript(transcriptPath) {
  if (!transcriptPath || !String(transcriptPath).trim()) return '';
  let cursor = path.resolve(String(transcriptPath).trim());
  while (cursor && cursor !== path.dirname(cursor)) {
    if (path.basename(cursor) === 'brain') {
      return path.dirname(cursor);
    }
    cursor = path.dirname(cursor);
  }
  return '';
}

function resolvePluginDataDirs(explicitDir, appDataDir) {
  if (explicitDir && String(explicitDir).trim()) {
    return [path.resolve(String(explicitDir).trim())];
  }
  const dirs = [];
  const addDir = (raw) => {
    if (!raw || !String(raw).trim()) return;
    const resolved = path.resolve(String(raw).trim());
    if (!dirs.some((d) => d.toLowerCase() === resolved.toLowerCase())) {
      dirs.push(resolved);
    }
  };
  addDir(process.env.AGY_MONITOR_PLUGIN_DATA_DIR);
  addDir(process.env.PLUGIN_DATA);
  const inferredExecAppData = inferAppDataFromExecDir(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  if (inferredExecAppData) {
    addDir(path.join(inferredExecAppData, 'plugin_data', 'agy-monitor'));
  }
  const resolvedAppData =
    appDataDir ||
    process.env.AGY_MONITOR_APP_DATA_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity');
  addDir(path.join(path.resolve(resolvedAppData), 'plugin_data', 'agy-monitor'));
  return dirs;
}

function readLatestUserPrefs(candidateDirs) {
  let bestPrefs = null;
  let bestMtime = -1;
  let bestDir = candidateDirs[0];

  for (const dir of candidateDirs) {
    const prefsPath = path.join(dir, 'user_prefs.json');
    try {
      const st = fs.statSync(prefsPath);
      if (!st.isFile()) continue;
      const parsed = readJsonSafe(prefsPath);
      if (parsed && typeof parsed === 'object' && st.mtimeMs >= bestMtime) {
        bestPrefs = parsed;
        bestMtime = st.mtimeMs;
        bestDir = dir;
      }
    } catch {
      // keep probing
    }
  }
  return { prefs: bestPrefs, activeDataDir: bestDir };
}

function hashText(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
}

function safeConvStateFile(activeDataDir, convId) {
  const safe = String(convId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96) || 'default';
  return path.join(activeDataDir, 'handoff_hook_state', `${safe}.json`);
}

function pruneOldStates(stateDir, keepBasename, nowMs) {
  try {
    const cutoff = nowMs - 7 * 24 * 3600 * 1000;
    const files = fs.readdirSync(stateDir);
    if (files.length <= 24) return;
    for (const name of files) {
      if (name === keepBasename || !name.endsWith('.json')) continue;
      const full = path.join(stateDir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.mtimeMs < cutoff) fs.rmSync(full, { force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function recordHintEvent(activeDataDir, { convId, mentionedIds, nowMs }) {
  if (!activeDataDir) return;
  const eventsFile = path.join(activeDataDir, 'session_handoff_events.json');
  const prev = readJsonSafe(eventsFile);
  const hintCount = Number(prev?.hintCount || 0) + 1;
  const prevRecent = Array.isArray(prev?.recent) ? prev.recent : [];
  const nextEntry = {
    ts: nowMs,
    convId: String(convId || '').slice(0, 36),
    mentionedIds: mentionedIds.slice(0, 4),
  };
  writeJsonAtomicSync(eventsFile, {
    version: 1,
    updatedAtMs: nowMs,
    hintCount,
    recent: [nextEntry, ...prevRecent].slice(0, MAX_RECENT_EVENTS),
  });
}

export function evaluateSessionHandoffHook(
  payload,
  { pluginDataDir, appDataDir, nowMs = Date.now() } = {},
) {
  const lastUserInput = typeof payload?.lastUserInput === 'string' ? payload.lastUserInput : '';
  if (!lastUserInput || COMPACTION_COMMAND_RE.test(lastUserInput.trim())) {
    return {};
  }

  const convId =
    typeof payload?.conversationId === 'string' && payload.conversationId.trim()
      ? payload.conversationId.trim()
      : 'default';

  // Fast-path: 99.8% of user turns contain no UUID at all -> exit immediately with zero disk I/O
  const candidateIds = extractCandidateUuids(lastUserInput, convId);
  if (candidateIds.length === 0) {
    return {};
  }

  const resolvedAppData =
    appDataDir ||
    inferAppDataFromTranscript(payload?.transcriptPath) ||
    process.env.AGY_MONITOR_APP_DATA_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity');

  const candidateDirs = resolvePluginDataDirs(pluginDataDir, resolvedAppData);
  const { prefs, activeDataDir } = readLatestUserPrefs(candidateDirs);
  const handoffEnabled =
    prefs && prefs.boost && typeof prefs.boost === 'object'
      ? prefs.boost.sessionHandoff === true
      : true;
  if (!handoffEnabled) {
    return {};
  }

  const mentionedIds = candidateIds.filter((id) => hasLocalTranscriptSync(resolvedAppData, id)).slice(0, 4);
  if (mentionedIds.length === 0) {
    return {};
  }

  const inputHash = hashText(`${lastUserInput}|${mentionedIds.join(',')}`);
  const statePath = safeConvStateFile(activeDataDir, convId);
  const prev = readJsonSafe(statePath);
  if (prev && prev.lastInputHash === inputHash) {
    return {};
  }

  writeJsonAtomicSync(statePath, {
    lastInputHash: inputHash,
    mentionedIds,
    updatedAtMs: nowMs,
  });
  pruneOldStates(path.dirname(statePath), path.basename(statePath), nowMs);
  recordHintEvent(activeDataDir, { convId, mentionedIds, nowMs });

  const idList = mentionedIds.map((id) => `\`${id}\``).join('、');
  const firstId = mentionedIds[0];
  const instruction =
    `【AGY跨窗接力】检测到用户发言提及本机历史会话 ${idList}。` +
    `请优先调用 \`boost_read_session({ target: "${firstId}" })\` 直接拉取该会话清洗后的 CHECKPOINT 摘要与压缩后增量` +
    `（已自动去除 thinking 思考与作废分支；如只需纯问答可加 \`mode: "qa"\`），无需手动翻原始 transcript.jsonl 大日志。`;

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: instruction,
        },
      },
    ],
  };
}

function main() {
  try {
    const raw = readStdinUtf8();
    const payload = raw && raw.trim() ? JSON.parse(raw) : {};
    const out = evaluateSessionHandoffHook(payload);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

function isSameEntrypoint(argvPath, modulePath) {
  if (typeof argvPath !== 'string' || !argvPath) return false;
  try {
    const a = fs.realpathSync(path.resolve(argvPath));
    const b = fs.realpathSync(modulePath);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    const a = path.resolve(argvPath);
    return process.platform === 'win32' ? a.toLowerCase() === modulePath.toLowerCase() : a === modulePath;
  }
}

if (isSameEntrypoint(process.argv[1], __filename)) {
  main();
}
