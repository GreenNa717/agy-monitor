/**
 * Context Optimization Engine ("增强 -> 上下文优化" / `contextOpt`):
 *
 * 1. Smart Check Filter (`summarizeCheckOutput`):
 *    - Passing test/build runs -> 2-3 line summary (strips hundreds of `✔` lines, -90%~99% bytes).
 *    - Failing runs -> keeps ONLY summary + failing test names/errors/stack hunks + raw log path pointer.
 *
 * 2. Delta File Reader (`runReadDelta`):
 *    - Tracks per-file read snapshots in a bounded LRU (64 entries).
 *    - Re-reading an unchanged slice -> 1-line confirmation (0 file body re-fed).
 *    - Re-reading after edits -> unified numbered line diff (±3 context lines) when smaller than 65% of slice.
 *
 * 3. Empirical Anti-Hallucination Ledger (`runContextLedger`, `autoRecordLedgerEvent`):
 *    - Mechanically records verified edits, verified checks, and EXPLICITLY unverified/untouched boundaries
 *      ("did A, did NOT touch/check B") so post-compaction or follow-up work never assumes B was done.
 *    - Supports `seal_task` at task boundaries to archive finished tasks into 1-line summaries.
 */

import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_READ_CACHE_ENTRIES = 64;
const MAX_READ_DELTA_BYTES = 2 * 1024 * 1024;
const DEFAULT_READ_DELTA_OUT_BYTES = 7200;
export const DEFAULT_SEARCH_INLINE_BYTES = 7200;
const MAX_CHECK_LOG_FILES = 16;
const MAX_SEALED_TASKS = 16;

const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

function cleanText(raw) {
  return String(raw ?? '')
    .replace(ANSI_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/[^\n]*\r(?!\n)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}

function sha1Short(text) {
  return crypto.createHash('sha1').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}

function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${n}B`;
}

function sliceUtf8(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

function foldMiddle(text, maxBytes) {
  const total = Buffer.byteLength(text, 'utf8');
  if (total <= maxBytes) return text;
  const markerBudget = 80;
  const half = Math.max(128, Math.floor((maxBytes - markerBudget) * 0.5));
  const head = sliceUtf8(text, half);
  const buf = Buffer.from(text, 'utf8');
  let start = Math.max(0, buf.length - half);
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  const tail = buf.subarray(start).toString('utf8');
  const omitted = Math.max(1, total - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'));
  return `${head}\n... [已折叠 ${formatBytes(omitted)}] ...\n${tail}`;
}

async function persistRawCheckLog(cacheDir, label, rawText) {
  if (!cacheDir || !rawText) return '';
  try {
    await fs.mkdir(cacheDir, { recursive: true });
    const safeLabel = String(label || 'check').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32) || 'check';
    const fileName = `${safeLabel}_${Date.now()}_${sha1Short(rawText).slice(0, 6)}.log`;
    const fullPath = path.join(cacheDir, fileName);
    await fs.writeFile(fullPath, rawText, 'utf8');

    // Prune oldest raw logs beyond cap
    const entries = await fs.readdir(cacheDir, { withFileTypes: true }).catch(() => []);
    const logs = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.log')) continue;
      const fp = path.join(cacheDir, ent.name);
      const st = await fs.stat(fp).catch(() => null);
      if (st) logs.push({ fp, mtimeMs: st.mtimeMs });
    }
    if (logs.length > MAX_CHECK_LOG_FILES) {
      logs.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const old of logs.slice(0, logs.length - MAX_CHECK_LOG_FILES)) {
        await fs.rm(old.fp, { force: true }).catch(() => {});
      }
    }
    return fullPath;
  } catch {
    return '';
  }
}

/**
 * Extract structured test/build summary metrics from common runner outputs
 * (node:test, vitest, jest, pytest, cargo test, go test, tsc).
 */
function extractRunnerStats(lines) {
  let tests = null;
  let pass = null;
  let fail = null;
  let skipped = null;
  let duration = '';
  const summaryLines = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    // node --test summary lines
    let m;
    if ((m = /^ℹ\s+tests\s+(\d+)$/i.exec(line))) { tests = Number(m[1]); continue; }
    if ((m = /^ℹ\s+pass\s+(\d+)$/i.exec(line))) { pass = Number(m[1]); continue; }
    if ((m = /^ℹ\s+fail\s+(\d+)$/i.exec(line))) { fail = Number(m[1]); continue; }
    if ((m = /^ℹ\s+skipped\s+(\d+)$/i.exec(line))) { skipped = Number(m[1]); continue; }
    if ((m = /^ℹ\s+duration_ms\s+([\d.]+)$/i.exec(line))) {
      duration = `${(Number(m[1]) / 1000).toFixed(2)}s`;
      continue;
    }

    // pytest / vitest / jest / cargo / go summary lines
    if (
      /^Tests?:\s+/i.test(line) ||
      /^Test Suites?:\s+/i.test(line) ||
      /^test result:\s+(?:ok|FAILED)\./i.test(line) ||
      /^\d+\s+passed\b/i.test(line) ||
      /^=+\s*\d+\s+(?:passed|failed)/i.test(line) ||
      /^(?:PASS|FAIL)\s+\S/.test(line)
    ) {
      summaryLines.push(line);
    }
  }

  if (tests !== null || pass !== null || fail !== null) {
    const parts = [];
    if (pass !== null) parts.push(`${pass} pass`);
    if (fail !== null) parts.push(`${fail} fail`);
    if (skipped) parts.push(`${skipped} skip`);
    if (tests !== null && pass === null) parts.push(`${tests} tests`);
    if (duration) parts.push(duration);
    return { statLine: parts.join(' / '), summaryLines };
  }

  if (summaryLines.length > 0) {
    return { statLine: summaryLines.slice(-2).join(' | '), summaryLines };
  }
  return { statLine: '', summaryLines: [] };
}

const PASSING_NOISE_RE = /^(?:✔|✓|ok\s+\d+|PASS\b|ℹ\s+(?:suites|cancelled|todo|skipped\s+0|fail\s+0)|>\s+\S)/;
const FAIL_SIGNAL_RE = /(?:✖|✗|✘|\bFAIL(?:ED)?\b|AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|ERR_[A-Z0-9_]+|\bError:|Traceback \(most recent|Expected:|Actual:|failing tests:|error TS\d+:|panicked at|--- FAIL:)/i;
const COMPILER_WARNING_RE = /(?:^warning(?:\[[^\]]+\])?:|:\d+:\d+:\s*warning\b|\bwarning\s+(?:TS|CS)\d+:|\b\d+\s+warnings?\s+generated\b)/i;
const BENIGN_WARNING_RE = /(?:ExperimentalWarning|DeprecationWarning|^npm\s+warn\b|warning:\s+profiles for the non root package)/i;

function extractCompilerWarnings(lines, maxItems = 4) {
  const seen = new Set();
  const out = [];
  for (const raw of lines) {
    const t = raw.trim();
    if (!t || BENIGN_WARNING_RE.test(t)) continue;
    if (!COMPILER_WARNING_RE.test(t)) continue;
    const key = t.slice(0, 120);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t.length > 160 ? `${t.slice(0, 157)}...` : t);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * Intelligently summarize a single command/test run output to slash input tokens
 * while preserving 100% of error diagnostics and saving a raw-log pointer when needed.
 */
export async function summarizeCheckOutput(
  rawOutput,
  {
    ok = true,
    exitCode = 0,
    timedOut = false,
    durationMs = 0,
    label = 'check',
    command = '',
    cacheDir = '',
    maxFailureBytes = 3200,
  } = {},
) {
  const cleaned = cleanText(rawOutput);
  const originalBytes = Buffer.byteLength(cleaned, 'utf8');
  const lines = cleaned ? cleaned.split('\n') : [];
  const { statLine } = extractRunnerStats(lines);

  const statusTag = ok ? 'PASS' : timedOut ? 'TIMEOUT' : `FAIL(exit ${exitCode})`;
  const durStr = durationMs > 0 ? `${durationMs}ms` : '';
  const header = `[${label}] ${statusTag}${statLine ? ` · ${statLine}` : ''}${durStr ? ` (${durStr})` : ''} — ${command}`;

  if (ok) {
    let rawLogPath = '';
    if (originalBytes > 512 && cacheDir) {
      rawLogPath = await persistRawCheckLog(cacheDir, label, cleaned);
    }
    const warnings = extractCompilerWarnings(lines, 4);
    const bodyLines = [header];
    if (originalBytes > 0) {
      const savedBytes = Math.max(0, originalBytes - Buffer.byteLength(header, 'utf8'));
      const savedPct = originalBytes > 0 ? Math.round((savedBytes / originalBytes) * 100) : 0;
      if (lines.length <= 3 && originalBytes <= 240) {
        bodyLines.push(...lines);
      } else {
        const warnTag = warnings.length > 0 ? ` · ${warnings.length} 告警` : ' · 0 告警';
        bodyLines.push(
          `  已滤除 ${lines.length} 行常规通过日志（原 ${formatBytes(originalBytes)} -> 省 ~${savedPct}%${warnTag}）${rawLogPath ? ` · 原文: ${rawLogPath}` : ''}`,
        );
        if (warnings.length > 0) {
          for (const w of warnings) {
            bodyLines.push(`  ⚠ ${w}`);
          }
        }
      }
    }
    const text = bodyLines.join('\n');
    return {
      text,
      originalBytes,
      outputBytes: Buffer.byteLength(text, 'utf8'),
      filtered: originalBytes > Buffer.byteLength(text, 'utf8'),
      warningCount: warnings.length,
      rawLogPath,
      statLine,
    };
  }

  // Failing command: save raw log pointer + keep ONLY error/failure blocks
  const rawLogPath = originalBytes > 1200 && cacheDir ? await persistRawCheckLog(cacheDir, label, cleaned) : '';
  const kept = [];
  let tailContext = 0;

  // Check if node:test has a dedicated "failing tests:" section — jump straight there!
  const failingSectionIdx = lines.findIndex((l) => /failing tests:/i.test(l));
  const scanLines = failingSectionIdx >= 0 ? lines.slice(failingSectionIdx) : lines;

  for (let i = 0; i < scanLines.length; i += 1) {
    const line = scanLines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      if (tailContext > 0) {
        kept.push('');
        tailContext -= 1;
      }
      continue;
    }
    if (failingSectionIdx < 0 && PASSING_NOISE_RE.test(trimmed) && !FAIL_SIGNAL_RE.test(trimmed)) {
      continue;
    }
    if (failingSectionIdx >= 0 || FAIL_SIGNAL_RE.test(trimmed)) {
      kept.push(line);
      tailContext = 6;
    } else if (tailContext > 0) {
      kept.push(line);
      tailContext -= 1;
    }
  }

  const fallbackBody = kept.length > 0 ? kept.join('\n') : lines.slice(-30).join('\n');
  const foldedBody = foldMiddle(fallbackBody, maxFailureBytes);
  const outParts = [header];
  if (foldedBody) outParts.push(foldedBody);
  if (rawLogPath) outParts.push(`  [完整日志指针] ${rawLogPath}`);
  const text = outParts.join('\n');

  return {
    text,
    originalBytes,
    outputBytes: Buffer.byteLength(text, 'utf8'),
    filtered: originalBytes > Buffer.byteLength(text, 'utf8'),
    rawLogPath,
    statLine,
  };
}

// ============================================================================
// 2. Delta File Reader (Prevents re-feeding unchanged/minimally edited files)
// ============================================================================

const readSnapshotCache = new Map();

export function resetReadDeltaCache() {
  readSnapshotCache.clear();
}

/**
 * Seed the delta reader cache with a pre-edit file snapshot (if not already cached)
 * so a follow-up `boost_read_delta` after `boost_apply_edits` hits delta immediately
 * instead of cold-missing back to a full dump.
 */
export function seedReadDeltaSnapshot(filePath, rawContent, { overwrite = false } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim() || typeof rawContent !== 'string') return false;
  if (Buffer.byteLength(rawContent, 'utf8') > MAX_READ_DELTA_BYTES) return false;
  const resolved = path.resolve(filePath);
  const fileKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  if (!overwrite && readSnapshotCache.has(fileKey)) return false;
  const lines = rawContent.replace(/\r\n/g, '\n').split('\n');
  if (lines.length === 0) return false;
  const hash = sha1Short(lines.join('\n'));
  lruSet(
    readSnapshotCache,
    fileKey,
    upsertCachedRange(overwrite ? null : readSnapshotCache.get(fileKey), {
      startLine: 1,
      endLine: lines.length,
      lines,
      hash,
    }),
  );
  return true;
}

function lruSet(map, key, val, max = MAX_READ_CACHE_ENTRIES) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

/**
 * Compute compact line-level unified hunks between `prevLines` and `nextLines`
 * (using prefix/suffix trim + bounded Myers/LCS window so it stays O(N) fast).
 */
function buildLineDeltaHunks(prevLines, nextLines, baseLineNum = 1, contextRadius = 2) {
  const m = prevLines.length;
  const n = nextLines.length;
  let prefix = 0;
  while (prefix < m && prefix < n && prevLines[prefix] === nextLines[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < m - prefix && suffix < n - prefix && prevLines[m - 1 - suffix] === nextLines[n - 1 - suffix]) {
    suffix += 1;
  }

  const aMid = prevLines.slice(prefix, m - suffix);
  const bMid = nextLines.slice(prefix, n - suffix);
  if (aMid.length === 0 && bMid.length === 0) return [];

  // Build edit ops inside middle region (fallback to single hunk if middle is too large for DP)
  const ops = [];
  if (aMid.length * bMid.length <= 250_000) {
    const rows = aMid.length;
    const cols = bMid.length;
    const dp = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1));
    for (let i = rows - 1; i >= 0; i -= 1) {
      for (let j = cols - 1; j >= 0; j -= 1) {
        if (aMid[i] === bMid[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
    let i = 0;
    let j = 0;
    while (i < rows && j < cols) {
      if (aMid[i] === bMid[j]) {
        ops.push({ type: '=', oldLine: baseLineNum + prefix + i, newLine: baseLineNum + prefix + j, text: bMid[j] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: '-', oldLine: baseLineNum + prefix + i, text: aMid[i] });
        i += 1;
      } else {
        ops.push({ type: '+', newLine: baseLineNum + prefix + j, text: bMid[j] });
        j += 1;
      }
    }
    while (i < rows) {
      ops.push({ type: '-', oldLine: baseLineNum + prefix + i, text: aMid[i] });
      i += 1;
    }
    while (j < cols) {
      ops.push({ type: '+', newLine: baseLineNum + prefix + j, text: bMid[j] });
      j += 1;
    }
  } else {
    for (let i = 0; i < aMid.length; i += 1) {
      ops.push({ type: '-', oldLine: baseLineNum + prefix + i, text: aMid[i] });
    }
    for (let j = 0; j < bMid.length; j += 1) {
      ops.push({ type: '+', newLine: baseLineNum + prefix + j, text: bMid[j] });
    }
  }

  // Wrap with prefix/suffix equal context and group into hunks
  const fullOps = [];
  const leadStart = Math.max(0, prefix - contextRadius);
  for (let i = leadStart; i < prefix; i += 1) {
    fullOps.push({ type: '=', oldLine: baseLineNum + i, newLine: baseLineNum + i, text: nextLines[i] });
  }
  fullOps.push(...ops);
  const trailEnd = Math.min(n, n - suffix + contextRadius);
  for (let j = n - suffix; j < trailEnd; j += 1) {
    fullOps.push({
      type: '=',
      oldLine: baseLineNum + (m - suffix) + (j - (n - suffix)),
      newLine: baseLineNum + j,
      text: nextLines[j],
    });
  }

  // Group changed indices with ±contextRadius
  const changeIdx = [];
  for (let k = 0; k < fullOps.length; k += 1) {
    if (fullOps[k].type !== '=') changeIdx.push(k);
  }
  if (changeIdx.length === 0) return [];

  const hunks = [];
  let hStart = Math.max(0, changeIdx[0] - contextRadius);
  let hEnd = Math.min(fullOps.length - 1, changeIdx[0] + contextRadius);
  for (let c = 1; c < changeIdx.length; c += 1) {
    const s = Math.max(0, changeIdx[c] - contextRadius);
    const e = Math.min(fullOps.length - 1, changeIdx[c] + contextRadius);
    if (s <= hEnd + 1) {
      hEnd = Math.max(hEnd, e);
    } else {
      hunks.push(fullOps.slice(hStart, hEnd + 1));
      hStart = s;
      hEnd = e;
    }
  }
  hunks.push(fullOps.slice(hStart, hEnd + 1));

  return hunks.map((hunk) => {
    const firstNew = hunk.find((x) => x.newLine)?.newLine || baseLineNum;
    const lastNew = [...hunk].reverse().find((x) => x.newLine)?.newLine || firstNew;
    const body = hunk.map((x) => {
      if (x.type === '+') return `+${x.newLine}: ${x.text}`;
      if (x.type === '-') return `-${x.oldLine}: ${x.text}`;
      return ` ${x.newLine}: ${x.text}`;
    });
    return `@@ L${firstNew}-L${lastNew} @@\n${body.join('\n')}`;
  });
}

function formatNumberedLinesBounded(lines, startLine, maxBytes) {
  const out = [];
  let usedBytes = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const row = `${startLine + i}: ${lines[i]}`;
    const rowBytes = Buffer.byteLength(row, 'utf8') + (out.length > 0 ? 1 : 0);
    if (out.length > 0 && usedBytes + rowBytes > maxBytes) {
      return { text: out.join('\n'), keptCount: out.length, truncatedByBytes: true };
    }
    out.push(row);
    usedBytes += rowBytes;
  }
  return { text: out.join('\n'), keptCount: out.length, truncatedByBytes: false };
}

function upsertCachedRange(entry, range) {
  const list = Array.isArray(entry?.ranges) ? entry.ranges.slice() : [];
  // Drop any older range completely contained inside the new range
  const filtered = list.filter((r) => !(r.startLine >= range.startLine && r.endLine <= range.endLine));
  filtered.push(range);
  return { ranges: filtered.slice(-8), updatedAtMs: Date.now() };
}

function findCoveringPrevLines(entry, sLine, eLine) {
  if (!entry || !Array.isArray(entry.ranges)) return null;
  // Prefer most recent range that covers [sLine..eLine]
  for (let i = entry.ranges.length - 1; i >= 0; i -= 1) {
    const r = entry.ranges[i];
    if (r.startLine <= sLine && r.endLine >= eLine && Array.isArray(r.lines)) {
      const offset = sLine - r.startLine;
      const count = eLine - sLine + 1;
      return r.lines.slice(offset, offset + count);
    }
  }
  return null;
}

export async function runReadDelta({
  path: targetPath,
  cwd = process.cwd(),
  startLine = 1,
  endLine = 0,
  maxLines = 400,
  maxBytes = DEFAULT_READ_DELTA_OUT_BYTES,
  force = false,
} = {}) {
  if (!targetPath || typeof targetPath !== 'string') {
    return { ok: false, error: 'path 不能为空' };
  }
  const baseCwd = path.resolve(cwd || process.cwd());
  const resolved = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(baseCwd, targetPath);
  const displayPath = path.relative(baseCwd, resolved) || path.basename(resolved);

  let st;
  try {
    st = await fs.stat(resolved);
  } catch {
    return { ok: false, error: `文件不存在: ${displayPath}` };
  }
  if (!st.isFile()) {
    return { ok: false, error: `目标不是常规文件: ${displayPath}` };
  }
  if (st.size > MAX_READ_DELTA_BYTES) {
    return { ok: false, error: `文件超过 2MB 上限 (${formatBytes(st.size)})，请缩小范围` };
  }

  const raw = await fs.readFile(resolved, 'utf8');
  const allLines = raw.replace(/\r\n/g, '\n').split('\n');
  const totalLines = allLines.length;
  const sLine = Math.max(1, Math.min(totalLines, Math.floor(Number(startLine) || 1)));
  const cap = Math.max(20, Math.min(800, Math.floor(Number(maxLines) || 400)));
  const byteBudget = Math.max(1024, Math.min(20_000, Math.floor(Number(maxBytes) || DEFAULT_READ_DELTA_OUT_BYTES)));
  const requestedEnd = Number(endLine) > 0 ? Math.min(totalLines, Math.floor(Number(endLine))) : Math.min(totalLines, sLine + cap - 1);
  const eLine = Math.max(sLine, Math.min(requestedEnd, sLine + cap - 1));

  const sliceLines = allLines.slice(sLine - 1, eLine);
  const sliceText = sliceLines.join('\n');
  const sliceBytes = Buffer.byteLength(sliceText, 'utf8');
  const sliceHash = sha1Short(sliceText);
  const fileKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const entry = readSnapshotCache.get(fileKey) || null;
  const prevLines = !force ? findCoveringPrevLines(entry, sLine, eLine) : null;

  // Unchanged re-read (including sub-ranges of a previously read span) -> skip full body!
  if (prevLines && sha1Short(prevLines.join('\n')) === sliceHash) {
    const text =
      `[未变更 · 跳过全文] ${displayPath} (L${sLine}-L${eLine} / 共 ${totalLines} 行，已省 ${formatBytes(sliceBytes)}) ` +
      `与上次读取完全一致；如需强制重看请传 force: true`;
    return {
      ok: true,
      mode: 'unchanged',
      path: resolved,
      startLine: sLine,
      endLine: eLine,
      totalLines,
      savedBytes: sliceBytes,
      outputBytes: Buffer.byteLength(text, 'utf8'),
      text,
    };
  }

  // Changed re-read -> return line-level delta when compact
  if (prevLines) {
    const hunks = buildLineDeltaHunks(prevLines, sliceLines, sLine, 2);
    if (hunks.length > 0) {
      const deltaBody = foldMiddle(hunks.join('\n'), byteBudget);
      const deltaBytes = Buffer.byteLength(deltaBody, 'utf8');
      if (deltaBytes < sliceBytes * 0.65) {
        lruSet(readSnapshotCache, fileKey, upsertCachedRange(entry, { startLine: sLine, endLine: eLine, lines: sliceLines, hash: sliceHash }));
        const savedBytes = Math.max(0, sliceBytes - deltaBytes);
        const savedPct = sliceBytes > 0 ? Math.round((savedBytes / sliceBytes) * 100) : 0;
        const header = `[差量精读] ${displayPath} (L${sLine}-L${eLine} / 共 ${totalLines} 行，仅返回变更片段，省 ${formatBytes(savedBytes)} / -${savedPct}%)`;
        const text = `${header}\n${deltaBody}`;
        return {
          ok: true,
          mode: 'delta',
          path: resolved,
          startLine: sLine,
          endLine: eLine,
          totalLines,
          savedBytes,
          outputBytes: Buffer.byteLength(text, 'utf8'),
          text,
        };
      }
    }
  }

  // Full numbered read, strictly bounded to stay inline (never trigger disk spill)
  const bounded = formatNumberedLinesBounded(sliceLines, sLine, byteBudget);
  const actualEnd = sLine + bounded.keptCount - 1;
  const keptLines = sliceLines.slice(0, bounded.keptCount);
  lruSet(
    readSnapshotCache,
    fileKey,
    upsertCachedRange(entry, { startLine: sLine, endLine: actualEnd, lines: keptLines, hash: sha1Short(keptLines.join('\n')) }),
  );
  const moreHint =
    actualEnd < totalLines
      ? `\n... [防落盘截断：已返 L${sLine}-L${actualEnd}，后续还有 ${totalLines - actualEnd} 行，传 startLine: ${actualEnd + 1} 续读]`
      : '';
  const text = `[精读] ${displayPath} (L${sLine}-L${actualEnd} / 共 ${totalLines} 行)\n${bounded.text}${moreHint}`;
  return {
    ok: true,
    mode: 'full',
    path: resolved,
    startLine: sLine,
    endLine: actualEnd,
    totalLines,
    truncatedByBytes: bounded.truncatedByBytes,
    savedBytes: 0,
    outputBytes: Buffer.byteLength(text, 'utf8'),
    text,
  };
}

// ============================================================================
// 3. Empirical Anti-Hallucination Context Ledger
// ============================================================================

function resolveLedgerFile(pluginDataDir) {
  if (!pluginDataDir) return '';
  return path.join(pluginDataDir, 'context_ledger.json');
}

function emptyScopeState() {
  return {
    activeTask: '',
    deps: [],
    changed: [],
    verified: [],
    unverified: [],
    sealedTasks: [],
    updatedAtMs: Date.now(),
  };
}

function readLedgerRootSync(ledgerFile) {
  if (!ledgerFile || !fsSync.existsSync(ledgerFile)) {
    return { version: 1, scopes: {} };
  }
  try {
    const parsed = JSON.parse(fsSync.readFileSync(ledgerFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.scopes && typeof parsed.scopes === 'object') {
      return parsed;
    }
  } catch {
    // ignore malformed file
  }
  return { version: 1, scopes: {} };
}

async function writeLedgerRoot(ledgerFile, root) {
  if (!ledgerFile) return;
  await fs.mkdir(path.dirname(ledgerFile), { recursive: true });
  const tmp = `${ledgerFile}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmp, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, ledgerFile);
}

function dedupPush(arr, items, maxLen = 20) {
  const list = Array.isArray(arr) ? arr.slice() : [];
  const seen = new Set(list.map((x) => String(x).toLowerCase()));
  for (const raw of Array.isArray(items) ? items : []) {
    const s = String(raw || '').trim().slice(0, 180);
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(s);
  }
  return list.slice(-maxLen);
}

function normalizeChangedItem(raw, baseCwd = '') {
  const s = String(raw || '').trim().slice(0, 180);
  if (!s) return '';
  if (baseCwd && (path.isAbsolute(s) || s.includes('\\'))) {
    const resolvedBase = path.resolve(baseCwd);
    const candidate = path.isAbsolute(s) ? path.resolve(s) : path.resolve(resolvedBase, s);
    const rel = path.relative(resolvedBase, candidate);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
  }
  return s.replace(/\\/g, '/');
}

function upsertVerified(arr, items, maxLen = 16) {
  const list = Array.isArray(arr) ? arr.slice() : [];
  const cmdKeyOf = (entry) => {
    const idx = entry.lastIndexOf(' -> ');
    return (idx > 0 ? entry.slice(0, idx) : entry).trim().toLowerCase();
  };
  for (const raw of Array.isArray(items) ? items : []) {
    const s = String(raw || '').trim().slice(0, 180);
    if (!s) continue;
    const key = cmdKeyOf(s);
    const existingIdx = list.findIndex((item) => cmdKeyOf(String(item || '')) === key);
    if (existingIdx >= 0) {
      list.splice(existingIdx, 1);
    }
    list.push(s);
  }
  return list.slice(-maxLen);
}

export function deriveLedgerScopeKey({ scope = '', cwd = '' } = {}) {
  const explicit = String(scope || '').trim();
  if (explicit && explicit.toLowerCase() !== 'default') {
    return explicit.slice(0, 80);
  }
  const cleanCwd = String(cwd || '').trim();
  if (cleanCwd) {
    const resolved = path.resolve(cleanCwd);
    const norm = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const base = path.basename(resolved).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_').slice(0, 36) || 'workspace';
    return `${base}_${sha1Short(norm).slice(0, 6)}`;
  }
  return 'default';
}

function normalizeScopeKey(scope, cwd = '') {
  return deriveLedgerScopeKey({ scope, cwd });
}

const LEDGER_STALE_MS = 24 * 60 * 60 * 1000;

function formatLedgerSnapshot(scopeKey, st) {
  const lines = [`[实证账本 · ${scopeKey}]`];
  const isStale = Number(st.updatedAtMs) > 0 && Date.now() - Number(st.updatedAtMs) > LEDGER_STALE_MS;
  const staleNote = isStale ? '（超过 24 小时未更新，请按需核实或封存）' : '';
  lines.push(`当前任务: ${st.activeTask || '（未登记）'}${staleNote}`);
  if (st.deps.length > 0) lines.push(`- 关键依赖/约束: ${st.deps.join('；')}`);
  lines.push(`- 已实证改动 (${st.changed.length}): ${st.changed.length ? st.changed.join('；') : '暂无'}`);
  lines.push(`- 已实证校验 (${st.verified.length}): ${st.verified.length ? st.verified.join('；') : '暂无'}`);
  lines.push(
    `- ⚠️ 明确未改/未核实 (${st.unverified.length}): ${st.unverified.length ? st.unverified.join('；') : '暂无登记（切勿假设未检查项已完成）'}`,
  );
  if (st.sealedTasks.length > 0) {
    lines.push(`- 已封存旧任务 (${st.sealedTasks.length}):`);
    for (const item of st.sealedTasks.slice(-6)) {
      const unv = item.unverified?.length ? `；⚠️未涵盖: ${item.unverified.join('、')}` : '';
      lines.push(`  · ${item.task}（改 ${item.changedCount} 处，验 ${item.verifiedCount} 项${unv}）`);
    }
  }
  return lines.join('\n');
}

export async function runContextLedger(
  {
    action = 'snapshot',
    scope = 'default',
    cwd = '',
    task = '',
    deps = [],
    changed = [],
    verified = [],
    unverified = [],
    resolveUnverified = [],
    summary = '',
  } = {},
  { pluginDataDir = '' } = {},
) {
  const act = String(action || 'snapshot').toLowerCase();
  const scopeKey = normalizeScopeKey(scope, cwd);
  const ledgerFile = resolveLedgerFile(pluginDataDir);
  const root = readLedgerRootSync(ledgerFile);
  const st = root.scopes[scopeKey] ? { ...emptyScopeState(), ...root.scopes[scopeKey] } : emptyScopeState();

  if (act === 'clear') {
    root.scopes[scopeKey] = emptyScopeState();
    await writeLedgerRoot(ledgerFile, root);
    return { ok: true, action: 'clear', scope: scopeKey, text: `[实证账本 · ${scopeKey}] 已清空。` };
  }

  if (act === 'record') {
    if (typeof task === 'string' && task.trim()) st.activeTask = task.trim().slice(0, 140);
    st.deps = dedupPush(st.deps, deps, 12);
    const normChanged = (Array.isArray(changed) ? changed : []).map((c) => normalizeChangedItem(c, cwd)).filter(Boolean);
    st.changed = dedupPush(st.changed, normChanged, 24);
    st.verified = upsertVerified(st.verified, verified, 16);
    st.unverified = dedupPush(st.unverified, unverified, 16);
    if (Array.isArray(resolveUnverified) && resolveUnverified.length > 0) {
      const drop = resolveUnverified.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
      st.unverified = st.unverified.filter((item) => !drop.some((d) => item.toLowerCase().includes(d)));
    }
    st.updatedAtMs = Date.now();
    root.scopes[scopeKey] = st;
    await writeLedgerRoot(ledgerFile, root);
    return { ok: true, action: 'record', scope: scopeKey, state: st, text: formatLedgerSnapshot(scopeKey, st) };
  }

  if (act === 'seal_task') {
    const sealTitle = String(summary || task || st.activeTask || '已完结任务').trim().slice(0, 140);
    const sealedEntry = {
      task: sealTitle,
      changedCount: st.changed.length,
      verifiedCount: st.verified.length,
      unverified: st.unverified.slice(0, 6),
      sealedAtMs: Date.now(),
    };
    const nextState = {
      ...emptyScopeState(),
      sealedTasks: [...(st.sealedTasks || []), sealedEntry].slice(-MAX_SEALED_TASKS),
    };
    root.scopes[scopeKey] = nextState;
    await writeLedgerRoot(ledgerFile, root);
    return {
      ok: true,
      action: 'seal_task',
      scope: scopeKey,
      sealed: sealedEntry,
      state: nextState,
      text: `已封存旧任务「${sealTitle}」，当前账本已清零准备新任务。\n${formatLedgerSnapshot(scopeKey, nextState)}`,
    };
  }

  return { ok: true, action: 'snapshot', scope: scopeKey, state: st, text: formatLedgerSnapshot(scopeKey, st) };
}

/**
 * Lightweight passive hook called by `boost_apply_edits` / `boost_run_checks` when `contextOpt` is ON
 * to keep verified edits & checks recorded automatically with zero extra model turns.
 */
export async function autoRecordLedgerEvent(
  { pluginDataDir = '', scope = '', cwd = '', changed = [], verified = [] } = {},
) {
  if (!pluginDataDir) return;
  if ((!changed || changed.length === 0) && (!verified || verified.length === 0)) return;
  try {
    await runContextLedger({ action: 'record', scope, cwd, changed, verified }, { pluginDataDir });
  } catch {
    // Non-fatal passive ledger update
  }
}

// ============================================================================
// 4. Semantic Distillation for Search & Git Diff (Skeleton + Fair Quota + Pointer)
// ============================================================================

/**
 * Distill verbose `git diff` / `git show` output:
 * 1. Top lossless file skeleton (`file (+add/-del)`) so NO modified file is ever hidden.
 * 2. Strips index/---/+++ boilerplate & unchanged context lines, keeping `@@` + `+/-` lines
 *    under a fair per-file quota so the first huge file never starves later files.
 * 3. Persists complete raw output to local cache when trimmed so nothing is ever lost.
 */
export async function distillGitDiffOutput(rawOutput, { maxBytes = 4800, cacheDir = '', label = 'git_diff' } = {}) {
  const cleaned = cleanText(rawOutput);
  const originalBytes = Buffer.byteLength(cleaned, 'utf8');
  if (originalBytes <= maxBytes) {
    return { text: cleaned, distilled: false, originalBytes, outputBytes: originalBytes, rawLogPath: '' };
  }

  const rawLogPath = cacheDir ? await persistRawCheckLog(cacheDir, label, cleaned) : '';
  const sections = cleaned.split(/(?=^diff --git )/m).filter((s) => s.trim());

  // Non-diff git output (e.g. git log / git blame): fold cleanly + attach raw log pointer
  if (sections.length === 0 || !sections.some((s) => s.startsWith('diff --git '))) {
    const body = foldMiddle(cleaned, Math.max(512, maxBytes - 160));
    const text = rawLogPath ? `${body}\n  [完整原文指针] ${rawLogPath}` : body;
    return { text, distilled: true, originalBytes, outputBytes: Buffer.byteLength(text, 'utf8'), rawLogPath };
  }

  const parsed = [];
  for (const sec of sections) {
    const secLines = sec.split('\n');
    const hdr = secLines[0] || '';
    const mFile = /^diff --git a\/(.+?) b\/(.+)$/.exec(hdr);
    const file = mFile ? mFile[2] : hdr.slice(0, 80);
    let added = 0;
    let removed = 0;
    const keyLines = [];
    for (let i = 1; i < secLines.length; i += 1) {
      const l = secLines[i];
      if (l.startsWith('index ') || l.startsWith('--- ') || l.startsWith('+++ ') || l.startsWith('new file mode') || l.startsWith('deleted file mode')) {
        continue;
      }
      if (l.startsWith('@@')) {
        keyLines.push(l.slice(0, 110));
      } else if (l.startsWith('+')) {
        added += 1;
        keyLines.push(l.slice(0, 140));
      } else if (l.startsWith('-')) {
        removed += 1;
        keyLines.push(l.slice(0, 140));
      }
    }
    parsed.push({ file, added, removed, keyLines });
  }

  const skeleton = `[变更骨架 · 共 ${parsed.length} 文件] ${parsed.map((p) => `${p.file}(+${p.added}/-${p.removed})`).join(', ')}`;
  const pointerLine = rawLogPath ? `[完整原文指针] ${rawLogPath}` : '';
  const reservedBytes = Buffer.byteLength(skeleton, 'utf8') + Buffer.byteLength(pointerLine, 'utf8') + 120;
  const bodyBudget = Math.max(512, maxBytes - reservedBytes);
  const perFileBudget = Math.max(180, Math.floor(bodyBudget / Math.max(1, parsed.length)));

  const outLines = [skeleton];
  for (const p of parsed) {
    const fileHdr = `--- ${p.file} (+${p.added}/-${p.removed}) ---`;
    const picked = [];
    let used = Buffer.byteLength(fileHdr, 'utf8') + 2;
    for (const kl of p.keyLines) {
      const b = Buffer.byteLength(kl, 'utf8') + 1;
      if (picked.length > 0 && used + b > perFileBudget) {
        picked.push(`  ... [该文件余下 ${p.keyLines.length - picked.length} 行变更已折叠]`);
        break;
      }
      picked.push(kl);
      used += b;
    }
    outLines.push(fileHdr, ...picked);
  }
  if (pointerLine) outLines.push(pointerLine);

  const text = foldMiddle(outLines.join('\n'), maxBytes);
  return {
    text,
    distilled: true,
    originalBytes,
    outputBytes: Buffer.byteLength(text, 'utf8'),
    rawLogPath,
  };
}

/**
 * Format a single matched code line safely: never dump 400+ char minified/JSON blobs.
 */
export function formatSearchHitLine(rel, lineNum, rawLine, patternHint = '') {
  const trimmed = String(rawLine ?? '').trim();
  if (trimmed.length > 360) {
    const kb = (Buffer.byteLength(trimmed, 'utf8') / 1024).toFixed(1);
    const hint = patternHint ? trimmed.toLowerCase().indexOf(patternHint.toLowerCase()) : -1;
    const snippet =
      hint >= 0
        ? trimmed.slice(Math.max(0, hint - 30), Math.min(trimmed.length, hint + 70))
        : trimmed.slice(0, 90);
    return `${rel}:${lineNum}: [单行超长 ${kb}KB] …${snippet}…`;
  }
  return `${rel}:${lineNum}: ${trimmed.slice(0, 160)}`;
}

/**
 * Distill multi-file search hit lists with a top file skeleton + fair per-file preview quota
 * so the first file never crowds out other matched files inside the inline budget.
 */
export async function distillSearchHitLines(hits, { maxBytes = 4800, cacheDir = '', label = 'search' } = {}) {
  const list = Array.isArray(hits) ? hits : [];
  const rawJoined = list.join('\n');
  const originalBytes = Buffer.byteLength(rawJoined, 'utf8');
  if (originalBytes <= maxBytes) {
    return { matches: list, distilled: false, originalBytes, rawLogPath: '' };
  }

  const rawLogPath = cacheDir ? await persistRawCheckLog(cacheDir, label, rawJoined) : '';

  // Group hits by file path (`file:line: snippet` or plain `file`)
  const byFile = new Map();
  for (const h of list) {
    const m = /^([^:]+):(\d+):\s*(.*)$/.exec(h);
    const f = m ? m[1] : h;
    if (!byFile.has(f)) byFile.set(f, []);
    byFile.get(f).push(h);
  }

  const skeleton = `[命中骨架 · 共 ${list.length} 处 / ${byFile.size} 文件] ${[...byFile.entries()]
    .map(([f, arr]) => `${f}(${arr.length})`)
    .join(', ')}`;
  const pointer = rawLogPath ? `[完整搜索原文] ${rawLogPath}` : '';
  const budget = Math.max(400, maxBytes - Buffer.byteLength(skeleton, 'utf8') - Buffer.byteLength(pointer, 'utf8') - 120);
  const perFileBudget = Math.max(140, Math.floor(budget / Math.max(1, byFile.size)));

  const out = [skeleton];
  for (const [f, arr] of byFile.entries()) {
    let used = 0;
    let kept = 0;
    for (const item of arr) {
      const b = Buffer.byteLength(item, 'utf8') + 3;
      if (kept > 0 && used + b > perFileBudget) {
        out.push(`... [${f} 另有 ${arr.length - kept} 处命中已折叠]`);
        break;
      }
      out.push(item);
      used += b;
      kept += 1;
    }
  }
  if (pointer) out.push(pointer);
  return { matches: out, distilled: true, originalBytes, rawLogPath };
}
