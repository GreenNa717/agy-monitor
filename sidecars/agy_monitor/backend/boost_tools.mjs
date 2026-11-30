/**
 * Zero-dependency Boost tools engine for AGY Console ("增强" Tab):
 * 1. batchOps        - Batched multi-query search, atomic multi-file edits (+ verify), concurrent checks
 * 2. ttftBoost       - Local image WebP/JPEG downscaling & compression to cut Gemini TTFT
 * 3. auditSaver      - Read-only Stage 1/2/3 safety-review telemetry & 4x custom-agent risk monitor
 * 4. quotaAutoResume - Single-account quota reset auto-resume watcher (zero-ban-risk)
 * 5. codeDiscipline  - Pure-rule engineering discipline (read-before-edit, evidence-backed, anti-overdefense)
 * 6. nativeFastIo    - Pure-rule native read/search batching for fewer turns & less review waiting
 * 7. dangerGuard     - Local PreToolUse destructive command & secret exfiltration guard
 * 8. sessionHandoff  - Local cleaned conversation digest MCP + UUID mention PreInvocation auto-hint
 *
 * All features default to OFF (zero overhead until explicitly enabled by the user).
 */

import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const BOOST_KEYS = Object.freeze([
  'batchOps',
  'ttftBoost',
  'auditSaver',
  'quotaAutoResume',
  'codeDiscipline',
  'nativeFastIo',
  'dangerGuard',
  'sessionHandoff',
]);

export const DEFAULT_BOOST_CONFIG = Object.freeze({
  batchOps: false,
  ttftBoost: false,
  auditSaver: false,
  quotaAutoResume: false,
  codeDiscipline: false,
  nativeFastIo: false,
  dangerGuard: false,
  sessionHandoff: false,
});

export const COMPACT_MAX_BYTES = 8800;
export const GENEROUS_MAX_BYTES = 40000;

export const BOOST_RULES_START = '<!-- AGY-MONITOR-BOOST:START -->';
export const BOOST_RULES_END = '<!-- AGY-MONITOR-BOOST:END -->';

const MAX_SEARCH_QUERIES = 20;
const MAX_EDIT_FILES = 50;
const MAX_CHECK_COMMANDS = 12;
const MAX_WALK_FILES = 3000;
const MAX_FILE_READ_BYTES = 2 * 1024 * 1024;

const IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'out',
  'target',
  'bin',
  'obj',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  'coverage',
]);

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'branch',
  'rev-parse',
  'ls-files',
  'blame',
  'shortlog',
  'describe',
  'tag',
  'remote',
]);

const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export function normalizeBoostConfig(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_BOOST_CONFIG };
  }
  return {
    batchOps: raw.batchOps === true,
    ttftBoost: raw.ttftBoost === true,
    auditSaver: raw.auditSaver === true,
    quotaAutoResume: raw.quotaAutoResume === true,
    codeDiscipline: raw.codeDiscipline === true,
    nativeFastIo: raw.nativeFastIo === true,
    dangerGuard: raw.dangerGuard === true,
    sessionHandoff: raw.sessionHandoff === true,
  };
}

export function hasAnyBoostEnabled(boost) {
  const b = normalizeBoostConfig(boost);
  return BOOST_KEYS.some((k) => b[k] === true);
}

export function hasAnyBoostRuleEnabled(boost) {
  const b = normalizeBoostConfig(boost);
  return b.batchOps || b.ttftBoost || b.auditSaver || b.codeDiscipline || b.nativeFastIo || b.sessionHandoff;
}

/**
 * Strip ANSI escape codes, normalize spinner CR frames, collapse blank lines,
 * and strictly enforce a UTF-8 byte budget using Head-Tail folding.
 */
export function stripAnsiAndNoise(rawText) {
  const text = String(rawText ?? '')
    .replace(ANSI_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/[^\n]*\r(?!\n)/g, '')
    .replace(/\n{3,}/g, '\n\n');
  return text.trimEnd();
}

function sliceUtf8Head(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

function sliceUtf8Tail(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString('utf8');
}

export function compactTextOutput(rawText, { maxBytes = COMPACT_MAX_BYTES } = {}) {
  const limit = Math.max(256, Math.floor(Number(maxBytes) || COMPACT_MAX_BYTES));
  const cleaned = stripAnsiAndNoise(rawText);
  const totalBytes = Buffer.byteLength(cleaned, 'utf8');
  if (totalBytes <= limit) {
    return { text: cleaned, truncated: false, originalBytes: totalBytes, outputBytes: totalBytes };
  }

  const markerEstimate = 96;
  const budget = Math.max(128, limit - markerEstimate);
  const headBudget = Math.floor(budget * 0.48);
  const tailBudget = Math.max(64, budget - headBudget);

  let head = sliceUtf8Head(cleaned, headBudget);
  const lastNl = head.lastIndexOf('\n');
  if (lastNl > Math.floor(head.length * 0.5)) {
    head = head.slice(0, lastNl);
  }

  let tail = sliceUtf8Tail(cleaned, tailBudget);
  const firstNl = tail.indexOf('\n');
  if (firstNl >= 0 && firstNl < Math.floor(tail.length * 0.4)) {
    tail = tail.slice(firstNl + 1);
  }

  const keptBytes = Buffer.byteLength(head, 'utf8') + Buffer.byteLength(tail, 'utf8');
  const omittedBytes = Math.max(1, totalBytes - keptBytes);
  const marker = `\n... [已折叠 ${omittedBytes} 字节，仅保留首尾关键信息] ...\n`;
  let combined = `${head}${marker}${tail}`;
  if (Buffer.byteLength(combined, 'utf8') > limit) {
    const tightHead = sliceUtf8Head(head, Math.max(48, Math.floor((limit - Buffer.byteLength(marker, 'utf8')) * 0.48)));
    const tightTail = sliceUtf8Tail(tail, Math.max(48, limit - Buffer.byteLength(marker, 'utf8') - Buffer.byteLength(tightHead, 'utf8')));
    combined = `${tightHead}${marker}${tightTail}`;
  }

  return {
    text: combined,
    truncated: true,
    originalBytes: totalBytes,
    outputBytes: Buffer.byteLength(combined, 'utf8'),
  };
}

function resolveSafePath(cwd, targetPath) {
  const baseDir = path.resolve(cwd || process.cwd());
  if (!targetPath || typeof targetPath !== 'string') return baseDir;
  const resolved = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(baseDir, targetPath);
  return resolved;
}

function globToRegex(pattern) {
  let pat = String(pattern || '').trim().replace(/\\/g, '/');
  if (!pat) return /.*/i;
  if (!/[*?[\]{}]/.test(pat)) {
    const escaped = pat.replace(/[.+^$|()\\]/g, '\\$&');
    return new RegExp(escaped, 'i');
  }
  let out = '^';
  for (let i = 0; i < pat.length; i += 1) {
    const ch = pat[i];
    if (ch === '*') {
      if (pat[i + 1] === '*') {
        out += '.*';
        i += 1;
        if (pat[i + 1] === '/') i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('.+^$|()\\'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  try {
    return new RegExp(out, 'i');
  } catch {
    return /.*/i;
  }
}

async function walkFiles(rootDir, { maxFiles = MAX_WALK_FILES } = {}) {
  const files = [];
  const queue = [rootDir];
  while (queue.length > 0 && files.length < maxFiles) {
    const cur = queue.shift();
    let entries;
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (files.length >= maxFiles) break;
      if (ent.name.startsWith('.') && ent.name !== '.github' && ent.name !== '.env.example') {
        if (ent.isDirectory()) continue;
      }
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (!IGNORE_DIRS.has(ent.name)) queue.push(full);
      } else if (ent.isFile()) {
        files.push(full);
      }
    }
  }
  return files;
}

function execFileSimple(cmd, args, { cwd, timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: err ? err.message : '',
        });
      },
    );
  });
}

function runShellCommand(command, { cwd, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const start = Date.now();
    const isWin = process.platform === 'win32';
    const child = spawn(
      isWin ? 'powershell.exe' : '/bin/sh',
      isWin ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-lc', command],
      { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const outChunks = [];
    const errChunks = [];
    let totalBytes = 0;
    const capBytes = 1024 * 1024;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, Math.max(1000, Math.min(120000, timeoutMs)));

    child.stdout?.on('data', (d) => {
      if (totalBytes < capBytes) {
        outChunks.push(d);
        totalBytes += d.length;
      }
    });
    child.stderr?.on('data', (d) => {
      if (totalBytes < capBytes) {
        errChunks.push(d);
        totalBytes += d.length;
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        exitCode: 1,
        timedOut,
        durationMs: Date.now() - start,
        output: err?.message || 'spawn failed',
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      const combined = [stdout, stderr].filter(Boolean).join(stdout && stderr ? '\n' : '');
      resolve({
        ok: !timedOut && code === 0,
        exitCode: timedOut ? 124 : Number(code ?? 1),
        timedOut,
        durationMs: Date.now() - start,
        output: combined,
      });
    });
  });
}

function tokenizeSimpleArgs(str) {
  const args = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(str || ''))) !== null) {
    args.push(m[1] ?? m[2] ?? m[3]);
  }
  return args;
}

/**
 * 1A. Batched heterogeneous search (text / regex / glob / read-only git).
 */
export async function runBatchSearch({ queries = [], cwd = process.cwd(), compact = false } = {}) {
  const list = Array.isArray(queries) ? queries.slice(0, MAX_SEARCH_QUERIES) : [];
  if (list.length === 0) {
    return { ok: false, error: 'queries 数组不能为空' };
  }
  const baseCwd = path.resolve(cwd || process.cwd());
  const maxBytes = compact ? COMPACT_MAX_BYTES : GENEROUS_MAX_BYTES;
  const fileCache = new Map();

  const getFilesForDir = async (dir) => {
    if (!fileCache.has(dir)) {
      fileCache.set(dir, await walkFiles(dir));
    }
    return fileCache.get(dir);
  };

  const results = await Promise.all(
    list.map(async (q, idx) => {
      const type = String(q?.type || 'text').toLowerCase();
      const pattern = String(q?.pattern || '').trim();
      const targetDir = resolveSafePath(baseCwd, q?.path || '');
      const limit = Math.max(1, Math.min(50, Number(q?.maxResults) || 20));
      const globRe = q?.glob ? globToRegex(q.glob) : null;

      if (!pattern) {
        return { index: idx, type, ok: false, error: 'pattern 不能为空' };
      }

      if (type === 'git') {
        const tokens = tokenizeSimpleArgs(pattern);
        const sub = (tokens[0] || '').toLowerCase();
        if (!ALLOWED_GIT_SUBCOMMANDS.has(sub)) {
          return { index: idx, type, pattern, ok: false, error: `只允许只读 git 子命令，已拒绝: ${sub || '(empty)'}` };
        }
        const r = await execFileSimple('git', tokens, { cwd: targetDir, timeoutMs: 12000 });
        return {
          index: idx,
          type,
          pattern,
          ok: r.ok,
          output: stripAnsiAndNoise(r.stdout || r.stderr),
        };
      }

      const files = await getFilesForDir(targetDir);

      if (type === 'glob' || type === 'fuzzy') {
        const re =
          type === 'fuzzy'
            ? new RegExp(
                pattern
                  .split(/\s+/)
                  .filter(Boolean)
                  .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
                  .join('.*'),
                'i',
              )
            : globToRegex(pattern);
        const matched = [];
        for (const f of files) {
          const rel = path.relative(targetDir, f).replace(/\\/g, '/');
          if (re.test(rel) || re.test(path.basename(rel))) {
            matched.push(rel);
            if (matched.length >= limit) break;
          }
        }
        return { index: idx, type, pattern, ok: true, count: matched.length, matches: matched };
      }

      let matcher;
      if (type === 'regex') {
        try {
          matcher = new RegExp(pattern, q?.caseSensitive ? '' : 'i');
        } catch (err) {
          return { index: idx, type, pattern, ok: false, error: `无效正则: ${err?.message || err}` };
        }
      } else {
        const needle = q?.caseSensitive ? pattern : pattern.toLowerCase();
        matcher = {
          test: (line) => (q?.caseSensitive ? line.includes(needle) : line.toLowerCase().includes(needle)),
        };
      }

      const hits = [];
      const filesOnly = q?.outputMode === 'files_with_matches';
      for (const f of files) {
        if (hits.length >= limit) break;
        const rel = path.relative(targetDir, f).replace(/\\/g, '/');
        if (globRe && !globRe.test(rel) && !globRe.test(path.basename(rel))) continue;
        let stat;
        try {
          stat = await fs.stat(f);
        } catch {
          continue;
        }
        if (stat.size > MAX_FILE_READ_BYTES) continue;
        let content;
        try {
          content = await fs.readFile(f, 'utf8');
        } catch {
          continue;
        }
        if (content.includes('\x00')) continue;
        const lines = content.split(/\r?\n/);
        for (let ln = 0; ln < lines.length; ln += 1) {
          if (matcher.test(lines[ln])) {
            if (filesOnly) {
              hits.push(rel);
              break;
            }
            hits.push(`${rel}:${ln + 1}: ${lines[ln].trim().slice(0, 180)}`);
            if (hits.length >= limit) break;
          }
        }
      }
      return { index: idx, type, pattern, ok: true, count: hits.length, matches: hits };
    }),
  );

  const lines = [];
  for (const r of results) {
    lines.push(`[#${r.index + 1} ${r.type} "${r.pattern || ''}"] ${r.ok ? 'OK' : `ERR: ${r.error}`}`);
    if (Array.isArray(r.matches)) {
      if (r.matches.length === 0) lines.push('  (无匹配)');
      else r.matches.forEach((m) => lines.push(`  ${m}`));
    } else if (r.output) {
      lines.push(r.output);
    }
  }

  const folded = compactTextOutput(lines.join('\n'), { maxBytes });
  return {
    ok: true,
    queryCount: list.length,
    compact,
    truncated: folded.truncated,
    outputBytes: folded.outputBytes,
    text: folded.text,
  };
}

/**
 * 1B. Atomic multi-file multi-hunk edits with optional inline verification command.
 */
export async function runApplyEdits({
  edits = [],
  cwd = process.cwd(),
  dryRun = false,
  verify = '',
  compact = false,
} = {}) {
  const list = Array.isArray(edits) ? edits.slice(0, MAX_EDIT_FILES) : [];
  if (list.length === 0) {
    return { ok: false, error: 'edits 数组不能为空' };
  }

  const baseCwd = path.resolve(cwd || process.cwd());
  const maxBytes = compact ? COMPACT_MAX_BYTES : GENEROUS_MAX_BYTES;
  const staged = [];
  const errors = [];

  for (let idx = 0; idx < list.length; idx += 1) {
    const item = list[idx];
    const relOrAbs = String(item?.path || '').trim();
    if (!relOrAbs) {
      errors.push(`#${idx + 1}: path 不能为空`);
      continue;
    }
    const fullPath = resolveSafePath(baseCwd, relOrAbs);

    if (typeof item.content === 'string' && item.create) {
      staged.push({ fullPath, relPath: path.relative(baseCwd, fullPath) || relOrAbs, nextContent: item.content, created: true, hunksApplied: 1 });
      continue;
    }

    let raw;
    try {
      raw = await fs.readFile(fullPath, 'utf8');
    } catch (err) {
      errors.push(`${relOrAbs}: 读取失败 (${err?.code || err?.message})`);
      continue;
    }

    const usesCrlf = raw.includes('\r\n');
    let text = raw.replace(/\r\n/g, '\n');
    const hunks = Array.isArray(item.hunks) ? item.hunks : [];
    if (hunks.length === 0) {
      errors.push(`${relOrAbs}: hunks 不能为空`);
      continue;
    }

    let fileFailed = false;
    for (let hi = 0; hi < hunks.length; hi += 1) {
      const h = hunks[hi];
      const target = String(h?.target ?? '').replace(/\r\n/g, '\n');
      const replacement = String(h?.replacement ?? '').replace(/\r\n/g, '\n');
      if (!target) {
        errors.push(`${relOrAbs} hunk #${hi + 1}: target 不能为空`);
        fileFailed = true;
        break;
      }

      if (h?.replaceAll) {
        if (!text.includes(target)) {
          errors.push(`${relOrAbs} hunk #${hi + 1}: 未找到匹配文本`);
          fileFailed = true;
          break;
        }
        text = text.split(target).join(replacement);
        continue;
      }

      let searchStart = 0;
      let searchEnd = text.length;
      if (Number.isInteger(h?.startLine) && h.startLine > 1) {
        const lines = text.split('\n');
        searchStart = lines.slice(0, h.startLine - 1).join('\n').length + (h.startLine > 1 ? 1 : 0);
      }
      if (Number.isInteger(h?.endLine) && h.endLine > 0) {
        const lines = text.split('\n');
        searchEnd = lines.slice(0, h.endLine).join('\n').length;
      }

      const slice = text.slice(searchStart, searchEnd);
      const pos = slice.indexOf(target);
      if (pos === -1) {
        errors.push(`${relOrAbs} hunk #${hi + 1}: 未找到匹配文本`);
        fileFailed = true;
        break;
      }
      const absPos = searchStart + pos;
      text = text.slice(0, absPos) + replacement + text.slice(absPos + target.length);
    }

    if (!fileFailed) {
      staged.push({
        fullPath,
        relPath: path.relative(baseCwd, fullPath) || relOrAbs,
        nextContent: usesCrlf ? text.replace(/\n/g, '\r\n') : text,
        created: false,
        hunksApplied: hunks.length,
      });
    }
  }

  // Atomic guarantee: if any file failed validation, touch 0 files on disk
  if (errors.length > 0) {
    const foldedErr = compactTextOutput(`原子校验失败（0 个文件被修改）：\n${errors.join('\n')}`, { maxBytes });
    return { ok: false, filesModified: 0, errors, text: foldedErr.text };
  }

  if (!dryRun) {
    for (const s of staged) {
      await fs.mkdir(path.dirname(s.fullPath), { recursive: true });
      await fs.writeFile(s.fullPath, s.nextContent, 'utf8');
    }
  }

  const summaryLines = staged.map(
    (s) => `${dryRun ? '[dryRun] ' : ''}${s.created ? 'CREATE' : 'EDIT'} ${s.relPath} (${s.hunksApplied} hunk${s.hunksApplied > 1 ? 's' : ''})`,
  );

  let verifyResult = null;
  if (!dryRun && typeof verify === 'string' && verify.trim()) {
    verifyResult = await runShellCommand(verify.trim(), { cwd: baseCwd, timeoutMs: 60000 });
    summaryLines.push(
      `[verify] ${verifyResult.ok ? 'PASS' : `FAIL (exit ${verifyResult.exitCode})`} (${verifyResult.durationMs}ms)`,
    );
    if (!verifyResult.ok || !compact) {
      if (verifyResult.output) summaryLines.push(verifyResult.output);
    }
  }

  const folded = compactTextOutput(summaryLines.join('\n'), { maxBytes });
  return {
    ok: !verifyResult || verifyResult.ok,
    dryRun: Boolean(dryRun),
    filesModified: dryRun ? 0 : staged.length,
    truncated: folded.truncated,
    outputBytes: folded.outputBytes,
    text: folded.text,
  };
}

/**
 * 1C. Concurrent shell checks with bounded pool and Head-Tail error folding.
 */
export async function runChecks({
  commands = [],
  cwd = process.cwd(),
  concurrency = 4,
  timeoutSec = 45,
  compact = false,
} = {}) {
  const list = Array.isArray(commands)
    ? commands
        .slice(0, MAX_CHECK_COMMANDS)
        .map((c, idx) =>
          typeof c === 'string'
            ? { label: `cmd#${idx + 1}`, command: c.trim() }
            : { label: String(c?.label || `cmd#${idx + 1}`), command: String(c?.command || '').trim() },
        )
        .filter((c) => c.command)
    : [];

  if (list.length === 0) {
    return { ok: false, error: 'commands 数组不能为空' };
  }

  const baseCwd = path.resolve(cwd || process.cwd());
  const poolSize = Math.max(1, Math.min(6, Number(concurrency) || 4));
  const timeoutMs = Math.max(1000, Math.min(120000, (Number(timeoutSec) || 45) * 1000));
  const maxBytes = compact ? COMPACT_MAX_BYTES : GENEROUS_MAX_BYTES;

  const outcomes = new Array(list.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < list.length) {
      const idx = cursor;
      cursor += 1;
      const item = list[idx];
      const res = await runShellCommand(item.command, { cwd: baseCwd, timeoutMs });
      outcomes[idx] = { ...item, ...res };
    }
  };

  await Promise.all(Array.from({ length: Math.min(poolSize, list.length) }, () => worker()));

  const allOk = outcomes.every((o) => o.ok);
  const lines = [];
  for (const o of outcomes) {
    const status = o.ok ? 'PASS' : o.timedOut ? 'TIMEOUT' : `FAIL(exit ${o.exitCode})`;
    lines.push(`[${o.label}] ${status} (${o.durationMs}ms) — ${o.command}`);
    if (!o.ok || !compact) {
      if (o.output) lines.push(stripAnsiAndNoise(o.output));
    }
  }

  const folded = compactTextOutput(lines.join('\n'), { maxBytes });
  return {
    ok: allOk,
    passed: outcomes.filter((o) => o.ok).length,
    failed: outcomes.filter((o) => !o.ok).length,
    compact,
    truncated: folded.truncated,
    outputBytes: folded.outputBytes,
    text: folded.text,
  };
}

/**
 * Build a compact managed rules block appended to rules/AGENTS.md only for enabled boost features.
 * Returns empty string when all features are OFF (+0 tokens).
 */
export function buildBoostRulesBlock(rawBoost) {
  const boost = normalizeBoostConfig(rawBoost);
  if (!hasAnyBoostRuleEnabled(boost)) return '';

  const lines = [
    BOOST_RULES_START,
    '## AGY 增强加速规则（用户已按需启用）',
  ];
  if (boost.batchOps) {
    lines.push(
      '- **打包合并做**：需要执行多处检索、多文件关联修改或多项检查时，优先使用 `boost_mcp` 批量工具合并为单次调用：`boost_batch_search({ queries })`（支持 text/regex/glob/fuzzy/只读 git）、`boost_apply_edits({ edits, verify })`（原子多文件编辑并可顺带校验）、`boost_run_checks({ commands })`（并发运行检查）。',
    );
  }
  if (boost.ttftBoost) {
    lines.push(
      '- **首字优化**：读取本地图片或截图时，优先使用 `boost_read_image({ paths })`（自动缩至 ≤1280px 并转为轻量 WebP/JPEG），避免用 `read_file` 直接把 MB 级原图塞进上下文拖慢后续每轮首字速度；多图排查完成后若继续长对话，提醒用户可按需执行 `/compact` 清掉历史图片。',
    );
  }
  if (boost.auditSaver) {
    lines.push(
      '- **防审省额度**：顺应官方白名单减少后台重复审查与静默扣额——读常规文件（含按行号局部精读）直接用原生 `read_file`（免审直放）；多文件改动尽量合并以减少零碎 `edit_file`；命令优先执行单条无 `&&`/`;`/`|` 的 script（如 `npm test`），避免用 shell 直接改写或回退 `rules/AGENTS.md` 等高敏路径；查询审查消耗或 4× 代理风险请调用 `boost_audit_status`（勿用 shell 扫描内部日志）。',
    );
  }
  if (boost.codeDiscipline) {
    lines.push(
      '- **工程纪律（先读后改 · 实证交付 · 反过度防御）**：改动文件前先读真实源码，禁止凭记忆盲改；严禁为局部改动堆砌未被要求的抽象层、冗余兜底、过度校验或假数据；声称完成前须给出真实运行/测试结果，未验证项如实说明。',
    );
  }
  if (boost.nativeFastIo) {
    lines.push(
      '- **原生少回合提速**：尽量在同一回合并行发起互不依赖的只读查询与文件读取，避免拆成多轮往返；中等文件直接一次读够目标区间，少反复小段试探；同一文件邻近修改合并处理，结论直给重点不铺垫废话。',
    );
  }
  if (boost.sessionHandoff) {
    lines.push(
      '- **跨窗接力**：用户提及历史会话 ID/交接旧进度或需检索过往对话结论时，优先调用 `boost_read_session({ target / query })` 直接拉取清洗后的摘要与近期增量（自动去思考与废分支），避免手动翻原始 transcript 大日志。',
    );
  }
  lines.push(BOOST_RULES_END);
  return lines.join('\n');
}

const MAX_TTFT_IMAGE_INPUT_BYTES = 30 * 1024 * 1024;
const MAX_TTFT_IMAGE_INLINE_BYTES = 1500 * 1024;
const MAX_TTFT_IMAGE_DIM = 16384;
const MAX_TTFT_IMAGE_PIXELS = 80_000_000;
const MAX_TTFT_IMAGES_PER_CALL = 6;
const TTFT_IMAGE_CACHE_MAX_FILES = 64;

export function inspectRasterImageHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf.length >= 24) {
    return { mime: 'image/png', ext: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP' &&
    buf.length >= 25
  ) {
    const chunk = buf.subarray(12, 16).toString('ascii');
    let width = 0;
    let height = 0;
    if (chunk === 'VP8X' && buf.length >= 30) {
      width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    } else if (chunk === 'VP8 ' && buf.length >= 30) {
      width = buf.readUInt16LE(26) & 0x3fff;
      height = buf.readUInt16LE(28) & 0x3fff;
    } else if (chunk === 'VP8L' && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      width = (bits & 0x3fff) + 1;
      height = ((bits >> 14) & 0x3fff) + 1;
    }
    return { mime: 'image/webp', ext: 'webp', width, height };
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let width = 0;
    let height = 0;
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) {
        off += 1;
        continue;
      }
      const marker = buf[off + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        height = buf.readUInt16BE(off + 5);
        width = buf.readUInt16BE(off + 7);
        break;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = buf.readUInt16BE(off + 2);
      if (segLen < 2) break;
      off += 2 + segLen;
    }
    return { mime: 'image/jpeg', ext: 'jpg', width, height };
  }
  // GIF
  const gifSig = buf.subarray(0, 6).toString('ascii');
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return { mime: 'image/gif', ext: 'gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // BMP
  if (buf[0] === 0x42 && buf[1] === 0x4d && buf.length >= 26) {
    return {
      mime: 'image/bmp',
      ext: 'bmp',
      width: Math.abs(buf.readInt32LE(18)),
      height: Math.abs(buf.readInt32LE(22)),
    };
  }
  return null;
}

function execFilePromise(cmd, args, { timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(
        cmd,
        args,
        { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), err });
        },
      );
    } catch (err) {
      resolve({ ok: false, stdout: '', stderr: '', err });
    }
  });
}

async function pruneImageOptCache(cacheDir) {
  try {
    const entries = await fs.readdir(cacheDir, { withFileTypes: true });
    const files = [];
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const fp = path.join(cacheDir, ent.name);
      const st = await fs.stat(fp).catch(() => null);
      if (st) files.push({ fp, mtimeMs: st.mtimeMs });
    }
    if (files.length <= TTFT_IMAGE_CACHE_MAX_FILES) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const toRemove = files.slice(0, files.length - Math.floor(TTFT_IMAGE_CACHE_MAX_FILES * 0.75));
    await Promise.all(toRemove.map((f) => fs.rm(f.fp, { force: true }).catch(() => {})));
  } catch {
    // non-fatal cache prune
  }
}

async function transcodeSingleImage({ inputPath, outputBasePath, targetW, targetH, maxEdge, quality, preferFormat }) {
  const wantWebp = preferFormat !== 'jpeg';
  const webpOut = `${outputBasePath}.webp`;
  const jpgOut = `${outputBasePath}.jpg`;

  const verifyOut = async (filePath, engine, mime) => {
    const st = await fs.stat(filePath).catch(() => null);
    if (!st || !st.isFile() || st.size <= 32) {
      await fs.rm(filePath, { force: true }).catch(() => {});
      return null;
    }
    return { outPath: filePath, engine, mime, size: st.size };
  };

  if (wantWebp) {
    // Engine 1: cwebp (native libwebp CLI)
    const cwebpArgs = ['-quiet', '-q', String(quality)];
    if (targetW > 0 && targetH > 0) {
      cwebpArgs.push('-resize', String(targetW), String(targetH));
    }
    cwebpArgs.push(inputPath, '-o', webpOut);
    const rCwebp = await execFilePromise('cwebp', cwebpArgs, { timeoutMs: 12_000 });
    if (rCwebp.ok) {
      const hit = await verifyOut(webpOut, 'cwebp', 'image/webp');
      if (hit) return hit;
    }

    // Engine 2: ffmpeg libwebp
    const vf = `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease`;
    const rFfmpeg = await execFilePromise(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-i', inputPath, '-frames:v', '1', '-vf', vf, '-c:v', 'libwebp', '-quality', String(quality), webpOut],
      { timeoutMs: 15_000 },
    );
    if (rFfmpeg.ok) {
      const hit = await verifyOut(webpOut, 'ffmpeg', 'image/webp');
      if (hit) return hit;
    }

    // Engine 3: Python + Pillow (auto-falls back to JPEG if libwebp absent in Pillow)
    const pyScript = [
      'import sys',
      'from PIL import Image, features',
      'src, out_webp, out_jpg, max_edge, q = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5])',
      'im = Image.open(src)',
      'im.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS if hasattr(Image, "Resampling") else Image.LANCZOS)',
      'if features.check("webp"):',
      '  if im.mode not in ("RGB", "RGBA"): im = im.convert("RGBA" if "A" in im.getbands() else "RGB")',
      '  im.save(out_webp, "WEBP", quality=q, method=4)',
      '  print("WEBP")',
      'else:',
      '  im = im.convert("RGB")',
      '  im.save(out_jpg, "JPEG", quality=q, optimize=True)',
      '  print("JPEG")',
    ].join('\n');
    for (const pyCmd of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
      const rPy = await execFilePromise(
        pyCmd,
        ['-c', pyScript, inputPath, webpOut, jpgOut, String(maxEdge), String(quality)],
        { timeoutMs: 15_000 },
      );
      if (rPy.ok) {
        const mode = rPy.stdout.trim();
        const hit =
          mode === 'WEBP'
            ? await verifyOut(webpOut, 'pillow-webp', 'image/webp')
            : await verifyOut(jpgOut, 'pillow-jpeg', 'image/jpeg');
        if (hit) return hit;
      }
    }
  } else {
    // Explicit JPEG preference: try ffmpeg first
    const vf = `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease`;
    const qScale = Math.max(2, Math.min(31, Math.round(31 - (quality / 100) * 29)));
    const rFfmpeg = await execFilePromise(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-i', inputPath, '-frames:v', '1', '-vf', vf, '-q:v', String(qScale), jpgOut],
      { timeoutMs: 15_000 },
    );
    if (rFfmpeg.ok) {
      const hit = await verifyOut(jpgOut, 'ffmpeg-jpeg', 'image/jpeg');
      if (hit) return hit;
    }
  }

  // Engine 4: Zero-dependency OS native JPEG fallback (Windows .NET System.Drawing / macOS sips)
  if (process.platform === 'win32') {
    const psCode = `
param($src, $dst, $maxEdge, $qual)
Add-Type -AssemblyName System.Drawing
$img = [System.Drawing.Image]::FromFile($src)
try {
  $w = $img.Width; $h = $img.Height
  $nw = $w; $nh = $h
  if ($w -gt $maxEdge -or $h -gt $maxEdge) {
    if ($w -ge $h) { $nw = $maxEdge; $nh = [Math]::Max(1, [int][Math]::Round($h * $maxEdge / $w)) }
    else { $nh = $maxEdge; $nw = [Math]::Max(1, [int][Math]::Round($w * $maxEdge / $h)) }
  }
  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.Clear([System.Drawing.Color]::White)
      $g.DrawImage($img, 0, 0, $nw, $nh)
    } finally { $g.Dispose() }
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$qual)
    $bmp.Save($dst, $codec, $ep)
  } finally { $bmp.Dispose() }
} finally { $img.Dispose() }
`;
    const rPs = await execFilePromise(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', `& { ${psCode} }`, inputPath, jpgOut, String(maxEdge), String(quality)],
      { timeoutMs: 15_000 },
    );
    if (rPs.ok) {
      const hit = await verifyOut(jpgOut, 'win-dotnet-jpeg', 'image/jpeg');
      if (hit) return hit;
    }
  } else if (process.platform === 'darwin') {
    const rSips = await execFilePromise(
      '/usr/bin/sips',
      ['-Z', String(maxEdge), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), inputPath, '--out', jpgOut],
      { timeoutMs: 15_000 },
    );
    if (rSips.ok) {
      const hit = await verifyOut(jpgOut, 'macos-sips-jpeg', 'image/jpeg');
      if (hit) return hit;
    }
  }

  return null;
}

/**
 * Compress & downscale local raster images (WebP preferred, automatic zero-dependency JPEG fallback)
 * before feeding into Gemini context to drastically cut per-turn inline upload bloat & TTFT.
 */
export async function runOptimizeAndReadImages({
  paths: rawPaths,
  path: singlePath,
  cwd,
  maxEdge = 1280,
  quality = 78,
  format = 'webp',
  inline = true,
  cacheDir = '',
} = {}) {
  const inputList = Array.isArray(rawPaths)
    ? rawPaths
    : typeof singlePath === 'string' && singlePath.trim()
      ? [singlePath.trim()]
      : [];
  const cleanInputs = inputList
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean)
    .slice(0, MAX_TTFT_IMAGES_PER_CALL);

  if (cleanInputs.length === 0) {
    return { ok: false, error: '请至少提供 1 个本地图片路径（paths）', text: '请至少提供 1 个本地图片路径（paths）' };
  }

  const clampedMaxEdge = Math.max(256, Math.min(2048, Math.round(Number(maxEdge) || 1280)));
  const clampedQuality = Math.max(40, Math.min(95, Math.round(Number(quality) || 78)));
  const preferFormat = String(format || 'webp').toLowerCase() === 'jpeg' ? 'jpeg' : 'webp';
  const effectiveCacheDir = cacheDir || path.join(os.tmpdir(), 'agy-ttft-image-cache');
  await fs.mkdir(effectiveCacheDir, { recursive: true }).catch(() => {});

  const results = [];
  const contentBlocks = [];
  const summaryLines = [];
  let totalOrigBytes = 0;
  let totalOutBytes = 0;
  let successCount = 0;

  for (let idx = 0; idx < cleanInputs.length; idx += 1) {
    const rawP = cleanInputs[idx];
    const absPath = resolveSafePath(cwd, rawP);
    const baseName = path.basename(absPath);
    const st = await fs.stat(absPath).catch(() => null);
    if (!st || !st.isFile()) {
      results.push({ ok: false, inputPath: absPath, error: '文件不存在' });
      summaryLines.push(`${idx + 1}. ${baseName}: 读取失败（文件不存在）`);
      continue;
    }
    if (st.size <= 0 || st.size > MAX_TTFT_IMAGE_INPUT_BYTES) {
      results.push({ ok: false, inputPath: absPath, error: '图片体积超出 30MB 安全上限或为空文件' });
      summaryLines.push(`${idx + 1}. ${baseName}: 跳过（体积超限或为空）`);
      continue;
    }

    const headBuf = Buffer.alloc(Math.min(st.size, 65536));
    const fh = await fs.open(absPath, 'r');
    try {
      await fh.read(headBuf, 0, headBuf.length, 0);
    } finally {
      await fh.close();
    }
    const header = inspectRasterImageHeader(headBuf);
    if (!header) {
      results.push({ ok: false, inputPath: absPath, error: '仅支持 PNG/JPEG/WebP/GIF/BMP 位图（已拒绝非位图或 SVG）' });
      summaryLines.push(`${idx + 1}. ${baseName}: 拒绝（仅支持位图 PNG/JPEG/WebP/GIF/BMP）`);
      continue;
    }
    if (
      header.width > MAX_TTFT_IMAGE_DIM ||
      header.height > MAX_TTFT_IMAGE_DIM ||
      header.width * header.height > MAX_TTFT_IMAGE_PIXELS
    ) {
      results.push({ ok: false, inputPath: absPath, error: `像素尺寸超出安全上限 (${header.width}x${header.height})` });
      summaryLines.push(`${idx + 1}. ${baseName}: 拒绝（像素尺寸超限 ${header.width}x${header.height}）`);
      continue;
    }

    const origMaxEdge = Math.max(header.width || 0, header.height || 0);
    let targetW = header.width || 0;
    let targetH = header.height || 0;
    if (origMaxEdge > clampedMaxEdge && targetW > 0 && targetH > 0) {
      const scale = clampedMaxEdge / origMaxEdge;
      targetW = Math.max(2, Math.round(targetW * scale));
      targetH = Math.max(2, Math.round(targetH * scale));
    }

    let finalPath = absPath;
    let finalMime = header.mime;
    let finalBytes = st.size;
    let finalWidth = header.width;
    let finalHeight = header.height;
    let engine = 'passthrough';
    let cached = false;

    const alreadyOptimal =
      (header.mime === 'image/webp' || header.mime === 'image/jpeg') &&
      st.size <= 64 * 1024 &&
      origMaxEdge > 0 &&
      origMaxEdge <= clampedMaxEdge;

    if (!alreadyOptimal) {
      const cacheKey = crypto
        .createHash('sha1')
        .update(`${absPath}|${st.mtimeMs}|${st.size}|${clampedMaxEdge}|${clampedQuality}|${preferFormat}`)
        .digest('hex')
        .slice(0, 20);
      const outputBasePath = path.join(effectiveCacheDir, cacheKey);
      const cachedCandidates =
        preferFormat === 'jpeg'
          ? [
              { p: `${outputBasePath}.jpg`, mime: 'image/jpeg' },
              { p: `${outputBasePath}.webp`, mime: 'image/webp' },
            ]
          : [
              { p: `${outputBasePath}.webp`, mime: 'image/webp' },
              { p: `${outputBasePath}.jpg`, mime: 'image/jpeg' },
            ];

      let hitCache = null;
      for (const cand of cachedCandidates) {
        const cst = await fs.stat(cand.p).catch(() => null);
        if (cst && cst.isFile() && cst.size > 32) {
          hitCache = { outPath: cand.p, mime: cand.mime, size: cst.size, engine: 'cache' };
          break;
        }
      }

      const encoded =
        hitCache ||
        (await transcodeSingleImage({
          inputPath: absPath,
          outputBasePath,
          targetW,
          targetH,
          maxEdge: clampedMaxEdge,
          quality: clampedQuality,
          preferFormat,
        }));

      if (encoded) {
        const shouldUseEncoded = encoded.size < st.size || origMaxEdge > clampedMaxEdge;
        if (shouldUseEncoded) {
          finalPath = encoded.outPath;
          finalMime = encoded.mime;
          finalBytes = encoded.size;
          engine = encoded.engine;
          cached = Boolean(hitCache);
          const outHead = Buffer.alloc(Math.min(encoded.size, 65536));
          const ofh = await fs.open(finalPath, 'r');
          try {
            await ofh.read(outHead, 0, outHead.length, 0);
          } finally {
            await ofh.close();
          }
          const outMeta = inspectRasterImageHeader(outHead);
          if (outMeta && outMeta.width > 0 && outMeta.height > 0) {
            finalWidth = outMeta.width;
            finalHeight = outMeta.height;
          } else {
            finalWidth = targetW;
            finalHeight = targetH;
          }
        }
      }
      if (!hitCache) {
        void pruneImageOptCache(effectiveCacheDir);
      }
    }

    totalOrigBytes += st.size;
    totalOutBytes += finalBytes;
    successCount += 1;
    const savedPct = st.size > 0 ? Math.round(((st.size - finalBytes) / st.size) * 1000) / 10 : 0;
    const dimText =
      header.width > 0 && finalWidth > 0
        ? `${header.width}x${header.height} -> ${finalWidth}x${finalHeight}`
        : 'unknown-dim';

    let inlined = false;
    if (inline !== false && finalBytes <= MAX_TTFT_IMAGE_INLINE_BYTES) {
      const outBuf = await fs.readFile(finalPath);
      contentBlocks.push({
        type: 'image',
        data: outBuf.toString('base64'),
        mimeType: finalMime,
      });
      inlined = true;
    }

    results.push({
      ok: true,
      inputPath: absPath,
      optimizedPath: finalPath,
      originalMime: header.mime,
      mimeType: finalMime,
      originalBytes: st.size,
      optimizedBytes: finalBytes,
      savedPct,
      originalWidth: header.width,
      originalHeight: header.height,
      width: finalWidth,
      height: finalHeight,
      engine,
      cached,
      inlined,
    });
    summaryLines.push(
      `${idx + 1}. ${baseName}: ${(st.size / 1024).toFixed(1)}KB -> ${(finalBytes / 1024).toFixed(1)}KB (${savedPct >= 0 ? `-${savedPct}%` : `+${Math.abs(savedPct)}%`}) | ${dimText} | ${finalMime} (${engine}${cached ? ',cached' : ''}) | ${finalPath}`,
    );
  }

  const totalSavedPct =
    totalOrigBytes > 0 ? Math.round(((totalOrigBytes - totalOutBytes) / totalOrigBytes) * 1000) / 10 : 0;
  const headerLine =
    successCount > 0
      ? `[首字优化] 已轻量读图 ${successCount}/${cleanInputs.length} 张：${(totalOrigBytes / 1024).toFixed(1)}KB -> ${(totalOutBytes / 1024).toFixed(1)}KB (${totalSavedPct >= 0 ? `-${totalSavedPct}%` : `+${Math.abs(totalSavedPct)}%`})`
      : `[首字优化] 未成功读取任何有效位图（共 ${cleanInputs.length} 项）`;
  const text = `${headerLine}\n${summaryLines.join('\n')}`;

  return {
    ok: successCount > 0,
    count: successCount,
    totalOriginalBytes: totalOrigBytes,
    totalOptimizedBytes: totalOutBytes,
    savedPct: totalSavedPct,
    images: results,
    text,
    content: [{ type: 'text', text }, ...contentBlocks],
  };
}

export function resolveLanguageServerLogPath(paths = {}, platform = process.platform, env = process.env) {
  if (typeof paths?.lsLogPath === 'string' && paths.lsLogPath.trim()) {
    return paths.lsLogPath.trim();
  }
  const home = typeof paths?.homeDir === 'string' && paths.homeDir.trim() ? paths.homeDir.trim() : os.homedir();
  if (platform === 'win32') {
    const appData = env?.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Antigravity', 'logs', 'language_server.log');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Antigravity', 'logs', 'language_server.log');
  }
  const xdg = env?.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(xdg, 'Antigravity', 'logs', 'language_server.log');
}

async function readTailUtf8(filePath, maxBytes = 4 * 1024 * 1024) {
  const fh = await fs.open(filePath, 'r');
  try {
    const st = await fh.stat();
    const size = st.size;
    if (size <= 0) return { text: '', size: 0, mtimeMs: st.mtimeMs || 0, truncated: false };
    const readLen = Math.min(size, Math.max(4096, maxBytes));
    const offset = Math.max(0, size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, offset);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (offset > 0) {
      const firstNl = text.indexOf('\n');
      if (firstNl >= 0) text = text.slice(firstNl + 1);
    }
    return { text, size, mtimeMs: st.mtimeMs || 0, truncated: offset > 0 };
  } finally {
    await fh.close();
  }
}

const STRICT_429_RE = /\b(?:HTTP\s*429|status(?:\s*code)?\s*[:=]?\s*429|RESOURCE_EXHAUSTED|Too\s+Many\s+Requests)\b/i;

function scanCustomAgentsSync({ homeDir, pluginsRoot }) {
  const hits = [];
  const home = homeDir || os.homedir();
  const resolvedPluginsRoot = pluginsRoot || path.join(home, '.gemini', 'config', 'plugins');

  const standaloneDirs = [
    { label: '~/.agents/agents', dir: path.join(home, '.agents', 'agents') },
    { label: '~/.gemini/agents', dir: path.join(home, '.gemini', 'agents') },
    { label: '~/.gemini/config/agents', dir: path.join(home, '.gemini', 'config', 'agents') },
  ];
  for (const item of standaloneDirs) {
    try {
      if (!fsSync.existsSync(item.dir)) continue;
      const entries = fsSync.readdirSync(item.dir).filter((name) => !name.startsWith('.'));
      if (entries.length > 0) {
        hits.push({ source: item.label, count: entries.length });
      }
    } catch {
      // ignore permission errors
    }
  }

  let installedPlugins = 0;
  try {
    if (fsSync.existsSync(resolvedPluginsRoot)) {
      const pluginEntries = fsSync.readdirSync(resolvedPluginsRoot, { withFileTypes: true }).filter((e) => e.isDirectory());
      installedPlugins = pluginEntries.length;
      for (const entry of pluginEntries) {
        const pDir = path.join(resolvedPluginsRoot, entry.name);
        let agentCount = 0;
        const agentsDir = path.join(pDir, 'agents');
        try {
          if (fsSync.existsSync(agentsDir)) {
            agentCount += fsSync.readdirSync(agentsDir).filter((name) => !name.startsWith('.')).length;
          }
        } catch {}
        const pJsonPath = path.join(pDir, 'plugin.json');
        try {
          if (fsSync.existsSync(pJsonPath)) {
            const pj = JSON.parse(fsSync.readFileSync(pJsonPath, 'utf8'));
            if (Array.isArray(pj?.agents) && pj.agents.length > 0) {
              agentCount = Math.max(agentCount, pj.agents.length);
            } else if (pj?.agents && typeof pj.agents === 'object' && Object.keys(pj.agents).length > 0) {
              agentCount = Math.max(agentCount, Object.keys(pj.agents).length);
            }
          }
        } catch {}
        if (agentCount > 0) {
          hits.push({ source: `plugin:${entry.name}`, count: agentCount });
        }
      }
    }
  } catch {
    // ignore permission errors
  }

  return {
    risk4x: hits.length > 0,
    installedPlugins,
    hits,
  };
}

/**
 * Read-only audit telemetry inspector:
 * - Audits local Antigravity language_server.log for Stage 1/2/3 tool-safety reviews & genuine 429 storms.
 * - Checks installed plugins & user dirs for custom `agents/` configs that trigger 4x quota billing.
 * Never modifies or bypasses any official safety review mechanism.
 */
export async function inspectAuditTelemetry({
  lsLogPath,
  pluginsRoot,
  homeDir,
  maxTailBytes = 4 * 1024 * 1024,
} = {}) {
  const effectiveHome = homeDir || os.homedir();
  const effectiveLogPath = resolveLanguageServerLogPath({ lsLogPath, homeDir: effectiveHome });
  const customAgents = scanCustomAgentsSync({ homeDir: effectiveHome, pluginsRoot });

  let logFound = false;
  let logBytes = 0;
  let logTruncated = false;
  let logUpdatedAtMs = 0;
  let stage1Total = 0;
  let stage1Allowed = 0;
  let stage1Escalated = 0;
  let stage2Calls = 0;
  let stage2Triggered = 0;
  let stage2RateLimited429 = 0;
  let stage3Calls = 0;
  let stage3FalsePositives = 0;
  let stage3TruePositives = 0;
  let stage3TotalChars = 0;
  let lastStage3 = null;
  const reasonCounts = new Map();

  try {
    const tail = await readTailUtf8(effectiveLogPath, maxTailBytes);
    logFound = true;
    logBytes = tail.size;
    logTruncated = tail.truncated;
    logUpdatedAtMs = Math.round(tail.mtimeMs || 0);

    const lines = tail.text.split(/\r?\n/);
    let pendingStage2Reason = '';
    let pendingStage3Chars = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line) continue;

      const m1 = line.match(/Monitor agy_tool_safety FINISHED: triggered=(true|false), reason="([^"]*)"/);
      if (m1) {
        stage1Total += 1;
        if (m1[1] === 'true') {
          stage1Escalated += 1;
          const rKey = m1[2] || 'escalated';
          reasonCounts.set(rKey, (reasonCounts.get(rKey) || 0) + 1);
        } else {
          stage1Allowed += 1;
        }
        continue;
      }

      if (line.includes('LLM Monitor sir_flash_lite: Calling LLM')) {
        stage2Calls += 1;
        continue;
      }

      const m2Finish = line.match(/Monitor sir_flash_lite FINISHED: triggered=(true|false), reason="([^"]*)"/);
      if (m2Finish) {
        if (m2Finish[1] === 'true') {
          stage2Triggered += 1;
          pendingStage2Reason = String(m2Finish[2] || '').slice(0, 180);
        }
        if (STRICT_429_RE.test(line)) {
          stage2RateLimited429 += 1;
        }
        continue;
      }

      if (line.includes('sir_flash_lite') && STRICT_429_RE.test(line)) {
        stage2RateLimited429 += 1;
        continue;
      }

      const m3Chars = line.match(/LLM Monitor severe_internal_risks_agy: Trajectory formatted, length:\s*(\d+)/);
      if (m3Chars) {
        pendingStage3Chars = Number(m3Chars[1]) || 0;
        stage3TotalChars += pendingStage3Chars;
        continue;
      }

      if (line.includes('LLM Monitor severe_internal_risks_agy: Calling LLM')) {
        stage3Calls += 1;
        const tsMatch = line.match(/[IWEF]\d{4}\s+(\d{2}:\d{2}:\d{2})/);
        lastStage3 = {
          time: tsMatch ? tsMatch[1] : '',
          chars: pendingStage3Chars,
          triggered: null,
          reason: pendingStage2Reason,
        };
        pendingStage3Chars = 0;
        continue;
      }

      const m3Finish = line.match(/Monitor severe_internal_risks_agy FINISHED: triggered=(true|false)/);
      if (m3Finish) {
        const trig = m3Finish[1] === 'true';
        if (trig) stage3TruePositives += 1;
        else stage3FalsePositives += 1;
        if (lastStage3 && lastStage3.triggered === null) {
          lastStage3.triggered = trig;
        }
        pendingStage2Reason = '';
      }
    }
  } catch {
    logFound = false;
  }

  const stage1AllowPct = stage1Total > 0 ? Math.round((stage1Allowed / stage1Total) * 100) : 100;
  const topReasons = [...reasonCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([reason, count]) => ({ reason, count }));

  let level = 'ok';
  let summary = '当前运行平稳：未检出 4× 自定义代理风险，也未触发 Stage 3 大模型复审。';
  if (customAgents.risk4x) {
    level = 'danger';
    summary = `检出 ${customAgents.hits.length} 处自定义 Agent 配置（${customAgents.hits.map((h) => h.source).join(', ')}），使用可能触发 4× 扣额。`;
  } else if (stage2RateLimited429 > 0) {
    level = 'danger';
    summary = `检测到 Stage 2 审查触发 ${stage2RateLimited429} 次 429 限流，建议暂停多会话并发防止升级风暴。`;
  } else if (stage3Calls > 0) {
    level = 'warn';
    const kChars = Math.round(stage3TotalChars / 1000);
    summary = `本次运行已触发 ${stage3Calls} 次 Stage 3 大模型复审（累计送出约 ${kChars}K 字符，误报 ${stage3FalsePositives} 次），建议任务节点按需开新会话或 /compact。`;
  } else if (!logFound) {
    summary = '4× 自定义代理自检安全（1× 原价）；暂未找到本机 language_server.log。';
  }

  const textLines = [
    `[防审省额度·只读自检] 状态: ${level.toUpperCase()}`,
    `- 4× 自定义代理风险: ${customAgents.risk4x ? `高风险 (${customAgents.hits.map((h) => `${h.source}:${h.count}`).join(', ')})` : `安全 (1× 原价，已检查 ${customAgents.installedPlugins} 个插件)`}`,
    `- Stage 1 白名单直放: ${stage1Allowed}/${stage1Total} (${stage1AllowPct}%)，进审 ${stage1Escalated} 次${topReasons.length ? ` [Top: ${topReasons.slice(0, 3).map((r) => `${r.reason}×${r.count}`).join(', ')}]` : ''}`,
    `- Stage 2 (sir_flash_lite): ${stage2Calls} 次（报风险 ${stage2Triggered} 次，真实 429: ${stage2RateLimited429} 次）`,
    `- Stage 3 (gemini-4-hydrogen-sonar): ${stage3Calls} 次（误报 ${stage3FalsePositives} 次，累计送审 ${stage3TotalChars.toLocaleString()} 字符）`,
    `- 建议: ${summary}`,
  ];
  if (lastStage3) {
    textLines.push(
      `- 最近一次 Stage 3: ${lastStage3.time || '未知时间'} | ${lastStage3.chars.toLocaleString()} 字符 | 结论=${lastStage3.triggered === false ? '误报放行' : lastStage3.triggered === true ? '确认拦截' : '进行中'}${lastStage3.reason ? ` | 诱因: ${lastStage3.reason}` : ''}`,
    );
  }

  return {
    ok: true,
    level,
    summary,
    logFound,
    logBytes,
    logTruncated,
    logUpdatedAtMs,
    customAgents,
    stage1: {
      total: stage1Total,
      allowed: stage1Allowed,
      escalated: stage1Escalated,
      allowPct: stage1AllowPct,
      topReasons,
    },
    stage2: {
      calls: stage2Calls,
      triggered: stage2Triggered,
      rateLimited429: stage2RateLimited429,
    },
    stage3: {
      calls: stage3Calls,
      falsePositives: stage3FalsePositives,
      truePositives: stage3TruePositives,
      totalChars: stage3TotalChars,
      last: lastStage3,
    },
    text: textLines.join('\n'),
  };
}

export function stripBoostRulesBlock(content) {
  const raw = String(content ?? '').replace(/\r\n?/g, '\n');
  const startIdx = raw.indexOf(BOOST_RULES_START);
  const endIdx = raw.indexOf(BOOST_RULES_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return raw;
  }
  const before = raw.slice(0, startIdx).replace(/\n+$/, '');
  const after = raw.slice(endIdx + BOOST_RULES_END.length).replace(/^\n+/, '');
  if (!before && !after) return '';
  if (!before) return `${after}\n`;
  if (!after) return `${before}\n`;
  return `${before}\n\n${after}\n`;
}

export function mergeBoostRulesIntoContent(baseContent, boost) {
  const cleanBase = stripBoostRulesBlock(baseContent).trimEnd();
  const block = buildBoostRulesBlock(boost);
  if (!block) {
    return cleanBase ? `${cleanBase}\n` : '';
  }
  if (!cleanBase) {
    return `${block}\n`;
  }
  return `${cleanBase}\n\n${block}\n`;
}

export function readBoostConfigSync(prefsFile) {
  try {
    if (!prefsFile || !fsSync.existsSync(prefsFile)) {
      return { ...DEFAULT_BOOST_CONFIG };
    }
    const parsed = JSON.parse(fsSync.readFileSync(prefsFile, 'utf8'));
    return normalizeBoostConfig(parsed?.boost);
  } catch {
    return { ...DEFAULT_BOOST_CONFIG };
  }
}

export function readDangerGuardStatus({ eventsFile, hooksFile, enabled = false } = {}) {
  let hookEnabledInFile = false;
  if (hooksFile && fsSync.existsSync(hooksFile)) {
    try {
      const parsedHooks = JSON.parse(fsSync.readFileSync(hooksFile, 'utf8'));
      const entry = parsedHooks?.['agy-danger-guard'];
      hookEnabledInFile = Boolean(entry && entry.enabled !== false);
    } catch {
      hookEnabledInFile = false;
    }
  }
  let blockedCount = 0;
  let askedCount = 0;
  let recent = [];
  let updatedAtMs = 0;
  if (eventsFile && fsSync.existsSync(eventsFile)) {
    try {
      const parsed = JSON.parse(fsSync.readFileSync(eventsFile, 'utf8'));
      blockedCount = Math.max(0, Number(parsed?.blockedCount) || 0);
      askedCount = Math.max(0, Number(parsed?.askedCount) || 0);
      updatedAtMs = Math.max(0, Number(parsed?.updatedAtMs) || 0);
      if (Array.isArray(parsed?.recent)) {
        recent = parsed.recent.slice(0, 10);
      }
    } catch {
      // ignore malformed event file
    }
  }
  return {
    ok: true,
    enabled: Boolean(enabled),
    hookEnabledInFile,
    blockedCount,
    askedCount,
    updatedAtMs,
    recent,
  };
}
