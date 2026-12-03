/**
 * Zero-dependency local conversation digest, cross-session search, and UUID mention detector
 * for AGY Console "增强 -> 跨窗接力" (`sessionHandoff`).
 *
 * Reads Antigravity's local `<appDataDir>/brain/<uuid>/.system_generated/logs/transcript*.jsonl`
 * strictly read-only:
 * - Replays monotonic `step_index` stack to discard rewound/retried dead branches.
 * - Extracts the latest `CHECKPOINT` summary (hydrating truncated fields on-demand from
 *   `transcript_full.jsonl`) plus post-compaction incremental dialogue.
 * - Drops `thinking`, UI-only bookkeeping (`update_focus` / `update_steps`), timing headers,
 *   and system noise; preserves key tool calls & head-tail folded tool outputs (or pure Q&A in `qa` mode).
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_MAX_TOOL_CHARS = 450;
const DEFAULT_MAX_CHARS = 4_200;
const DEFAULT_MAX_BYTES = 8_600;
const HARD_MAX_CHARS = 120_000;
const HARD_MAX_BYTES = 240_000;
const HISTORY_OUTLINE_MAX_CHARS = 1_400;
const DEFAULT_LIST_LIMIT = 15;
const MAX_LIST_LIMIT = 40;

const SKIP_UI_TOOLS = new Set(['update_focus', 'update_steps']);
const NOISE_CMD_ARGS = new Set(['WaitMsBeforeAsync', 'toolSummary', 'NotificationTimeoutSeconds']);
const READ_BODY_OMIT_TOOLS = new Set(['read_file', 'view_file']);

export const SESSION_UUID_RE =
  /(?:conversation:\/\/)?\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;
const FULL_UUID_EXACT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RE_USER_REQUEST = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const RE_SUMMARY_TAG = /<summary>\s*([\s\S]*?)\s*<\/summary>/;
const RE_SUMMARY_TS = /This summary was generated at\s+([^\n.]+)/;
const RE_ARTIFACT_BLOCK =
  /\[ARTIFACT:\s*([^\]]+)\]\s*\nPath:\s*(\S+)(?:\s*\nLast Edited:\s*([^\n]+))?/gm;
const RE_MULTI_BLANK = /\n{3,}/g;
const RE_PROGRESS_LINE = /^\[AGY_PROGRESS\|[^\]]*\]\s*/gm;
const RE_ATTACHMENT_LINE = /^(\s*-\s*)\[Attachment(?:\s+omitted)?:\s*([^(\]]+)\(([^)]+)\)[^\]]*\]/gm;
const RE_LOW_SIGNAL_ACK =
  /^(?:好|好的|行|可以|行吧|可以的|继续|继续吧|做吧|干吧|可以做吧|发布吧|发吧|发版|提交|没问题|收到|谢谢|多谢|嗯|嗯嗯|是的|对|对的|ok|okay|yes|yep|sure|go|hi|hello|\d+)$/i;
const RE_HIGH_SIGNAL_REQ =
  /新增|增加|添加|支持|做成|实现|优化|重构|修复|隐藏|截断|切换|弹窗|界面|面板|壁纸|汉化|桌宠|多账号|账号|额度|代理|防封|增强|轻量|模式|掌握|监控|统计|视频|宣传|发布|测试|清理|搜索|复制|接力|回退|更新|Tab|HUD|MCP|Hook|PR|Issue|OAuth|CDP|SQLite|DAU/i;
const RE_NOISE_ARTIFACT_PATH =
  /\/(?:\.user_uploaded|browser_evidence|scratch)\/|(?:^|\/)(?:media_\d+|final_step_\d+|step_\d+)\.(?:png|jpe?g|webp|gif)$/i;
const RE_TRIVIAL_TOOL_RESULT =
  /^(?:OK|Created file\.|File written successfully\.|Made \d+ replacements? in [^\n]+|Updated [^\n]+)$/i;
const RE_CONSTRAINT_CLAUSE =
  /(?:不要|别|必须|禁止|严禁|不能|只改|保留|绝不|不改|不要碰|默认|勿|不可|切忌|务必|\bmust\b|\bnever\b|\bdon'?t\b|\bdo not\b)/i;
const RE_CHECK_COMMAND =
  /\b(?:npm\s+test|npm\s+run\s+(?:test|build|lint|check)|node\s+--test|pytest|vitest|jest|cargo\s+test|go\s+test|tsc\b)\b/i;

function parseKeywordList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean).slice(0, 12);
  }
  return String(raw || '')
    .split(/[,，;\n]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 12);
}

/**
 * Extract verbatim high-signal anchors (active modified files, explicit user constraints,
 * and latest verification status) directly from raw transcript steps — zero LLM rewriting,
 * preventing compaction hallucinations on file paths & user rules.
 */
export function extractPinnedInvariants(activeSteps = [], recentSteps = [], { preserveKeywords = [] } = {}) {
  const scanForFiles = Array.isArray(recentSteps) && recentSteps.length > 0 ? recentSteps : activeSteps.slice(-140);
  const fileEdits = new Map();
  let latestCheck = null;

  const recordEditedFile = (rawPath) => {
    const p = String(rawPath || '').trim();
    if (!p || isScratchFilePath(p)) return;
    const norm = p.replace(/\\/g, '/');
    fileEdits.set(norm, (fileEdits.get(norm) || 0) + 1);
  };

  let pendingCmd = null;
  for (const step of scanForFiles) {
    if (step?.type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls) {
        const name = String(tc?.name || '');
        let rawArgs = tc?.args ?? tc?.arguments ?? {};
        if (typeof rawArgs === 'string') {
          try { rawArgs = JSON.parse(rawArgs); } catch { rawArgs = {}; }
        }
        const args = {};
        if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
          for (const [k, v] of Object.entries(rawArgs)) args[k] = decodeArgVal(v);
        }
        if (name === 'edit_file' || name === 'write_file') {
          recordEditedFile(args.Path || args.AbsolutePath || args.path);
        } else if (name === 'boost_apply_edits' && Array.isArray(args.edits)) {
          for (const ed of args.edits) recordEditedFile(ed?.path);
        } else if (name === 'run_command') {
          const cmd = String(args.CommandLine || '').trim();
          if (RE_CHECK_COMMAND.test(cmd)) pendingCmd = cmd.slice(0, 80);
        } else if (name === 'boost_run_checks') {
          pendingCmd = 'boost_run_checks';
        }
      }
    } else if (step?.type === 'GENERIC' && pendingCmd) {
      const cleaned = stripGenericBoilerplate(step.content);
      const exitMatch = cleaned.match(/Command exited with code (\d+)/i);
      const passMatch = cleaned.match(/pass\s+(\d+)[\s\S]{0,60}?fail\s+(\d+)/i);
      const summary = passMatch
        ? `pass=${passMatch[1]}, fail=${passMatch[2]}`
        : exitMatch
          ? `exit=${exitMatch[1]}`
          : /fail|error/i.test(cleaned)
            ? '有失败/报错'
            : '完成';
      latestCheck = `${pendingCmd} -> ${summary}`;
      pendingCmd = null;
    }
  }

  // Extract verbatim user constraint clauses from recent user messages
  const constraints = [];
  const seenConstraint = new Set();
  const userScan = activeSteps.filter((s) => s?.type === 'USER_INPUT').slice(-24);
  for (let i = userScan.length - 1; i >= 0 && constraints.length < 6; i -= 1) {
    const txt = cleanUserText(userScan[i].content);
    if (!txt || isCompactCommand(txt) || txt.length < 6) continue;
    const clauses = txt
      .split(/[。！？\n；;]+/)
      .map((c) => c.trim())
      .filter((c) => c.length >= 6 && c.length <= 120);
    for (const clause of clauses) {
      if (!RE_CONSTRAINT_CLAUSE.test(clause)) continue;
      const key = clause.toLowerCase();
      if (seenConstraint.has(key)) continue;
      seenConstraint.add(key);
      constraints.push(clause);
      if (constraints.length >= 6) break;
    }
  }
  constraints.reverse();

  // Prioritize files matching preserveKeywords, then most-edited/recent
  const files = [...fileEdits.entries()]
    .sort((a, b) => {
      const aHit = preserveKeywords.some((kw) => a[0].toLowerCase().includes(kw)) ? 1 : 0;
      const bHit = preserveKeywords.some((kw) => b[0].toLowerCase().includes(kw)) ? 1 : 0;
      if (aHit !== bHit) return bHit - aHit;
      return b[1] - a[1];
    })
    .slice(0, 10)
    .map(([fp, cnt]) => (cnt > 1 ? `\`${fp}\` (×${cnt})` : `\`${fp}\``));

  const lines = [];
  if (files.length > 0) lines.push(`- **活跃修改文件**: ${files.join(', ')}`);
  if (constraints.length > 0) {
    lines.push(`- **用户硬性约束（原话保活）**:\n${constraints.map((c) => `  - ${c}`).join('\n')}`);
  }
  if (latestCheck) lines.push(`- **最近验证结果**: \`${latestCheck}\``);

  return {
    activeFiles: files,
    constraints,
    latestCheck,
    text: lines.join('\n'),
  };
}

function foldDroppedModuleSteps(steps, { dropKeywords = [], preserveKeywords = [] } = {}) {
  if (!Array.isArray(steps) || steps.length === 0 || dropKeywords.length === 0) {
    return { keptSteps: steps, foldedNotes: [] };
  }
  const turns = [];
  let cur = [];
  for (const s of steps) {
    if (s?.type === 'USER_INPUT' && cur.length > 0) {
      turns.push(cur);
      cur = [s];
    } else {
      cur.push(s);
    }
  }
  if (cur.length > 0) turns.push(cur);

  const keptSteps = [];
  const foldedNotes = [];
  for (let idx = 0; idx < turns.length; idx += 1) {
    const seg = turns[idx];
    const isLatestTurn = idx === turns.length - 1;
    const uStep = seg.find((s) => s?.type === 'USER_INPUT');
    const uText = uStep ? cleanUserText(uStep.content) : '';
    const replyStep = [...seg].reverse().find((s) => s?.type === 'PLANNER_RESPONSE' && String(s.content || '').trim());
    const rText = replyStep ? cleanAssistantText(replyStep.content) : '';
    const hay = `${uText}\n${rText}`.toLowerCase();

    const matchesDrop = dropKeywords.some((kw) => hay.includes(kw));
    const matchesPreserve = preserveKeywords.some((kw) => hay.includes(kw));
    if (!isLatestTurn && matchesDrop && !matchesPreserve && uText) {
      const uShort = uText.replace(/\s+/g, ' ').slice(0, 64);
      const rShort = rText.replace(/\s+/g, ' ').slice(0, 84);
      foldedNotes.push(`- ${uShort}${rShort ? ` → ${rShort}` : ''}`);
    } else {
      keptSteps.push(...seg);
    }
  }
  return { keptSteps, foldedNotes };
}

function resolveAppDataDir(explicitDir) {
  if (explicitDir && String(explicitDir).trim()) {
    return path.resolve(String(explicitDir).trim());
  }
  return path.resolve(
    process.env.AGY_MONITOR_APP_DATA_DIR ||
      process.env.ANTIGRAVITY_APP_DATA_DIR ||
      path.join(os.homedir(), '.gemini', 'antigravity'),
  );
}

export function getTranscriptPaths(appDataDir, cid) {
  const logsDir = path.join(resolveAppDataDir(appDataDir), 'brain', String(cid || ''), '.system_generated', 'logs');
  return {
    logsDir,
    compactPath: path.join(logsDir, 'transcript.jsonl'),
    fullPath: path.join(logsDir, 'transcript_full.jsonl'),
  };
}

export function hasLocalTranscriptSync(appDataDir, cid) {
  if (!cid || !FULL_UUID_EXACT_RE.test(String(cid))) return false;
  const { compactPath, fullPath } = getTranscriptPaths(appDataDir, cid);
  try {
    return fsSync.existsSync(compactPath) || fsSync.existsSync(fullPath);
  } catch {
    return false;
  }
}

/**
 * Scan arbitrary user text for UUIDs (or `conversation://<uuid>`) and return ONLY those
 * that correspond to genuine local Antigravity conversation transcripts on disk.
 * Prevents false positives on random trace IDs / GUIDs in error logs.
 */
export function findMentionedLocalSessions(rawText, appDataDir, { excludeConvId = '' } = {}) {
  const text = String(rawText || '');
  if (!text) return [];
  const skip = String(excludeConvId || '').trim().toLowerCase();
  const seen = new Set();
  const found = [];

  SESSION_UUID_RE.lastIndex = 0;
  let m;
  while ((m = SESSION_UUID_RE.exec(text)) !== null) {
    const id = m[1].toLowerCase();
    if (seen.has(id) || (skip && id === skip)) continue;
    seen.add(id);
    if (hasLocalTranscriptSync(appDataDir, id)) {
      found.push(id);
      if (found.length >= 4) break;
    }
  }
  return found;
}

function estimateTokens(chars) {
  const n = Number(chars) || 0;
  return n > 0 ? Math.max(1, Math.floor(n / 2.5)) : 0;
}

function humanSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / (1024 * 1024)).toFixed(1)}MB`;
}

export function truncateHeadTail(raw, maxChars, label = 'chars') {
  const text = String(raw ?? '');
  if (!maxChars || maxChars <= 0 || text.length <= maxChars) return text;
  if (maxChars < 80) return `${text.slice(0, maxChars)}...`;
  const headLen = Math.floor(maxChars * 0.7);
  const tailLen = maxChars - headLen;
  const omitted = text.length - headLen - tailLen;
  return `${text.slice(0, headLen).trimEnd()}\n... [已折叠 ${omitted.toLocaleString('en-US')} ${label}] ...\n${text.slice(text.length - tailLen).trimStart()}`;
}

function sliceUtf8HeadSafe(str, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(str.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return str.slice(0, lo);
}

function sliceUtf8TailSafe(str, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (Buffer.byteLength(str.slice(mid), 'utf8') <= maxBytes) hi = mid;
    else lo = mid + 1;
  }
  return str.slice(lo);
}

export function truncateHeadTailUtf8(raw, maxBytes, label = 'bytes') {
  const text = String(raw ?? '');
  const limit = Math.floor(Number(maxBytes) || 0);
  if (limit <= 0) return text;
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= limit) return text;
  if (limit < 160) return sliceUtf8HeadSafe(text, limit);

  const markerProbe = `\n... [已折叠 ${totalBytes.toLocaleString('en-US')} ${label}] ...\n`;
  const markerReserve = Buffer.byteLength(markerProbe, 'utf8') + 16;
  const contentBudget = Math.max(64, limit - markerReserve);
  const headBudget = Math.floor(contentBudget * 0.7);
  const tailBudget = Math.max(32, contentBudget - headBudget);

  let head = sliceUtf8HeadSafe(text, headBudget);
  const lastNl = head.lastIndexOf('\n');
  if (lastNl > Math.floor(head.length * 0.5)) head = head.slice(0, lastNl);
  head = head.trimEnd();

  let tail = sliceUtf8TailSafe(text, tailBudget);
  const firstNl = tail.indexOf('\n');
  if (firstNl !== -1 && firstNl < Math.floor(tail.length * 0.4)) tail = tail.slice(firstNl + 1);
  tail = tail.trimStart();

  const keptBytes = Buffer.byteLength(head, 'utf8') + Buffer.byteLength(tail, 'utf8');
  const omittedBytes = Math.max(1, totalBytes - keptBytes);
  let out = `${head}\n... [已折叠 ${omittedBytes.toLocaleString('en-US')} ${label}] ...\n${tail}`;
  if (Buffer.byteLength(out, 'utf8') > limit) {
    out = sliceUtf8HeadSafe(out, limit);
  }
  return out;
}

function cleanUserText(raw) {
  const s = String(raw || '');
  const m = RE_USER_REQUEST.exec(s);
  return (m ? m[1] : s).replace(/\r\n/g, '\n').trim();
}

function isCompactCommand(userText) {
  return /^\/compact(?:\s|$)/i.test(String(userText || '').trim());
}

function stripGenericBoilerplate(raw) {
  const lines = String(raw || '').replace(/\r\n/g, '\n').split('\n');
  let idx = 0;
  while (
    idx < lines.length &&
    (lines[idx].startsWith('Created At:') ||
      lines[idx].startsWith('Completed At:') ||
      lines[idx].trim() === '')
  ) {
    idx += 1;
  }
  return lines.slice(idx).join('\n').trim().replace(RE_MULTI_BLANK, '\n\n');
}

function decodeArgVal(val) {
  if (typeof val === 'string') {
    const s = val.trim();
    if (
      (s.startsWith('"') && s.endsWith('"')) ||
      s.startsWith('{') ||
      s.startsWith('[') ||
      s === 'true' ||
      s === 'false' ||
      s === 'null'
    ) {
      try {
        return JSON.parse(s);
      } catch {
        return val;
      }
    }
  }
  return val;
}

function cleanAssistantText(raw) {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(RE_PROGRESS_LINE, '')
    .replace(RE_MULTI_BLANK, '\n\n')
    .trim();
}

function isScratchFilePath(p) {
  const norm = String(p || '').replace(/\\/g, '/').toLowerCase();
  return norm.includes('/brain/') && norm.includes('/scratch/');
}

function formatToolCall(tc, maxArgChars) {
  const name = tc?.name || 'unknown_tool';
  let rawArgs = tc?.args ?? {};
  if (typeof rawArgs === 'string') {
    try {
      rawArgs = JSON.parse(rawArgs);
    } catch {
      rawArgs = { raw: rawArgs };
    }
  }
  const args = {};
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    for (const [k, v] of Object.entries(rawArgs)) {
      args[k] = decodeArgVal(v);
    }
  }

  if (name === 'run_command') {
    const cmd = String(args.CommandLine || '').replace(/\r\n/g, '\n').trim();
    const cmdDisp = truncateHeadTail(cmd, maxArgChars > 0 ? maxArgChars : 0);
    const suffix = args.IsDaemon ? ' (daemon=true)' : '';
    if (cmdDisp.includes('\n')) {
      return `**Tool \`run_command\`**${suffix}:\n\`\`\`sh\n${cmdDisp}\n\`\`\``;
    }
    return `**Tool \`run_command\`**${suffix}: \`${cmdDisp}\``;
  }

  if (name === 'read_file') {
    const p = args.Path || '';
    const s = args.StartLine;
    const e = args.EndLine;
    const rng = s !== undefined || e !== undefined ? `:${s ?? ''}-${e ?? ''}` : '';
    return `**Tool \`read_file\`**: \`${p}${rng}\``;
  }

  if (name === 'edit_file' || name === 'write_file') {
    const p = String(args.Path || '');
    const parts = [`**Tool \`${name}\`**: \`${p}\``];
    if (name === 'write_file' && maxArgChars > 0 && maxArgChars < 1000 && isScratchFilePath(p)) {
      parts[0] += ' *(临时脚本正文已略)*';
      return parts[0];
    }
    if (name === 'edit_file') {
      const tgt = String(args.Target || '').trim();
      const rep = String(args.Replacement || '').trim();
      const cap = maxArgChars > 0 ? Math.max(120, Math.floor(maxArgChars / 2)) : 0;
      if (tgt) parts.push(`  - target: \`\`\`\n${truncateHeadTail(tgt, cap)}\n\`\`\``);
      if (rep) parts.push(`  - replacement: \`\`\`\n${truncateHeadTail(rep, cap)}\n\`\`\``);
    } else {
      const content = String(args.Content || '');
      const flags = ['Overwrite', 'Append'].filter((k) => args[k]);
      if (flags.length > 0) parts[0] += ` (${flags.join(', ')})`;
      if (content) {
        const cap = maxArgChars > 0 ? Math.min(maxArgChars, 320) : 0;
        parts.push(`\`\`\`\n${truncateHeadTail(content, cap)}\n\`\`\``);
      }
    }
    return parts.join('\n');
  }

  const filtered = [];
  for (const [k, v] of Object.entries(args)) {
    if (NOISE_CMD_ARGS.has(k) || v === null || v === undefined) continue;
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    filtered.push(`${k}=${truncateHeadTail(String(s), maxArgChars > 0 ? maxArgChars : 0)}`);
  }
  if (filtered.length === 0) return `**Tool \`${name}\`**()`;
  return `**Tool \`${name}\`**: ${filtered.join(', ')}`;
}

/**
 * Stream-load a JSONL transcript and replay monotonic `step_index` stack to drop rewound branches.
 */
export async function loadActiveTranscript(compactPath, fullPath, { useFullDirectly = false } = {}) {
  const hasCompact = fsSync.existsSync(compactPath);
  const hasFull = fsSync.existsSync(fullPath);
  let sourcePath = useFullDirectly && hasFull ? fullPath : compactPath;
  if (!fsSync.existsSync(sourcePath)) {
    if (hasFull) sourcePath = fullPath;
    else if (hasCompact) sourcePath = compactPath;
    else throw new Error(`未找到会话日志: ${compactPath}`);
  }

  const active = [];
  let totalRawLines = 0;
  let rewoundSteps = 0;

  const rl = readline.createInterface({
    input: fsSync.createReadStream(sourcePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  let lineNo = 0;
  for await (const rawLine of rl) {
    lineNo += 1;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    totalRawLines += 1;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    obj._line = lineNo;
    const si = obj.step_index;
    if (Number.isInteger(si)) {
      while (active.length > 0 && Number.isInteger(active[active.length - 1].step_index) && active[active.length - 1].step_index >= si) {
        active.pop();
        rewoundSteps += 1;
      }
    }
    active.push(obj);
  }

  return {
    activeSteps: active,
    totalRawLines,
    rewoundSteps,
    compactPath,
    fullPath,
    hasFull,
  };
}

/**
 * Selectively hydrate truncated fields (`CHECKPOINT`, `USER_INPUT`, `PLANNER_RESPONSE`, optionally tools)
 * from `transcript_full.jsonl` by streaming only up to the highest needed line number.
 */
async function hydrateFromFull(steps, fullPath, { hydrateTools = false } = {}) {
  if (!fullPath || !fsSync.existsSync(fullPath)) return;
  const needByLine = new Map();
  let maxLine = 0;

  for (const step of steps) {
    const tf = Array.isArray(step?.truncated_fields) ? step.truncated_fields : [];
    if (tf.length === 0 || !Number.isInteger(step?._line)) continue;
    const stype = step.type;
    let want = false;
    if ((stype === 'CHECKPOINT' || stype === 'USER_INPUT') && tf.includes('content')) {
      want = true;
    } else if (stype === 'PLANNER_RESPONSE' && (tf.includes('content') || (hydrateTools && tf.includes('tool_calls')))) {
      want = true;
    } else if (stype === 'GENERIC' && hydrateTools && tf.includes('content')) {
      want = true;
    }
    if (want) {
      needByLine.set(step._line, step);
      if (step._line > maxLine) maxLine = step._line;
    }
  }
  if (needByLine.size === 0) return;

  const stream = fsSync.createReadStream(fullPath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let lineNo = 0;
  try {
    for await (const rawLine of rl) {
      lineNo += 1;
      if (lineNo > maxLine) break;
      const target = needByLine.get(lineNo);
      if (!target) continue;
      let fullObj;
      try {
        fullObj = JSON.parse(rawLine);
      } catch {
        continue;
      }
      if (fullObj?.step_index === target.step_index && fullObj?.type === target.type) {
        if (typeof fullObj.content === 'string') target.content = fullObj.content;
        if (hydrateTools && Array.isArray(fullObj.tool_calls)) target.tool_calls = fullObj.tool_calls;
        delete target.truncated_fields;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

export function parseCheckpoint(step) {
  const raw = String(step?.content || '').replace(/\r\n/g, '\n');
  const tsMatch = RE_SUMMARY_TS.exec(raw);
  const generatedAt = tsMatch ? tsMatch[1].trim() : String(step?.created_at || '');

  let userRequests = '';
  const reqIdx = raw.indexOf('# User Requests');
  const sumOpen = raw.indexOf('<summary>');
  if (reqIdx !== -1) {
    const endReq = sumOpen !== -1 && sumOpen > reqIdx ? sumOpen : raw.length;
    const block = raw.slice(reqIdx + '# User Requests'.length, endReq).trim();
    let lines = block.split('\n');
    if (lines.length > 0 && lines[0].toLowerCase().startsWith('the following were')) {
      lines = lines.slice(1);
    }
    const kept = [];
    for (const ln of lines) {
      if (ln.startsWith('# ') || ln.startsWith('## ')) break;
      kept.push(ln);
    }
    userRequests = kept
      .join('\n')
      .replace(RE_ATTACHMENT_LINE, (_m, prefix, mime, detail) => {
        const upMatch = /uploaded as\s+"([^"]+)"/i.exec(detail);
        const label = upMatch ? upMatch[1] : String(mime || '').trim();
        return `${prefix}[附件: ${label}]`;
      })
      .trim();
  }

  let summary = '';
  let tailAfterSummary = raw;
  const sumMatch = RE_SUMMARY_TAG.exec(raw);
  if (sumMatch) {
    summary = sumMatch[1].trim();
    tailAfterSummary = raw.slice(sumMatch.index + sumMatch[0].length);
  } else {
    let body = raw;
    if (reqIdx !== -1 && userRequests) {
      const pos = raw.indexOf(userRequests, reqIdx);
      if (pos !== -1) body = raw.slice(pos + userRequests.length);
    } else if (tsMatch) {
      body = raw.slice(tsMatch.index + tsMatch[0].length);
    }
    for (const marker of ['\nYou have the ', '\n# Running Background Tasks', '\n# Conversation Logs', '\n# Artifacts']) {
      const sidx = body.indexOf(marker);
      if (sidx !== -1) body = body.slice(0, sidx);
    }
    summary = body.trim();
  }

  const sumLines = summary.split('\n');
  if (sumLines.length > 0 && sumLines[0].startsWith('RESUMING MY OWN TASK IN PROGRESS')) {
    summary = sumLines.slice(1).join('\n').trim();
  }
  summary = summary.replace(RE_MULTI_BLANK, '\n\n');

  const artifacts = [];
  RE_ARTIFACT_BLOCK.lastIndex = 0;
  let am;
  while ((am = RE_ARTIFACT_BLOCK.exec(tailAfterSummary)) !== null) {
    const name = am[1].trim();
    let p = am[2].trim();
    if (p.startsWith('file:///')) p = p.slice('file:///'.length);
    else if (p.startsWith('file://')) p = p.slice('file://'.length);
    const normP = p.replace(/\\/g, '/');
    if (RE_NOISE_ARTIFACT_PATH.test(normP)) continue;
    artifacts.push({ name, path: p });
    if (artifacts.length >= 8) break;
  }

  return { generatedAt, userRequests, summary, artifacts };
}

function formatDayKey(createdAt) {
  const ts = Date.parse(String(createdAt || ''));
  if (!Number.isFinite(ts)) return '早期';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

function scoreOutlineItem(text) {
  let score = 0;
  const len = text.length;
  if (len >= 14 && len <= 120) score += 4;
  else if (len >= 8) score += 2;
  if (RE_HIGH_SIGNAL_REQ.test(text)) score += 5;
  if (/^\d+[.、)]|需求|功能|方案|界面|支持/.test(text)) score += 2;
  if (/^(?:还是|不行|没用|报错|继续|再看看|看一下|没有区别|默认关闭|what\b|速度)/i.test(text)) score -= 3;
  if (/^(?:[0-9a-f]{8}-[0-9a-f]{4}-|[\w\s\-.:]+\.(?:mkv|mp4|png|jpe?g|webp|zip|log)$)/i.test(text)) score -= 6;
  return score;
}

function normalizeOutlineLine(raw, maxLen = 54) {
  const cleaned = cleanUserText(raw)
    .replace(/\[Attachment[^\]]*\]/gi, '')
    .replace(/file:\/\/\/\S+/gi, '')
    .replace(/[A-Za-z]:\\[^\s"'<>]+/g, (m) => path.basename(m))
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen).trimEnd()}…`;
}

/**
 * Build a compact chronological day-grouped outline of pre-checkpoint user requests
 * so compacted super-long sessions preserve full-history coverage at minimal token cost.
 */
export function buildHistoryOutline(
  preCpSteps,
  { recentUserRequests = '', maxChars = HISTORY_OUTLINE_MAX_CHARS, shortId = '' } = {},
) {
  if (!Array.isArray(preCpSteps) || preCpSteps.length === 0) {
    return { text: '', totalPreUserTurns: 0, includedCount: 0, dayCount: 0 };
  }

  const recentNorm = String(recentUserRequests || '').replace(/\s+/g, ' ');
  const dayGroups = [];
  const dayMap = new Map();
  let totalPreUserTurns = 0;
  let lastPrefix = '';

  for (const step of preCpSteps) {
    if (step?.type !== 'USER_INPUT' || step?.source === 'SYSTEM_SDK') continue;
    const rawText = cleanUserText(step.content);
    if (!rawText || isCompactCommand(rawText)) continue;
    totalPreUserTurns += 1;

    const oneLine = normalizeOutlineLine(rawText, 54);
    if (!oneLine) continue;

    const bare = oneLine.replace(/[\s，。！？,.!?:：；;'"`~～—\-]/g, '');
    if (!bare || (bare.length <= 5 && RE_LOW_SIGNAL_ACK.test(bare))) continue;

    const prefix = oneLine.slice(0, 14);
    if (prefix && prefix === lastPrefix) continue;
    lastPrefix = prefix;

    // Avoid repeating requests already listed verbatim in the latest CHECKPOINT's recent user requests
    const probe = oneLine.replace(/…$/, '').slice(0, 18);
    if (probe.length >= 8 && recentNorm.includes(probe)) continue;

    const day = formatDayKey(step.created_at);
    let group = dayMap.get(day);
    if (!group) {
      group = { day, items: [] };
      dayMap.set(day, group);
      dayGroups.push(group);
    }
    group.items.push({ text: oneLine, score: scoreOutlineItem(oneLine) });
  }

  if (dayGroups.length === 0) {
    return { text: '', totalPreUserTurns, includedCount: 0, dayCount: 0 };
  }

  const footer = shortId
    ? `> 压缩前共 ${totalPreUserTurns} 轮（跨 ${dayGroups.length} 天）；如需细查早期某块实现细节，可调用 \`boost_read_session({ target: "${shortId}", query: "关键词" })\`。`
    : `> 压缩前共 ${totalPreUserTurns} 轮（跨 ${dayGroups.length} 天）；如需细查早期细节，可用 \`query\` 按关键词检索。`;

  const bodyBudget = Math.max(400, maxChars - footer.length - 4);
  const fullLines = dayGroups.map((g) => `- **${g.day}**: ${g.items.map((x) => x.text).join('；')}`);
  const fullBody = fullLines.join('\n');

  let finalLines = fullLines;
  let includedCount = dayGroups.reduce((acc, g) => acc + g.items.length, 0);

  if (fullBody.length > bodyBudget) {
    // Estimate average chars per item (~38-45 chars) and allocate slots fairly across ALL days
    const avgItemLen = Math.max(
      24,
      Math.round(
        dayGroups.reduce((sum, g) => sum + g.items.reduce((s, it) => s + it.text.length + 1, 0), 0) /
          Math.max(1, includedCount),
      ),
    );
    const overheadPerDay = 14;
    const totalSlots = Math.max(
      dayGroups.length,
      Math.floor((bodyBudget - dayGroups.length * overheadPerDay) / avgItemLen),
    );
    const totalAvail = includedCount;

    // Guaranteed floor per day so earliest & middle days never get starved
    const quotas = dayGroups.map((g) => Math.min(g.items.length, Math.max(1, Math.min(3, Math.floor(totalSlots / dayGroups.length)))));
    let usedSlots = quotas.reduce((a, b) => a + b, 0);
    let remaining = Math.max(0, totalSlots - usedSlots);

    if (remaining > 0) {
      // Distribute extra slots proportionally to remaining items per day
      const leftovers = dayGroups.map((g, i) => Math.max(0, g.items.length - quotas[i]));
      const sumLeft = leftovers.reduce((a, b) => a + b, 0);
      if (sumLeft > 0) {
        for (let i = 0; i < dayGroups.length && remaining > 0; i += 1) {
          const share = Math.min(leftovers[i], Math.floor((remaining * leftovers[i]) / sumLeft));
          quotas[i] += share;
          usedSlots += share;
        }
        let extra = Math.max(0, totalSlots - usedSlots);
        for (let i = 0; i < dayGroups.length && extra > 0; i += 1) {
          if (quotas[i] < dayGroups[i].items.length) {
            quotas[i] += 1;
            extra -= 1;
          }
        }
      }
    }

    // Within each day, stratify along timeline into `quota` buckets and pick highest-signal item per bucket
    const pickedByDay = dayGroups.map((g, idx) => {
      const q = Math.min(g.items.length, Math.max(1, quotas[idx]));
      if (q >= g.items.length) return { day: g.day, items: g.items.map((x) => x.text) };
      const chosen = [];
      for (let b = 0; b < q; b += 1) {
        const start = Math.floor((b * g.items.length) / q);
        const end = Math.max(start + 1, Math.floor(((b + 1) * g.items.length) / q));
        let best = g.items[start];
        for (let k = start + 1; k < end; k += 1) {
          if (g.items[k].score > best.score) best = g.items[k];
        }
        chosen.push(best.text);
      }
      return { day: g.day, items: chosen };
    });

    // Trim gently if still slightly above bodyBudget
    const renderPicked = () => pickedByDay.map((g) => `- **${g.day}**: ${g.items.join('；')}`);
    finalLines = renderPicked();
    let curLen = finalLines.join('\n').length;
    while (curLen > bodyBudget) {
      let maxIdx = -1;
      let maxItems = 1;
      for (let i = 0; i < pickedByDay.length; i += 1) {
        if (pickedByDay[i].items.length > maxItems) {
          maxItems = pickedByDay[i].items.length;
          maxIdx = i;
        }
      }
      if (maxIdx === -1) break;
      // Drop middle item to keep start & end of that day intact
      const arr = pickedByDay[maxIdx].items;
      arr.splice(Math.floor(arr.length / 2), 1);
      finalLines = renderPicked();
      curLen = finalLines.join('\n').length;
    }
    includedCount = pickedByDay.reduce((sum, g) => sum + g.items.length, 0);
  }

  return {
    text: `${finalLines.join('\n')}\n${footer}`,
    totalPreUserTurns,
    includedCount,
    dayCount: dayGroups.length,
  };
}

function trimActiveTurn(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return steps;
  let lastUi = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i]?.type === 'USER_INPUT') {
      lastUi = i;
      break;
    }
  }
  if (lastUi === -1) return steps;
  const tail = steps.slice(lastUi + 1);
  const hasFinalReply = tail.some(
    (s) => s?.type === 'PLANNER_RESPONSE' && (!Array.isArray(s.tool_calls) || s.tool_calls.length === 0) && String(s.content || '').trim(),
  );
  return hasFinalReply ? steps : steps.slice(0, lastUi);
}

function extractPreTurnSteps(preSteps, preTurns) {
  if (!preTurns || preTurns <= 0 || !Array.isArray(preSteps) || preSteps.length === 0) return [];
  const turnStarts = [];
  for (let i = 0; i < preSteps.length; i += 1) {
    if (preSteps[i]?.type === 'USER_INPUT') {
      const txt = cleanUserText(preSteps[i].content);
      turnStarts.push({ idx: i, valid: Boolean(txt) && !isCompactCommand(txt) });
    }
  }
  const ranges = [];
  for (let i = 0; i < turnStarts.length; i += 1) {
    if (!turnStarts[i].valid) continue;
    const end = i + 1 < turnStarts.length ? turnStarts[i + 1].idx : preSteps.length;
    ranges.push([turnStarts[i].idx, end]);
  }
  const chosen = ranges.slice(-preTurns);
  const out = [];
  for (const [s, e] of chosen) {
    for (let k = s; k < e; k += 1) out.push(preSteps[k]);
  }
  return out;
}

function renderStepsWithTools(steps, { maxToolChars = DEFAULT_MAX_TOOL_CHARS } = {}) {
  const blocks = [];
  let userTurns = 0;
  const pendingTools = [];
  const slimMode = maxToolChars > 0 && maxToolChars < 1000;

  for (const step of steps) {
    const stype = step?.type;
    if (stype === 'USER_INPUT') {
      pendingTools.length = 0;
      const text = cleanUserText(step.content);
      if (!text || isCompactCommand(text)) continue;
      userTurns += 1;
      blocks.push(`### User\n${text}`);
    } else if (stype === 'PLANNER_RESPONSE') {
      const content = cleanAssistantText(step.content);
      const tcs = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      const parts = [];
      if (content) parts.push(content);
      for (const tc of tcs) {
        const tname = tc?.name || 'unknown_tool';
        const skip = SKIP_UI_TOOLS.has(tname);
        pendingTools.push({ tname, skip });
        if (!skip) parts.push(formatToolCall(tc, maxToolChars));
      }
      if (parts.length > 0) {
        blocks.push(`### Assistant\n${parts.join('\n\n')}`);
      }
    } else if (stype === 'GENERIC') {
      const pending = pendingTools.length > 0 ? pendingTools.shift() : { tname: '', skip: false };
      if (pending.skip) continue;
      let cleaned = stripGenericBoilerplate(step.content);
      const isErr = Boolean(step.error) || step.status === 'ERROR' || /Command exited with code [1-9]|ENOENT|Encountered error/i.test(cleaned);
      if (step.error) {
        const errStr = typeof step.error === 'string' ? step.error : JSON.stringify(step.error);
        cleaned = `[Error] ${errStr}\n${cleaned}`.trim();
      }
      if (!cleaned) continue;
      if (slimMode && !isErr) {
        if (READ_BODY_OMIT_TOOLS.has(pending.tname)) continue;
        if (RE_TRIVIAL_TOOL_RESULT.test(cleaned)) continue;
      }
      cleaned = truncateHeadTail(cleaned, maxToolChars);
      const hdr = pending.tname ? `#### Tool Result (\`${pending.tname}\`)` : '#### Tool Result';
      blocks.push(`${hdr}\n\`\`\`text\n${cleaned}\n\`\`\``);
    } else if (stype === 'ERROR_MESSAGE') {
      const msg = stripGenericBoilerplate(step.content) || (step.error ? String(step.error) : '');
      if (msg) blocks.push(`#### Error\n${truncateHeadTail(msg, 400)}`);
    }
  }
  return { blocks, userTurns };
}

function renderStepsQaOnly(steps) {
  const blocks = [];
  let userTurns = 0;
  const groups = [];
  let curUser = null;
  let curBuf = [];
  let hasSeenUser = false;

  for (const step of steps) {
    if (step?.type === 'USER_INPUT') {
      if (hasSeenUser || curBuf.length > 0) groups.push({ user: curUser, seg: curBuf });
      const txt = cleanUserText(step.content);
      hasSeenUser = true;
      curUser = txt && !isCompactCommand(txt) ? txt : null;
      curBuf = [];
    } else {
      curBuf.push(step);
    }
  }
  if (hasSeenUser || curBuf.length > 0) groups.push({ user: curUser, seg: curBuf });

  for (const g of groups) {
    const finals = [];
    const intermediates = [];
    for (const s of g.seg) {
      if (s?.type !== 'PLANNER_RESPONSE') continue;
      const c = cleanAssistantText(s.content);
      if (!c) continue;
      if (!Array.isArray(s.tool_calls) || s.tool_calls.length === 0) finals.push(c);
      else intermediates.push(c);
    }
    const reply = finals[finals.length - 1] || intermediates[intermediates.length - 1] || '';
    if (g.user === null) {
      if (reply) blocks.push(`### Assistant (continued)\n${reply}`);
      continue;
    }
    userTurns += 1;
    blocks.push(`### User\n${g.user}`);
    if (reply) blocks.push(`### Assistant\n${reply}`);
  }
  return { blocks, userTurns };
}

function readTitleMapFromSummariesDb(summariesDbPath) {
  const map = new Map();
  if (!summariesDbPath || !fsSync.existsSync(summariesDbPath)) return map;
  let db = null;
  try {
    db = new DatabaseSync(summariesDbPath, { readOnly: true, timeout: 400 });
    const hasTable = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'`)
      .get();
    if (!hasTable) return map;
    const cols = db.prepare(`PRAGMA table_info(conversation_summaries)`).all().map((c) => c.name);
    const idCol = cols.find((c) => c === 'conversation_id' || c === 'id' || c === 'cascade_id');
    const titleCol = cols.find((c) => c === 'title' || c === 'summary');
    if (!idCol || !titleCol) return map;
    const rows = db.prepare(`SELECT ${idCol} AS id, ${titleCol} AS title FROM conversation_summaries`).all();
    for (const r of rows) {
      if (r?.id && r?.title) {
        map.set(String(r.id).toLowerCase(), String(r.title).replace(/\s+/g, ' ').trim().slice(0, 100));
      }
    }
  } catch {
    // Non-fatal fallback
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  return map;
}

export async function listLocalSessions({
  appDataDir,
  summariesDbPath = '',
  limit = DEFAULT_LIST_LIMIT,
  filter = '',
} = {}) {
  const baseDir = resolveAppDataDir(appDataDir);
  const brainDir = path.join(baseDir, 'brain');
  if (!fsSync.existsSync(brainDir)) {
    return { ok: true, count: 0, sessions: [], text: '未找到本地会话目录。' };
  }

  const titleMap = readTitleMapFromSummariesDb(
    summariesDbPath || path.join(baseDir, 'conversation_summaries.db'),
  );
  const entries = await fs.readdir(brainDir, { withFileTypes: true }).catch(() => []);
  const items = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const cid = ent.name;
    const { compactPath, fullPath } = getTranscriptPaths(baseDir, cid);
    const hasCompact = fsSync.existsSync(compactPath);
    const hasFull = fsSync.existsSync(fullPath);
    if (!hasCompact && !hasFull) continue;
    let stat;
    try {
      stat = await fs.stat(hasFull ? fullPath : compactPath);
    } catch {
      continue;
    }
    const title = titleMap.get(cid.toLowerCase()) || cid.slice(0, 8);
    if (filter) {
      const kw = String(filter).toLowerCase();
      if (!cid.toLowerCase().includes(kw) && !title.toLowerCase().includes(kw)) continue;
    }
    items.push({
      id: cid,
      shortId: cid.slice(0, 8),
      title,
      mtimeMs: Math.trunc(stat.mtimeMs),
      rawBytes: stat.size,
    });
  }

  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const cap = Math.max(1, Math.min(MAX_LIST_LIMIT, Number(limit) || DEFAULT_LIST_LIMIT));
  const sliced = items.slice(0, cap);

  const lines = [`本地会话列表（共命中 ${items.length} 个，展示最近 ${sliced.length} 个）：`];
  for (let i = 0; i < sliced.length; i += 1) {
    const s = sliced[i];
    const dt = new Date(s.mtimeMs).toISOString().replace('T', ' ').slice(5, 16);
    lines.push(`${i + 1}. ${s.id} | ${humanSize(s.rawBytes).padStart(7)} | ${dt} | ${s.title}`);
  }
  return {
    ok: true,
    count: sliced.length,
    totalCount: items.length,
    sessions: sliced,
    text: lines.join('\n'),
  };
}

export async function resolveSessionTarget({ appDataDir, summariesDbPath = '', target = '' } = {}) {
  const raw = String(target || '').trim().replace(/^conversation:\/\//i, '');
  const baseDir = resolveAppDataDir(appDataDir);
  if (!raw) return { ok: false, error: 'target 不能为空' };

  if (FULL_UUID_EXACT_RE.test(raw)) {
    const cid = raw.toLowerCase();
    if (!hasLocalTranscriptSync(baseDir, cid)) {
      return { ok: false, error: `未找到会话 ${cid} 的本地 transcript 日志` };
    }
    const titleMap = readTitleMapFromSummariesDb(
      summariesDbPath || path.join(baseDir, 'conversation_summaries.db'),
    );
    return { ok: true, id: cid, title: titleMap.get(cid) || cid.slice(0, 8) };
  }

  const listed = await listLocalSessions({ appDataDir: baseDir, summariesDbPath, limit: 200 });
  const low = raw.toLowerCase();

  const prefixHits = listed.sessions.filter((s) => s.id.toLowerCase().startsWith(low));
  if (prefixHits.length === 1) return { ok: true, id: prefixHits[0].id, title: prefixHits[0].title };
  if (prefixHits.length > 1) {
    return {
      ok: false,
      error: `前缀 "${raw}" 命中多个会话：${prefixHits.slice(0, 5).map((s) => `${s.shortId}(${s.title})`).join(', ')}`,
    };
  }

  const titleHits = listed.sessions.filter((s) => s.title.toLowerCase().includes(low));
  if (titleHits.length === 1) return { ok: true, id: titleHits[0].id, title: titleHits[0].title };
  if (titleHits.length > 1) {
    return {
      ok: false,
      error: `关键词 "${raw}" 命中多个会话：${titleHits.slice(0, 5).map((s) => `${s.shortId}(${s.title})`).join(', ')}`,
    };
  }

  return { ok: false, error: `未找到匹配 "${raw}" 的本地会话` };
}

export async function buildSessionDigest({
  appDataDir,
  summariesDbPath = '',
  target = '',
  mode = 'compact',
  maxToolChars = DEFAULT_MAX_TOOL_CHARS,
  maxChars,
  maxBytes,
  preTurns = 0,
  full = false,
  preserve = '',
  dropTopics = '',
  excludeActiveTurn = true,
  currentConvId = '',
} = {}) {
  const preserveKeywords = parseKeywordList(preserve);
  const dropKeywords = parseKeywordList(dropTopics);
  const baseDir = resolveAppDataDir(appDataDir);
  const resolved = await resolveSessionTarget({ appDataDir: baseDir, summariesDbPath, target });
  if (!resolved.ok) return resolved;

  const cid = resolved.id;
  const { compactPath, fullPath } = getTranscriptPaths(baseDir, cid);
  const rawBytes = fsSync.existsSync(fullPath)
    ? fsSync.statSync(fullPath).size
    : fsSync.existsSync(compactPath)
      ? fsSync.statSync(compactPath).size
      : 0;

  const loaded = await loadActiveTranscript(compactPath, fullPath);
  let active = loaded.activeSteps;

  if (excludeActiveTurn && currentConvId && cid.toLowerCase() === String(currentConvId).toLowerCase()) {
    active = trimActiveTurn(active);
  }

  const includeTools = String(mode || 'compact').toLowerCase() !== 'qa';
  const safeToolCap = Number.isFinite(Number(maxToolChars)) ? Math.max(0, Math.floor(Number(maxToolChars))) : DEFAULT_MAX_TOOL_CHARS;
  const hydrateTools = includeTools && safeToolCap === 0;
  const cpIndices = [];
  for (let i = 0; i < active.length; i += 1) {
    if (active[i]?.type === 'CHECKPOINT') cpIndices.push(i);
  }

  const useCompacted = cpIndices.length > 0 && !full;
  const hasExplicitMaxChars = maxChars !== undefined && maxChars !== null && maxChars !== '';
  const hasExplicitMaxBytes = maxBytes !== undefined && maxBytes !== null && maxBytes !== '';
  const reqMax = hasExplicitMaxChars ? Number(maxChars) : NaN;
  const reqMaxBytes = hasExplicitMaxBytes ? Number(maxBytes) : NaN;

  // Default to <= 8600 UTF-8 bytes so MCP output stays strictly inline below Antigravity's ~10KB disk-spill threshold.
  // Respect explicit `maxChars` override when the caller intentionally requests a larger digest without setting `maxBytes`.
  const byteCap =
    hasExplicitMaxBytes && Number.isFinite(reqMaxBytes)
      ? reqMaxBytes === 0
        ? HARD_MAX_BYTES
        : Math.min(HARD_MAX_BYTES, Math.max(1024, Math.floor(reqMaxBytes)))
      : hasExplicitMaxChars
        ? 0
        : DEFAULT_MAX_BYTES;

  const capChars =
    hasExplicitMaxChars && Number.isFinite(reqMax)
      ? reqMax === 0
        ? HARD_MAX_CHARS
        : Math.min(HARD_MAX_CHARS, Math.max(1000, Math.floor(reqMax)))
      : byteCap > 0
        ? Math.max(1000, Math.min(HARD_MAX_CHARS, Math.floor(byteCap / 2)))
        : DEFAULT_MAX_CHARS;

  const sections = [];
  let postStepsCount = 0;
  let userTurns = 0;
  let artifacts = [];
  let historyOutlineChars = 0;

  if (useCompacted) {
    const lastCpIdx = cpIndices[cpIndices.length - 1];
    const cpStep = active[lastCpIdx];
    const preAllSteps = active.slice(0, lastCpIdx);
    const preSlice = extractPreTurnSteps(preAllSteps, Math.max(0, Math.min(5, Number(preTurns) || 0)));
    const postSlice = active.slice(lastCpIdx + 1);
    postStepsCount = postSlice.length;

    await hydrateFromFull([cpStep, ...preSlice, ...postSlice], fullPath, { hydrateTools });
    const cp = parseCheckpoint(cpStep);
    artifacts = cp.artifacts;

    const invariants = extractPinnedInvariants(active, postSlice.length > 0 ? postSlice : preSlice, {
      preserveKeywords,
    });
    const postFiltered = foldDroppedModuleSteps(postSlice, { dropKeywords, preserveKeywords });

    const outlineCap = Math.min(HISTORY_OUTLINE_MAX_CHARS, Math.max(800, Math.floor(capChars * 0.22)));
    const historyOutline = buildHistoryOutline(preAllSteps, {
      recentUserRequests: cp.userRequests,
      maxChars: outlineCap,
      shortId: cid.slice(0, 8),
    });
    historyOutlineChars = historyOutline.text.length;

    const preRes = preSlice.length > 0
      ? (includeTools ? renderStepsWithTools(preSlice, { maxToolChars: safeToolCap }) : renderStepsQaOnly(preSlice))
      : { blocks: [], userTurns: 0 };
    const postRes = postFiltered.keptSteps.length > 0
      ? (includeTools ? renderStepsWithTools(postFiltered.keptSteps, { maxToolChars: safeToolCap }) : renderStepsQaOnly(postFiltered.keptSteps))
      : { blocks: [], userTurns: 0 };
    userTurns = preRes.userTurns + postRes.userTurns;

    const modeNote = `compacted (${cpIndices.length} checkpoints${cp.generatedAt ? `, last @ ${cp.generatedAt}` : ''}) | post: ${postRes.userTurns} turns, ${postStepsCount} steps${includeTools ? '' : ' | qa-only'}`;
    const headerSec = `# 会话接力摘要：${resolved.title} (\`${cid}\`)\nMode: ${modeNote}`;
    const pinnedSec = invariants.text ? `## 核心保活锚点（原样保留 · 防幻觉）\n${invariants.text}` : '';
    const foldedModSec =
      postFiltered.foldedNotes.length > 0
        ? `## 已收尾/折叠模块（仅留结论）\n${postFiltered.foldedNotes.join('\n')}`
        : '';
    const outlineSec = historyOutline.text ? `## 全史需求脉络（压缩前）\n${historyOutline.text}` : '';
    const recentReqSec = cp.userRequests ? `## 近期用户诉求（压缩前）\n${cp.userRequests}` : '';
    let summaryText = cp.summary || '';
    const summaryCap = Math.max(1800, Math.floor(capChars * 0.38));
    if (summaryText.length > summaryCap) {
      summaryText = truncateHeadTail(summaryText, summaryCap, 'chars (summary budget)');
    }
    const summarySec = summaryText ? `## 压缩上下文摘要\n${summaryText}` : '';
    const artSec = artifacts.length > 0
      ? `## 关联产物\n${artifacts.map((a) => `- \`${a.name}\`: \`${a.path}\``).join('\n')}`
      : '';
    const preSec = preRes.blocks.length > 0 ? `## 压缩前最近对话\n\n${preRes.blocks.join('\n\n')}` : '';
    let postSec = postRes.blocks.length > 0 ? `## 压缩后增量对话\n\n${postRes.blocks.join('\n\n')}` : '';

    // If post-compaction dialogue still overflows total cap, gracefully fall back to QA-only for postSlice
    // so full-history outline + latest CHECKPOINT + final post Q&A stay intact without crude truncation.
    const fixedLen = [headerSec, pinnedSec, foldedModSec, outlineSec, recentReqSec, summarySec, artSec, preSec]
      .filter(Boolean)
      .join('\n\n').length;
    if (includeTools && postSec && fixedLen + postSec.length + 2 > capChars) {
      const qaFallback = renderStepsQaOnly(postFiltered.keptSteps);
      if (qaFallback.blocks.length > 0) {
        postSec = `## 压缩后增量对话（精简问答）\n\n${qaFallback.blocks.join('\n\n')}`;
      }
    }
    const remainingForPost = Math.max(1200, capChars - fixedLen - 64);
    if (postSec && postSec.length > remainingForPost) {
      postSec = truncateHeadTail(postSec, remainingForPost, 'chars (post budget)');
    }

    for (const sec of [headerSec, pinnedSec, foldedModSec, outlineSec, recentReqSec, summarySec, artSec, preSec, postSec]) {
      if (sec) sections.push(sec);
    }
  } else {
    const nonCp = active.filter((s) => s?.type !== 'CHECKPOINT');
    await hydrateFromFull(nonCp, fullPath, { hydrateTools });
    const invariants = extractPinnedInvariants(nonCp, nonCp.slice(-140), { preserveKeywords });
    const filtered = foldDroppedModuleSteps(nonCp, { dropKeywords, preserveKeywords });
    const res = includeTools ? renderStepsWithTools(filtered.keptSteps, { maxToolChars: safeToolCap }) : renderStepsQaOnly(filtered.keptSteps);
    userTurns = res.userTurns;
    sections.push(
      `# 会话接力摘要：${resolved.title} (\`${cid}\`)\nMode: full (${userTurns} turns, ${nonCp.length} steps${includeTools ? '' : ' | qa-only'})`,
    );
    if (invariants.text) {
      sections.push(`## 核心保活锚点（原样保留 · 防幻觉）\n${invariants.text}`);
    }
    if (filtered.foldedNotes.length > 0) {
      sections.push(`## 已收尾/折叠模块（仅留结论）\n${filtered.foldedNotes.join('\n')}`);
    }
    sections.push(res.blocks.length > 0 ? `## 对话记录\n\n${res.blocks.join('\n\n')}` : '_(无有效对话轮次)_');
  }

  let markdown = sections.join('\n\n').replace(RE_MULTI_BLANK, '\n\n').trim();
  let truncated = false;
  if (markdown.length > capChars) {
    markdown = truncateHeadTail(markdown, capChars, 'chars (maxChars cap)');
    truncated = true;
  }

  const buildFinalText = (body) => {
    const bodyChars = body.length;
    const est = estimateTokens(bodyChars);
    const red = rawBytes > 0 ? Math.max(0, Math.round((1 - bodyChars / rawBytes) * 1000) / 10) : 0;
    const hdr = `[跨窗接力] id=${cid.slice(0, 8)} | 原始 ${humanSize(rawBytes)} -> 清洗后 ${bodyChars.toLocaleString('en-US')} 字符 (~${est.toLocaleString('en-US')} tokens, 缩减 ${red}%) | 剔除作废分支 ${loaded.rewoundSteps} 步`;
    return {
      hdr,
      est,
      red,
      bodyChars,
      fullText: `${hdr}\n\n${body}`,
    };
  };

  let rendered = buildFinalText(markdown);
  if (byteCap > 0 && Buffer.byteLength(rendered.fullText, 'utf8') > byteCap) {
    const headerOverhead = Buffer.byteLength(`${rendered.hdr}\n\n`, 'utf8') + 16;
    const bodyByteBudget = Math.max(256, byteCap - headerOverhead);
    markdown = truncateHeadTailUtf8(markdown, bodyByteBudget, 'bytes (inline cap)');
    truncated = true;
    rendered = buildFinalText(markdown);
    if (Buffer.byteLength(rendered.fullText, 'utf8') > byteCap) {
      rendered.fullText = truncateHeadTailUtf8(rendered.fullText, byteCap, 'bytes (inline cap)');
    }
  }

  const outputChars = rendered.bodyChars;
  const outputBytes = Buffer.byteLength(rendered.fullText, 'utf8');
  const estTokens = rendered.est;
  const reductionPct = rendered.red;

  return {
    ok: true,
    id: cid,
    title: resolved.title,
    mode: useCompacted ? 'compacted' : 'full',
    checkpointCount: cpIndices.length,
    postStepsCount,
    userTurns,
    rewoundSteps: loaded.rewoundSteps,
    rawBytes,
    outputChars,
    outputBytes,
    historyOutlineChars,
    estTokens,
    reductionPct,
    truncated,
    text: rendered.fullText,
  };
}

const FENCED_CODE_RE = /```([a-zA-Z0-9_+#.-]*)[ \t]*\r?\n([\s\S]*?)```/g;
const SHELL_LANG_SET = new Set(['bash', 'sh', 'zsh', 'shell', 'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'console']);

function normalizeToolBaseName(rawName) {
  const s = String(rawName || '').trim();
  if (!s) return '';
  const m = s.match(
    /(?:^|_)(boost_(?:run_checks|apply_edits|batch_search|read_delta|read_session)|run_command|edit_file|write_file|read_file)$/i,
  );
  return (m ? m[1] : s).toLowerCase();
}

function extractCommandEntriesFromToolCall(tc) {
  const entries = [];
  const rawName = String(tc?.name || '').trim();
  const baseName = normalizeToolBaseName(rawName);
  let args = tc?.args;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      args = null;
    }
  }
  if (!args || typeof args !== 'object') return entries;

  // Unwrap call_mcp_tool({ ToolName, Arguments })
  if (rawName === 'call_mcp_tool' && args.ToolName && args.Arguments && typeof args.Arguments === 'object') {
    return extractCommandEntriesFromToolCall({ name: args.ToolName, args: args.Arguments });
  }

  if (baseName === 'run_command' || rawName === 'run_command') {
    const cmd = String(args.CommandLine || args.command || '').trim();
    if (cmd) {
      entries.push({ role: 'Command', kind: 'command', meta: 'run_command', text: cmd, copyText: cmd });
    }
  } else if (baseName === 'boost_run_checks') {
    const list = Array.isArray(args.commands) ? args.commands : [];
    for (const item of list) {
      const cmd = typeof item === 'string' ? item.trim() : String(item?.command || '').trim();
      if (cmd) {
        entries.push({ role: 'Command', kind: 'command', meta: 'boost_run_checks', text: cmd, copyText: cmd });
      }
    }
  } else if (baseName === 'boost_apply_edits') {
    const verify = typeof args.verify === 'string' ? args.verify.trim() : '';
    if (verify) {
      entries.push({ role: 'Command', kind: 'command', meta: 'verify', text: verify, copyText: verify });
    }
  }
  return entries;
}

function extractCodeEntriesFromToolCall(tc) {
  const entries = [];
  const rawName = String(tc?.name || '').trim();
  const baseName = normalizeToolBaseName(rawName);
  let args = tc?.args;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      args = null;
    }
  }
  if (!args || typeof args !== 'object') return entries;

  if (rawName === 'call_mcp_tool' && args.ToolName && args.Arguments && typeof args.Arguments === 'object') {
    return extractCodeEntriesFromToolCall({ name: args.ToolName, args: args.Arguments });
  }

  if (baseName === 'write_file' || rawName === 'write_file') {
    const content = String(args.Content || '').trim();
    if (content) {
      const fileLabel = args.Path ? path.basename(String(args.Path)) : 'write_file';
      entries.push({ role: `Code:${fileLabel}`, kind: 'code', meta: fileLabel, text: content, copyText: content });
    }
  } else if (baseName === 'edit_file' || rawName === 'edit_file') {
    const rep = String(args.Replacement || '').trim();
    if (rep) {
      const fileLabel = args.Path ? path.basename(String(args.Path)) : 'edit_file';
      entries.push({ role: `Code:${fileLabel}`, kind: 'code', meta: fileLabel, text: rep, copyText: rep });
    }
  } else if (baseName === 'boost_apply_edits') {
    const edits = Array.isArray(args.edits) ? args.edits : [];
    for (const ed of edits) {
      const fileLabel = ed?.path ? path.basename(String(ed.path)) : 'apply_edits';
      if (typeof ed?.content === 'string' && ed.content.trim()) {
        entries.push({ role: `Code:${fileLabel}`, kind: 'code', meta: fileLabel, text: ed.content.trim(), copyText: ed.content.trim() });
      }
      if (typeof ed?.replacement === 'string' && ed.replacement.trim()) {
        entries.push({ role: `Code:${fileLabel}`, kind: 'code', meta: fileLabel, text: ed.replacement.trim(), copyText: ed.replacement.trim() });
      }
      if (Array.isArray(ed?.hunks)) {
        for (const h of ed.hunks) {
          if (typeof h?.replacement === 'string' && h.replacement.trim()) {
            entries.push({ role: `Code:${fileLabel}`, kind: 'code', meta: fileLabel, text: h.replacement.trim(), copyText: h.replacement.trim() });
          }
        }
      }
    }
  }
  return entries;
}

function extractFencedCodeEntries(text, { commandsOnly = false } = {}) {
  const entries = [];
  if (!text || !text.includes('```')) return entries;
  FENCED_CODE_RE.lastIndex = 0;
  let m;
  while ((m = FENCED_CODE_RE.exec(text)) !== null) {
    const lang = String(m[1] || '').trim().toLowerCase();
    const body = String(m[2] || '').trim();
    if (!body) continue;
    const isShell = SHELL_LANG_SET.has(lang);
    if (commandsOnly) {
      if (isShell) {
        entries.push({ role: 'Command', kind: 'command', meta: lang || 'shell', text: body, copyText: body });
      }
    } else {
      entries.push({
        role: lang ? `Code:${lang}` : 'Code',
        kind: 'code',
        meta: lang || 'code',
        text: body,
        copyText: body,
      });
    }
  }
  return entries;
}

function iterSearchableEntries(step, scope) {
  const out = [];
  const stype = step?.type;
  const wantAll = scope === 'all';
  const wantCmd = scope === 'commands';
  const wantCode = scope === 'code';
  const wantQa = scope === 'qa';
  const wantSummary = scope === 'summary';
  const wantTools = scope === 'tools';

  if (stype === 'CHECKPOINT') {
    if (wantAll || wantQa || wantSummary) {
      const cp = parseCheckpoint(step);
      const txt = [cp.userRequests, cp.summary].filter(Boolean).join('\n');
      if (txt) out.push({ role: 'CHECKPOINT', kind: 'dialogue', meta: 'checkpoint', text: txt, copyText: txt });
    }
    return out;
  }

  if (stype === 'USER_INPUT') {
    const txt = cleanUserText(step.content);
    if (!txt || isCompactCommand(txt)) return out;
    if (wantCode) {
      out.push(...extractFencedCodeEntries(txt, { commandsOnly: false }));
    } else if (wantCmd) {
      out.push(...extractFencedCodeEntries(txt, { commandsOnly: true }));
    } else if (wantAll || wantQa) {
      out.push({ role: 'User', kind: 'dialogue', meta: 'user', text: txt, copyText: txt });
    }
    return out;
  }

  if (stype === 'PLANNER_RESPONSE') {
    const rawReply = String(step.content || '').replace(RE_PROGRESS_LINE, '').trim();
    const tcs = Array.isArray(step.tool_calls) ? step.tool_calls : [];

    // Commands first (highest precision for commands / all)
    if (wantCmd || wantAll) {
      for (const tc of tcs) {
        if (SKIP_UI_TOOLS.has(tc?.name || '')) continue;
        out.push(...extractCommandEntriesFromToolCall(tc));
      }
      if (wantCmd && rawReply) {
        out.push(...extractFencedCodeEntries(rawReply, { commandsOnly: true }));
      }
    }

    // Code blocks & code-writing tool calls
    if (wantCode) {
      if (rawReply) out.push(...extractFencedCodeEntries(rawReply, { commandsOnly: false }));
      for (const tc of tcs) {
        if (SKIP_UI_TOOLS.has(tc?.name || '')) continue;
        out.push(...extractCodeEntriesFromToolCall(tc));
      }
      return out;
    }

    if (wantAll || wantQa) {
      if (rawReply) {
        out.push({ role: 'Assistant', kind: 'dialogue', meta: 'assistant', text: rawReply, copyText: rawReply });
      }
    }

    if (wantAll || wantTools) {
      for (const tc of tcs) {
        if (SKIP_UI_TOOLS.has(tc?.name || '')) continue;
        if (wantAll) {
          const base = normalizeToolBaseName(tc?.name);
          if (base === 'run_command' || base === 'boost_run_checks') continue;
        }
        const formatted = formatToolCall(tc, 400);
        out.push({
          role: `ToolCall:${tc?.name || 'tool'}`,
          kind: 'tool',
          meta: String(tc?.name || 'tool'),
          text: formatted,
          copyText: formatted,
        });
      }
    }
    return out;
  }

  if (stype === 'GENERIC') {
    if (wantAll || wantTools) {
      const cleaned = stripGenericBoilerplate(step.content);
      if (cleaned && cleaned !== 'OK') {
        out.push({ role: 'ToolResult', kind: 'tool', meta: 'tool_result', text: cleaned, copyText: cleaned });
      }
    }
  }
  return out;
}

function makeSnippet(text, matchIndex, matchLen, ctx = 90) {
  const lo = Math.max(0, matchIndex - ctx);
  const hi = Math.min(text.length, matchIndex + matchLen + ctx);
  const pre = lo > 0 ? '...' : '';
  const suf = hi < text.length ? '...' : '';
  const before = text.slice(lo, matchIndex).replace(/\s+/g, ' ');
  const hit = text.slice(matchIndex, matchIndex + matchLen).replace(/\s+/g, ' ');
  const after = text.slice(matchIndex + matchLen, hi).replace(/\s+/g, ' ');
  return `${pre}${before}«${hit}»${after}${suf}`;
}

function makeMultilinePreview(text, matchIndex = 0, maxChars = 600) {
  const raw = String(text || '').replace(/\r\n/g, '\n').trim();
  if (raw.length <= maxChars) return raw;
  const start = Math.max(0, matchIndex - Math.floor(maxChars * 0.35));
  let slice = raw.slice(start, start + maxChars);
  if (start > 0) {
    const nl = slice.indexOf('\n');
    if (nl > 0 && nl < 80) slice = slice.slice(nl + 1);
    slice = `...\n${slice}`;
  }
  if (start + maxChars < raw.length) {
    slice = `${slice.trimEnd()}\n...`;
  }
  return slice;
}

function parseStepTimestampMs(step) {
  if (typeof step?.created_at_ms === 'number' && Number.isFinite(step.created_at_ms)) {
    return step.created_at_ms;
  }
  if (typeof step?.created_at === 'string' && step.created_at) {
    const t = Date.parse(step.created_at);
    if (Number.isFinite(t)) return t;
  }
  return 0;
}

export async function searchLocalSessions({
  appDataDir,
  summariesDbPath = '',
  query = '',
  target = '',
  regex = false,
  caseSensitive = false,
  scope = 'all',
  sinceCheckpoint = false,
  maxPerConv = 4,
  maxTotalHits = 120,
  limit = 15,
  convMetaMap = null,
} = {}) {
  const q = String(query || '').trim();
  const normalizedScope = ['all', 'qa', 'summary', 'tools', 'commands', 'code'].includes(scope) ? scope : 'all';
  const allowBrowseEmpty = normalizedScope === 'commands' || normalizedScope === 'code';
  if (!q && !allowBrowseEmpty) {
    return { ok: false, error: 'query 不能为空' };
  }

  let pat = null;
  if (q) {
    try {
      const src = regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      pat = new RegExp(src, caseSensitive ? '' : 'i');
    } catch (err) {
      return { ok: false, error: `无效正则: ${err?.message || err}` };
    }
  }

  const baseDir = resolveAppDataDir(appDataDir);
  let targets = [];
  if (target && String(target).trim()) {
    const resolved = await resolveSessionTarget({ appDataDir: baseDir, summariesDbPath, target });
    if (!resolved.ok) return resolved;
    const ext = convMetaMap instanceof Map ? convMetaMap.get(resolved.id) : null;
    targets = [{ id: resolved.id, title: ext?.title || resolved.title, workspace: ext?.workspace || '' }];
  } else {
    const listed = await listLocalSessions({ appDataDir: baseDir, summariesDbPath, limit });
    targets = listed.sessions.map((s) => {
      const ext = convMetaMap instanceof Map ? convMetaMap.get(s.id) : null;
      return {
        id: s.id,
        title: ext?.title || s.title,
        workspace: ext?.workspace || '',
      };
    });
  }

  const hits = [];
  const capPerConv = Math.max(1, Math.min(20, Number(maxPerConv) || 4));
  const totalCap = Math.max(10, Math.min(200, Number(maxTotalHits) || 120));
  let matchedConvs = 0;
  let searchedConvs = 0;

  for (const item of targets) {
    if (hits.length >= totalCap) break;
    const { compactPath, fullPath } = getTranscriptPaths(baseDir, item.id);
    if (!fsSync.existsSync(compactPath) && !fsSync.existsSync(fullPath)) continue;
    searchedConvs += 1;
    let loaded;
    try {
      loaded = await loadActiveTranscript(compactPath, fullPath, { useFullDirectly: true });
    } catch {
      continue;
    }
    const active = loaded.activeSteps;
    let lastCpIdx = -1;
    for (let i = active.length - 1; i >= 0; i -= 1) {
      if (active[i]?.type === 'CHECKPOINT') {
        lastCpIdx = i;
        break;
      }
    }
    const startIdx = sinceCheckpoint && lastCpIdx !== -1 ? lastCpIdx : 0;
    const convHits = [];
    const seenDedupe = new Set();

    for (let i = active.length - 1; i >= startIdx; i -= 1) {
      if (convHits.length >= capPerConv || hits.length + convHits.length >= totalCap) break;
      const step = active[i];
      const stepTs = parseStepTimestampMs(step);
      for (const entry of iterSearchableEntries(step, normalizedScope)) {
        let matchIndex = 0;
        let matchLen = 0;
        let matchText = '';
        if (pat) {
          const m = pat.exec(entry.text);
          if (!m) continue;
          matchIndex = m.index;
          matchLen = m[0].length;
          matchText = m[0];
        }
        const dedupeKey = `${entry.kind}:${entry.copyText.slice(0, 140)}`;
        if (seenDedupe.has(dedupeKey)) continue;
        seenDedupe.add(dedupeKey);

        convHits.push({
          id: item.id,
          shortId: item.id.slice(0, 8),
          title: item.title,
          workspace: item.workspace || '',
          line: step._line || 0,
          stepIndex: Number(step.step_index || 0),
          createdAtMs: stepTs,
          role: entry.role,
          kind: entry.kind,
          meta: entry.meta || '',
          matchText,
          snippet: pat
            ? makeSnippet(entry.text, matchIndex, matchLen)
            : entry.text.replace(/\s+/g, ' ').slice(0, 200),
          preview: makeMultilinePreview(entry.text, matchIndex, entry.kind === 'command' ? 400 : 600),
          copyText: entry.copyText.slice(0, 4000),
        });
        if (convHits.length >= capPerConv || hits.length + convHits.length >= totalCap) break;
      }
    }
    if (convHits.length > 0) {
      matchedConvs += 1;
      hits.push(...convHits);
    }
  }

  const lines = [
    q
      ? `跨会话搜索 "${q}"（检索 ${searchedConvs} 个会话，命中 ${matchedConvs} 个 / ${hits.length} 条）：`
      : `最近${normalizedScope === 'commands' ? '历史命令' : '代码块'}（检索 ${searchedConvs} 个会话，共 ${hits.length} 条）：`,
  ];
  let lastId = '';
  for (const h of hits) {
    if (h.id !== lastId) {
      lines.push(`\n[${h.id}] ${h.title}`);
      lastId = h.id;
    }
    lines.push(`  - (L${h.line} ${h.role}) ${h.snippet}`);
  }
  if (hits.length === 0) lines.push('（无匹配记录）');

  return {
    ok: true,
    query: q,
    scope: normalizedScope,
    searchedConversations: searchedConvs,
    matchedConversations: matchedConvs,
    totalHits: hits.length,
    hits,
    text: truncateHeadTailUtf8(lines.join('\n'), DEFAULT_MAX_BYTES, 'bytes (inline cap)'),
  };
}

/**
 * Unified MCP tool handler for `boost_read_session`.
 */
export async function runReadSessionTool(args = {}, { paths } = {}) {
  const appDataDir = paths?.appDataDir;
  const summariesDbPath = paths?.summariesDbPath || '';
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const target = typeof args.target === 'string' ? args.target.trim() : '';

  if (query) {
    return searchLocalSessions({
      appDataDir,
      summariesDbPath,
      query,
      target,
      regex: Boolean(args.regex),
      caseSensitive: Boolean(args.caseSensitive),
      scope: ['all', 'qa', 'summary', 'tools', 'commands', 'code'].includes(args.scope) ? args.scope : 'all',
      sinceCheckpoint: Boolean(args.sinceCheckpoint),
      limit: args.limit,
    });
  }

  if (!target) {
    return listLocalSessions({
      appDataDir,
      summariesDbPath,
      limit: args.limit,
    });
  }

  return buildSessionDigest({
    appDataDir,
    summariesDbPath,
    target,
    mode: args.mode === 'qa' ? 'qa' : 'compact',
    maxToolChars: args.maxToolChars,
    maxChars: args.maxChars,
    maxBytes: args.maxBytes,
    preTurns: args.preTurns,
    full: Boolean(args.full),
    preserve: args.preserve,
    dropTopics: args.dropTopics,
    currentConvId: process.env.ANTIGRAVITY_CONVERSATION_ID || '',
  });
}

export function readSessionHandoffStatus({ eventsFile, hooksFile, enabled = false } = {}) {
  let hookEnabledInFile = false;
  if (hooksFile && fsSync.existsSync(hooksFile)) {
    try {
      const parsedHooks = JSON.parse(fsSync.readFileSync(hooksFile, 'utf8'));
      const entry = parsedHooks?.['agy-session-handoff'];
      hookEnabledInFile = Boolean(entry && entry.enabled !== false);
    } catch {
      hookEnabledInFile = false;
    }
  }
  let hintCount = 0;
  let recent = [];
  let updatedAtMs = 0;
  if (eventsFile && fsSync.existsSync(eventsFile)) {
    try {
      const parsed = JSON.parse(fsSync.readFileSync(eventsFile, 'utf8'));
      hintCount = Math.max(0, Number(parsed?.hintCount) || 0);
      updatedAtMs = Math.max(0, Number(parsed?.updatedAtMs) || 0);
      if (Array.isArray(parsed?.recent)) recent = parsed.recent.slice(0, 10);
    } catch {
      // ignore
    }
  }
  return {
    ok: true,
    enabled: Boolean(enabled),
    hookEnabledInFile,
    hintCount,
    updatedAtMs,
    recent,
  };
}
