/**
 * Zero-dependency local Stdio MCP server for AGY Console "增强" (Boost) tools.
 *
 * Dynamically reads `user_prefs.json` -> `boost` on every `tools/list` and `tools/call`:
 * - Default (all OFF): exposes 0 tools (+0 context tokens).
 * - Only exposes tools belonging to enabled switches (`batchOps`, `ttftBoost`, `auditSaver`).
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { isSameEntrypoint, resolvePaths } from './paths.mjs';
import {
  autoRecordLedgerEvent,
  inspectAuditTelemetry,
  normalizeBoostConfig,
  readBoostConfigSync,
  runApplyEdits,
  runBatchSearch,
  runChecks,
  runContextLedger,
  runOptimizeAndReadImages,
  runOptimizeMedia,
  runReadDelta,
} from './boost_tools.mjs';
import { runReadSessionTool } from './session_handoff.mjs';

const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INVALID_PARAMS = -32602;
const ERR_INTERNAL = -32603;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const TOOL_SPECS = [
  {
    feature: 'batchOps',
    definition: {
      name: 'boost_batch_search',
      description: 'Run up to 20 concurrent text, regex, glob, fuzzy, outline (file symbols + line numbers), or read-only git searches in one call.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Base working directory (optional)' },
          queries: {
            type: 'array',
            description: 'List of search queries (max 20)',
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['text', 'regex', 'glob', 'fuzzy', 'outline', 'git'] },
                pattern: { type: 'string' },
                path: { type: 'string' },
                glob: { type: 'string' },
                caseSensitive: { type: 'boolean' },
                outputMode: { type: 'string', enum: ['content', 'files_with_matches'] },
                maxResults: { type: 'integer' },
              },
            },
          },
        },
        required: ['queries'],
      },
    },
    async handler(args, boost, ctx) {
      const smartDistill = boost?.contextOpt === true;
      const cacheDir = ctx?.paths?.pluginDataDir ? path.join(ctx.paths.pluginDataDir, 'check_logs_cache') : '';
      return runBatchSearch({
        ...args,
        compact: smartDistill,
        smartDistill,
        cacheDir,
      });
    },
  },
  {
    feature: 'batchOps',
    definition: {
      name: 'boost_apply_edits',
      description: 'Atomically validate and apply multi-hunk edits across up to 50 files, with optional inline verify command.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
          dryRun: { type: 'boolean' },
          verify: { type: 'string', description: 'Optional build/test command run after applying edits' },
          edits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                create: { type: 'boolean' },
                content: { type: 'string' },
                hunks: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      target: { type: 'string' },
                      replacement: { type: 'string' },
                      startLine: { type: 'integer' },
                      endLine: { type: 'integer' },
                      replaceAll: { type: 'boolean' },
                    },
                    required: ['target', 'replacement'],
                  },
                },
              },
              required: ['path'],
            },
          },
        },
        required: ['edits'],
      },
    },
    async handler(args, boost, ctx) {
      const res = await runApplyEdits(args);
      if (boost?.contextOpt && res?.ok && !args?.dryRun && Array.isArray(args?.edits)) {
        const changed = args.edits.map((e) => String(e?.path || '').trim()).filter(Boolean);
        await autoRecordLedgerEvent({ pluginDataDir: ctx?.paths?.pluginDataDir, changed });
      }
      return res;
    },
  },
  {
    feature: 'batchOps',
    features: ['batchOps', 'contextOpt'],
    definition: {
      name: 'boost_run_checks',
      description: 'Run up to 12 independent build, lint, or test commands concurrently with smart pass/fail filtering & raw log pointer.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
          concurrency: { type: 'integer' },
          timeoutSec: { type: 'integer' },
          commands: {
            type: 'array',
            items: {
              oneOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    command: { type: 'string' },
                  },
                  required: ['command'],
                },
              ],
            },
          },
        },
        required: ['commands'],
      },
    },
    async handler(args, boost, ctx) {
      const smartFilter = boost?.contextOpt === true;
      const cacheDir = ctx?.paths?.pluginDataDir ? path.join(ctx.paths.pluginDataDir, 'check_logs_cache') : '';
      const res = await runChecks({ ...args, compact: true, smartFilter, cacheDir });
      if (smartFilter && Array.isArray(res?.outcomes)) {
        const verified = res.outcomes.map((o) => `${o.command} -> ${o.ok ? 'PASS' : `FAIL(exit ${o.exitCode})`}`);
        await autoRecordLedgerEvent({ pluginDataDir: ctx?.paths?.pluginDataDir, verified });
      }
      return res;
    },
  },
  {
    feature: 'contextOpt',
    definition: {
      name: 'boost_read_delta',
      description:
        'Read a local file with anti-refeed delta cache: unchanged re-reads return a 1-line confirmation, edited re-reads return only changed line hunks (±2 context), slashing input tokens.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Local file path to read' },
          cwd: { type: 'string', description: 'Optional base working directory' },
          startLine: { type: 'integer', description: '1-based start line (default 1)' },
          endLine: { type: 'integer', description: '1-based end line (optional)' },
          maxLines: { type: 'integer', description: 'Max lines per read (20-800, default 400)' },
          force: { type: 'boolean', description: 'Force full slice even if unchanged (default false)' },
        },
        required: ['path'],
      },
    },
    async handler(args) {
      return runReadDelta(args);
    },
  },
  {
    feature: 'contextOpt',
    definition: {
      name: 'boost_context_ledger',
      description:
        'Mechanical empirical task ledger to prevent post-compaction hallucinations ("assumed B was done"): records verified edits, verified checks, explicit unverified/untouched boundaries, and seals finished tasks at task boundaries.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['snapshot', 'record', 'seal_task', 'clear'] },
          scope: { type: 'string', description: 'Optional workspace/conversation key (default "default")' },
          task: { type: 'string', description: 'Current task description' },
          deps: { type: 'array', items: { type: 'string' }, description: 'Key dependent files or user constraints' },
          changed: { type: 'array', items: { type: 'string' }, description: 'Verified edited files/lines' },
          verified: { type: 'array', items: { type: 'string' }, description: 'Verified test/build results' },
          unverified: { type: 'array', items: { type: 'string' }, description: 'Explicitly untouched/unchecked boundaries (must verify before assuming done)' },
          resolveUnverified: { type: 'array', items: { type: 'string' }, description: 'Keywords of previously unverified items now verified' },
          summary: { type: 'string', description: '1-line task title when sealing a finished task' },
        },
      },
    },
    async handler(args, _boost, ctx) {
      return runContextLedger(args, { pluginDataDir: ctx?.paths?.pluginDataDir });
    },
  },
  {
    feature: 'ttftBoost',
    definition: {
      name: 'boost_read_image',
      description:
        'Compress & downscale 1-6 local raster images (default <=1280px WebP q78, zero-dep JPEG fallback) and return lightweight inline images + cached paths to prevent Gemini TTFT slowdowns.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Optional base working directory' },
          path: { type: 'string', description: 'Single local image file path' },
          paths: {
            type: 'array',
            description: 'Up to 6 local image file paths (PNG/JPEG/WebP/GIF/BMP)',
            items: { type: 'string' },
          },
          maxEdge: { type: 'integer', description: 'Max longest edge in pixels (256-2048, default 1280)' },
          quality: { type: 'integer', description: 'Compression quality (40-95, default 78)' },
          format: { type: 'string', enum: ['webp', 'jpeg'], description: 'Preferred output format (default webp)' },
          inline: { type: 'boolean', description: 'Return MCP image blocks directly (default true)' },
        },
      },
    },
    async handler(args, _boost, ctx) {
      const cacheDir = ctx?.paths?.pluginDataDir ? path.join(ctx.paths.pluginDataDir, 'ttft_image_cache') : '';
      return runOptimizeAndReadImages({ ...args, cacheDir });
    },
  },
  {
    feature: 'ttftBoost',
    definition: {
      name: 'boost_compress_media',
      description:
        'Compress local video (default 1fps <=1280px lightweight MP4, matching Gemini 1fps video sampling) or audio (mono 16kHz 32kbps MP3) via ffmpeg and return cached lightweight file paths for read_file, eliminating multi-MB per-turn TTFT slowdowns.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Optional base working directory' },
          path: { type: 'string', description: 'Single local video/audio file path' },
          paths: {
            type: 'array',
            description: 'Up to 4 local video/audio paths (.mkv/.mp4/.webm/.mov/.wav/.mp3/.m4a/.flac/.ogg)',
            items: { type: 'string' },
          },
          fps: { type: 'number', description: 'Video frame rate (0.5-5, default 1 matching Gemini video sampling)' },
          maxEdge: { type: 'integer', description: 'Video max longest edge in pixels (480-1920, default 1280)' },
          crf: { type: 'integer', description: 'H.264 CRF quality (22-38, default 30; lower = sharper)' },
          keepAudio: { type: 'boolean', description: 'Keep compressed mono audio track in video (default false for screen recordings)' },
          bitrateKbps: { type: 'integer', description: 'Audio bitrate kbps (16-128, default 32)' },
          startSec: { type: 'integer', description: 'Optional trim start offset in seconds (default 0)' },
          maxDurationSec: { type: 'integer', description: 'Optional max duration in seconds (0 = full, max 1800)' },
        },
      },
    },
    async handler(args, _boost, ctx) {
      const cacheDir = ctx?.paths?.pluginDataDir ? path.join(ctx.paths.pluginDataDir, 'ttft_media_cache') : '';
      return runOptimizeMedia({ ...args, cacheDir });
    },
  },
  {
    feature: 'auditSaver',
    definition: {
      name: 'boost_audit_status',
      description:
        'Read-only inspection of Antigravity Stage 1/2/3 background safety review overhead, genuine HTTP 429 rate limits, and 4x custom agent billing risks.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    async handler(_args, _boost, ctx) {
      const pluginsRoot = ctx?.paths?.geminiConfigDir ? path.join(ctx.paths.geminiConfigDir, 'plugins') : undefined;
      return inspectAuditTelemetry({
        lsLogPath: ctx?.paths?.lsLogPath,
        pluginsRoot,
      });
    },
  },
  {
    feature: 'sessionHandoff',
    definition: {
      name: 'boost_read_session',
      description:
        'Read a cleaned, low-token handoff digest (full-history user-request timeline + latest CHECKPOINT + post-compaction dialogue, stripping thinking, rewound branches & verbose file bodies) of any local Antigravity conversation by UUID/prefix/title, search across local conversations, or list recent sessions.',
      inputSchema: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: 'Conversation UUID, conversation://<uuid>, unique ID prefix, or title keyword. Omit (with no query) to list recent local sessions.',
          },
          query: {
            type: 'string',
            description: 'Optional full-text search query (in target session or across recent local sessions).',
          },
          mode: {
            type: 'string',
            enum: ['compact', 'qa'],
            description: 'compact (default): full-history timeline + latest CHECKPOINT + key tool/dialogue digest; qa: ultra-compact User + final Assistant replies only.',
          },
          maxToolChars: {
            type: 'integer',
            description: 'Max chars per tool argument/result before head-tail folding (default 450, >=1000 also includes read_file bodies, 0 = unlimited).',
          },
          maxChars: {
            type: 'integer',
            description: 'Total output character budget cap (default 15000 to stay inline without disk spill, max 120000).',
          },
          preTurns: {
            type: 'integer',
            description: 'For compacted sessions, also include last N user turns before the last CHECKPOINT (default 0).',
          },
          full: {
            type: 'boolean',
            description: 'Ignore CHECKPOINTs and output the entire cleaned session (default false).',
          },
          preserve: {
            type: 'string',
            description: 'Comma-separated keywords/files to prioritize in verbatim pinned invariants & protect from module folding.',
          },
          dropTopics: {
            type: 'string',
            description: 'Comma-separated finished/irrelevant module keywords whose intermediate turns can be folded into 1-line conclusions.',
          },
          scope: {
            type: 'string',
            enum: ['all', 'qa', 'summary', 'tools'],
            description: 'Search scope when query is set (default all, excluding thinking).',
          },
          sinceCheckpoint: {
            type: 'boolean',
            description: 'When searching compacted sessions, only search from the latest CHECKPOINT onwards.',
          },
          regex: {
            type: 'boolean',
            description: 'Treat query as regular expression.',
          },
          limit: {
            type: 'integer',
            description: 'Max sessions to list or search (default 15, max 40).',
          },
        },
      },
    },
    async handler(args, _boost, ctx) {
      return runReadSessionTool(args, ctx);
    },
  },
];

const SPEC_BY_NAME = new Map(TOOL_SPECS.map((s) => [s.definition.name, s]));

function isSpecEnabled(spec, boost) {
  if (!spec || !boost) return false;
  if (Array.isArray(spec.features) && spec.features.length > 0) {
    return spec.features.some((f) => boost[f] === true);
  }
  return boost[spec.feature] === true;
}

export function computeActiveToolKey(boost) {
  const b = normalizeBoostConfig(boost);
  return TOOL_SPECS.filter((s) => isSpecEnabled(s, b))
    .map((s) => s.definition.name)
    .join(',');
}

export function createBoostMcpDispatcher({ corePaths, getBoostConfig } = {}) {
  const paths = corePaths || resolvePaths();
  const readBoost =
    typeof getBoostConfig === 'function'
      ? () => normalizeBoostConfig(getBoostConfig())
      : () => readBoostConfigSync(paths.userPrefsFile);

  return async function dispatch(req) {
    if (!isPlainObject(req)) return null;
    const id = req.id !== undefined ? req.id : null;
    const method = typeof req.method === 'string' ? req.method : '';
    const params = isPlainObject(req.params) ? req.params : {};

    if (
      req.id === undefined ||
      !method ||
      method === 'notifications/initialized' ||
      method.startsWith('notifications/')
    ) {
      return null;
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'initialize') {
      const clientVersion =
        typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : '2024-11-05';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: {
            name: 'agy-monitor-boost-mcp',
            version: '1.0.0',
          },
        },
      };
    }

    if (method === 'tools/list') {
      const boost = readBoost();
      const tools = TOOL_SPECS.filter((s) => isSpecEnabled(s, boost)).map((s) => s.definition);
      return {
        jsonrpc: '2.0',
        id,
        result: { tools },
      };
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name.trim() : '';
      if (!toolName) {
        return { jsonrpc: '2.0', id, error: { code: ERR_INVALID_PARAMS, message: 'Missing tool name' } };
      }
      const spec = SPEC_BY_NAME.get(toolName);
      if (!spec) {
        return { jsonrpc: '2.0', id, error: { code: ERR_METHOD_NOT_FOUND, message: `Unknown tool: ${toolName}` } };
      }
      const boost = readBoost();
      if (!isSpecEnabled(spec, boost)) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  error: `功能未开启：请在 AGY 控制台「增强」分页启用 ${spec.feature} 后重试。`,
                }),
              },
            ],
          },
        };
      }

      const args = isPlainObject(params.arguments) ? params.arguments : {};
      try {
        const res = await spec.handler(args, boost, { paths });
        const content = Array.isArray(res?.content) && res.content.length > 0
          ? res.content
          : [{ type: 'text', text: typeof res?.text === 'string' ? res.text : JSON.stringify(res, null, 2) }];
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content,
            ...(res?.ok === false ? { isError: true } : {}),
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: ERR_INTERNAL, message: err?.message || String(err) },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: ERR_METHOD_NOT_FOUND, message: `Method not found: ${method}` },
    };
  };
}

async function runStdioServer() {
  const paths = resolvePaths();
  const dispatch = createBoostMcpDispatcher({ corePaths: paths });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  let initialized = false;
  let closed = false;
  let lastToolKey = computeActiveToolKey(readBoostConfigSync(paths.userPrefsFile));
  let watcher = null;
  let debounceTimer = null;
  let pollTimer = null;

  const notifyIfBoostChanged = () => {
    if (closed || !initialized) return;
    const nextKey = computeActiveToolKey(readBoostConfigSync(paths.userPrefsFile));
    if (nextKey === lastToolKey) return;
    lastToolKey = nextKey;
    try {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n`);
    } catch {
      // Ignore broken pipe during shutdown.
    }
  };

  const scheduleCheck = () => {
    if (closed || !initialized) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      notifyIfBoostChanged();
    }, 120);
    debounceTimer.unref?.();
  };

  const tryAttachWatcher = () => {
    if (closed || watcher) return;
    const dir = path.dirname(paths.userPrefsFile);
    const base = path.basename(paths.userPrefsFile).toLowerCase();
    try {
      if (!fs.existsSync(dir)) return;
      watcher = fs.watch(dir, { persistent: false }, (_evt, filename) => {
        if (!filename) {
          scheduleCheck();
          return;
        }
        const lower = String(filename).toLowerCase();
        if (lower === base || lower.startsWith('user_prefs')) {
          scheduleCheck();
        }
      });
      watcher.on('error', () => {
        try { watcher?.close(); } catch {}
        watcher = null;
      });
    } catch {
      watcher = null;
    }
  };

  let pollTicks = 0;
  const startWatching = () => {
    if (closed || initialized) return;
    initialized = true;
    lastToolKey = computeActiveToolKey(readBoostConfigSync(paths.userPrefsFile));
    tryAttachWatcher();
    // Lightweight unref'd fallback poll: every 1.5s only while watcher is missing (e.g. dir not yet created);
    // once fs.watch is active, only run a stat-cached safety check every 10.5s (7 ticks).
    pollTimer = setInterval(() => {
      pollTicks += 1;
      if (!watcher) {
        tryAttachWatcher();
        notifyIfBoostChanged();
        return;
      }
      if (pollTicks % 3 === 0) {
        notifyIfBoostChanged();
      }
    }, 1500);
    pollTimer.unref?.();
  };

  const cleanupWatchers = () => {
    closed = true;
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (watcher) {
      try { watcher.close(); } catch {}
      watcher = null;
    }
  };

  rl.on('close', cleanupWatchers);
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    const resp = await dispatch(parsed);
    if (resp) {
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    }
    if (parsed?.method === 'initialize' || parsed?.method === 'notifications/initialized') {
      startWatching();
    } else if (parsed?.method === 'tools/list') {
      lastToolKey = computeActiveToolKey(readBoostConfigSync(paths.userPrefsFile));
    }
  });
}

const isEntrypoint = isSameEntrypoint(process.argv[1], import.meta.url);
if (isEntrypoint) {
  runStdioServer().catch((err) => {
    process.stderr.write(`[boost_mcp] fatal: ${err?.message || err}\n`);
    process.exitCode = 1;
  });
}
