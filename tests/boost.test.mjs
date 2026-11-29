import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createMonitorHandlers } from '../sidecars/agy_monitor/main.mjs';
import { buildFrontendBundle } from '../sidecars/agy_monitor/backend/bundle_builder.mjs';
import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import { createStorage } from '../sidecars/agy_monitor/backend/storage.mjs';
import {
  BOOST_RULES_END,
  BOOST_RULES_START,
  COMPACT_MAX_BYTES,
  compactTextOutput,
  inspectAuditTelemetry,
  inspectRasterImageHeader,
  normalizeBoostConfig,
  runApplyEdits,
  runBatchSearch,
  runChecks,
  runOptimizeAndReadImages,
} from '../sidecars/agy_monitor/backend/boost_tools.mjs';
import { createBoostMcpDispatcher } from '../sidecars/agy_monitor/backend/boost_mcp.mjs';
import { BOOST_ITEMS, createBoostHub } from '../sidecars/agy_monitor/frontend/components/boost_hub.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FRONTEND_DIR = path.join(ROOT, 'sidecars', 'agy_monitor', 'frontend');
const BOOST_MCP_PATH = path.join(ROOT, 'sidecars', 'agy_monitor', 'backend', 'boost_mcp.mjs');

function makeTempPaths(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-boost-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paths = resolvePaths({
    appDataDir: path.join(dir, 'appData'),
    geminiConfigDir: path.join(dir, 'config'),
    pluginDataDir: path.join(dir, 'pluginData'),
    sidecarDataDir: path.join(dir, 'sidecarData'),
  });
  paths.rulesFile = path.join(dir, 'rules', 'AGENTS.md');
  return {
    root: dir,
    paths,
  };
}

test('boost preferences default all OFF, support single + bulk enable/disable, and preserve user rules in AGENTS.md', async (t) => {
  const { paths } = makeTempPaths(t);
  const store = createStorage(paths);
  const routes = createMonitorHandlers({ paths, storage: store });

  const initialPrefs = await routes.get('GET /api/preferences')({});
  assert.deepEqual(initialPrefs.boost, {
    batchOps: false,
    ttftBoost: false,
    auditSaver: false,
  });

  // Legacy removed flags are cleanly stripped during normalization
  assert.deepEqual(
    normalizeBoostConfig({ batchOps: true, compactOutput: true, outlineFirst: true, ttftBoost: false }),
    { batchOps: true, ttftBoost: false, auditSaver: false },
  );

  // Seed existing custom text in rules/AGENTS.md to verify non-destructive merge
  fs.mkdirSync(path.dirname(paths.rulesFile), { recursive: true });
  fs.writeFileSync(paths.rulesFile, '# My Existing Rule\nKeep this untouched.\n', 'utf8');

  // Enable one toggle
  const oneOn = await routes.get('POST /api/preferences/boost')({ batchOps: true });
  assert.equal(oneOn.ok, true);
  assert.deepEqual(oneOn.boost, {
    batchOps: true,
    ttftBoost: false,
    auditSaver: false,
  });
  let rulesText = fs.readFileSync(paths.rulesFile, 'utf8');
  assert.match(rulesText, /My Existing Rule/);
  assert.match(rulesText, /boost_batch_search/);
  assert.doesNotMatch(rulesText, /boost_quick_outline/);
  assert.doesNotMatch(rulesText, /boost_compact_run/);
  assert.doesNotMatch(rulesText, /boost_read_image/);
  assert.doesNotMatch(rulesText, /boost_audit_status/);

  // Bulk enable all
  const allOn = await routes.get('POST /api/preferences/boost')({ all: true });
  assert.equal(allOn.ok, true);
  assert.deepEqual(allOn.boost, {
    batchOps: true,
    ttftBoost: true,
    auditSaver: true,
  });
  rulesText = fs.readFileSync(paths.rulesFile, 'utf8');
  assert.match(rulesText, /boost_batch_search/);
  assert.doesNotMatch(rulesText, /boost_quick_outline/);
  assert.doesNotMatch(rulesText, /boost_compact_run/);
  assert.match(rulesText, /boost_read_image/);
  assert.match(rulesText, /boost_audit_status/);

  // Bulk disable all -> cleanly strips managed block while preserving existing rule
  const allOff = await routes.get('POST /api/preferences/boost')({ all: false });
  assert.equal(allOff.ok, true);
  assert.deepEqual(allOff.boost, {
    batchOps: false,
    ttftBoost: false,
    auditSaver: false,
  });
  rulesText = fs.readFileSync(paths.rulesFile, 'utf8');
  assert.match(rulesText, /My Existing Rule/);
  assert.equal(rulesText.includes(BOOST_RULES_START), false);
  assert.equal(rulesText.includes(BOOST_RULES_END), false);

  // Built-in boost illustration allowlist endpoint
  const benchRes = await routes.get('GET /api/asset')({ kind: 'boost', id: 'ttft-benchmark' });
  assert.equal(benchRes.status, 200);
  assert.equal(benchRes.contentType, 'image/jpeg');
  assert.ok(Buffer.isBuffer(benchRes.body));
  assert.equal(benchRes.body[0], 0xff);
  assert.equal(benchRes.body[1], 0xd8);
  assert.equal(benchRes.body[2], 0xff);

  const missingBench = await routes.get('GET /api/asset')({ kind: 'boost', id: '../logo.svg' });
  assert.equal(missingBench.status, 404);
});

test('boost_tools: 8.8KB Head-Tail folding, batch search, atomic edits, and concurrent checks', async (t) => {
  const { root } = makeTempPaths(t);
  const workDir = path.join(root, 'repo');
  fs.mkdirSync(workDir, { recursive: true });

  const jsFile = path.join(workDir, 'app.js');
  fs.writeFileSync(
    jsFile,
    [
      'export function alphaHelper(x) {',
      '  return x + 1;',
      '}',
      '',
      'export class BetaService {',
      '  run() { return alphaHelper(41); }',
      '}',
      '',
      'const gammaArrow = (v) => v * 2;',
    ].join('\r\n'),
    'utf8',
  );
  const pyFile = path.join(workDir, 'worker.py');
  fs.writeFileSync(pyFile, 'class QueueRunner:\n    pass\n\ndef compute_total(items):\n    return len(items)\n', 'utf8');

  // 1. Compact output strictly caps UTF-8 bytes <= 8800 and strips ANSI
  const noisy = `\x1b[31mERROR_HEAD_ROOT_CAUSE\x1b[0m\n${'middle noise line 0123456789\n'.repeat(600)}FINAL_SUMMARY_TAIL_OK`;
  const folded = compactTextOutput(noisy, { maxBytes: COMPACT_MAX_BYTES });
  assert.equal(folded.truncated, true);
  assert.ok(Buffer.byteLength(folded.text, 'utf8') <= COMPACT_MAX_BYTES);
  assert.equal(folded.text.includes('\x1b['), false);
  assert.match(folded.text, /ERROR_HEAD_ROOT_CAUSE/);
  assert.match(folded.text, /FINAL_SUMMARY_TAIL_OK/);

  // 2. Batch search (text + glob)
  const searchRes = await runBatchSearch({
    cwd: workDir,
    compact: true,
    queries: [
      { type: 'text', pattern: 'alphaHelper' },
      { type: 'glob', pattern: '*.py' },
    ],
  });
  assert.equal(searchRes.ok, true);
  assert.match(searchRes.text, /app\.js:1:/);
  assert.match(searchRes.text, /worker\.py/);

  // 3. Atomic multi-file edits: failed hunk leaves disk untouched; valid edit preserves CRLF
  const failEdit = await runApplyEdits({
    cwd: workDir,
    edits: [
      { path: 'app.js', hunks: [{ target: 'alphaHelper(41)', replacement: 'alphaHelper(99)' }] },
      { path: 'worker.py', hunks: [{ target: 'NON_EXISTENT_SYMBOL', replacement: 'nope' }] },
    ],
  });
  assert.equal(failEdit.ok, false);
  assert.equal(failEdit.filesModified, 0);
  assert.match(fs.readFileSync(jsFile, 'utf8'), /alphaHelper\(41\)/);

  const okEdit = await runApplyEdits({
    cwd: workDir,
    compact: true,
    edits: [{ path: 'app.js', hunks: [{ target: 'alphaHelper(41)', replacement: 'alphaHelper(99)' }] }],
    verify: 'node -e "console.log(123)"',
  });
  assert.equal(okEdit.ok, true);
  assert.equal(okEdit.filesModified, 1);
  const editedRaw = fs.readFileSync(jsFile, 'utf8');
  assert.match(editedRaw, /alphaHelper\(99\)/);
  assert.equal(editedRaw.includes('\r\n'), true, 'CRLF line endings must be preserved');

  // 4. Concurrent checks & standalone compact runner
  const chkRes = await runChecks({
    cwd: workDir,
    compact: true,
    commands: [
      { label: 'ok1', command: 'node -e "console.log(\'PASS_\' + \'VERBOSE_\' + \'HIDDEN\')"' },
      { label: 'ok2', command: 'node -e "process.exit(0)"' },
    ],
  });
  assert.equal(chkRes.ok, true);
  assert.equal(chkRes.passed, 2);
  assert.equal(chkRes.text.includes('PASS_VERBOSE_HIDDEN'), false, 'compact mode collapses passing stdout');
});

test('boost_mcp dynamically gates tools by user_prefs boost flags & works over stdio', async (t) => {
  const { paths } = makeTempPaths(t);
  let flags = { batchOps: false, ttftBoost: false, auditSaver: false };
  const dispatch = createBoostMcpDispatcher({ corePaths: paths, getBoostConfig: () => flags });

  // All OFF -> 0 tools exposed & calling returns isError
  let list = await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(list.result.tools.length, 0);

  const blocked = await dispatch({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'boost_batch_search', arguments: { queries: [{ pattern: 'x' }] } },
  });
  assert.equal(blocked.result.isError, true);

  // Removed legacy tools are never exposed even if legacy flags appear in user_prefs
  flags = { batchOps: false, compactOutput: true, outlineFirst: true, ttftBoost: false, auditSaver: false };
  list = await dispatch({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.deepEqual(list.result.tools, []);

  // Enable only batchOps -> exposes 3 batch tools
  flags = { batchOps: true, ttftBoost: false, auditSaver: false };
  list = await dispatch({ jsonrpc: '2.0', id: 30, method: 'tools/list' });
  assert.deepEqual(
    list.result.tools.map((x) => x.name),
    ['boost_batch_search', 'boost_apply_edits', 'boost_run_checks'],
  );

  // Enable only ttftBoost -> exposes boost_read_image
  flags = { batchOps: false, ttftBoost: true, auditSaver: false };
  list = await dispatch({ jsonrpc: '2.0', id: 31, method: 'tools/list' });
  assert.deepEqual(
    list.result.tools.map((x) => x.name),
    ['boost_read_image'],
  );

  // Enable only auditSaver -> exposes boost_audit_status
  flags = { batchOps: false, ttftBoost: false, auditSaver: true };
  list = await dispatch({ jsonrpc: '2.0', id: 32, method: 'tools/list' });
  assert.deepEqual(
    list.result.tools.map((x) => x.name),
    ['boost_audit_status'],
  );

  // Enable all 3 -> exposes all 5 active tools
  flags = { batchOps: true, ttftBoost: true, auditSaver: true };
  list = await dispatch({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
  assert.equal(list.result.tools.length, 5);

  // Real stdio subprocess initialize + tools/list
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [BOOST_MCP_PATH],
      {
        timeout: 8000,
        env: { ...process.env, AGY_MONITOR_PLUGIN_DATA_DIR: paths.pluginDataDir },
      },
      (err, out) => (err ? reject(err) : resolve(out)),
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) +
        '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) +
        '\n',
    );
    child.stdin.end();
  });
  const replies = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  assert.equal(replies.length, 2);
  assert.equal(replies[0].result.serverInfo.name, 'agy-monitor-boost-mcp');
  assert.equal(replies[0].result.capabilities?.tools?.listChanged, true);
  assert.deepEqual(replies[1].result.tools, [], 'fresh install defaults all boost tools OFF');

  // Hot notification: toggling user_prefs.json emits notifications/tools/list_changed
  await new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [BOOST_MCP_PATH],
      {
        timeout: 8000,
        env: { ...process.env, AGY_MONITOR_PLUGIN_DATA_DIR: paths.pluginDataDir },
      },
      (err) => {
        if (err && !err.killed) reject(err);
      },
    );
    let buf = '';
    let gotInit = false;
    let gotNotify = false;
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error('Timed out waiting for notifications/tools/list_changed'));
    }, 6000);
    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const l of lines) {
        const s = l.trim();
        if (!s) continue;
        const msg = JSON.parse(s);
        if (msg.id === 1 && !gotInit) {
          gotInit = true;
          fs.mkdirSync(path.dirname(paths.userPrefsFile), { recursive: true });
          fs.writeFileSync(
            paths.userPrefsFile,
            JSON.stringify({ boost: { batchOps: false, ttftBoost: true, auditSaver: false } }),
            'utf8',
          );
        } else if (msg.method === 'notifications/tools/list_changed' && !gotNotify) {
          gotNotify = true;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
        } else if (msg.id === 2) {
          clearTimeout(timer);
          try {
            assert.deepEqual(msg.result.tools.map((x) => x.name), ['boost_read_image']);
            child.stdin.end();
            resolve();
          } catch (e) {
            try { child.kill(); } catch {}
            reject(e);
          }
        }
      }
    });
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n',
    );
  });
});

test('Boost Tab UI: <=30 char rows, <=100 char modal intros, bulk toggles, hover preview -> click fullscreen modal', async () => {
  // 1. Copy constraints & HTML/bundle integrity
  assert.equal(BOOST_ITEMS.length, 3);
  for (const item of BOOST_ITEMS) {
    const rowLen = item.title.length + item.shortDesc.length;
    assert.ok(rowLen <= 30, `row "${item.title}${item.shortDesc}" exceeds 30 chars (${rowLen})`);
    assert.ok(item.intro.length <= 100, `modal intro for "${item.key}" exceeds 100 chars (${item.intro.length})`);
  }

  const html = fs.readFileSync(path.join(FRONTEND_DIR, 'index.html'), 'utf8');
  assert.match(html, /data-subnav="boost"/);
  assert.match(html, /id="panelBoost"/);
  assert.match(html, /id="boostEnableAllBtn"/);
  assert.match(html, /id="boostDisableAllBtn"/);
  assert.match(html, /id="boostHoverCard"/);
  assert.match(html, /id="boostDetailModal"/);

  const bundle = await buildFrontendBundle(FRONTEND_DIR);
  assert.equal(bundle.includes('createBoostHub'), true);
  assert.doesNotThrow(() => new vm.Script(bundle, { filename: 'bundle-with-boost.js' }));

  // 2. Interactive DOM verification for hover mini-card -> click fullscreen modal + bulk toggles
  function makeEl(id = '', attrs = {}) {
    const listeners = new Map();
    const classes = new Set();
    const el = {
      id,
      attrs: { ...attrs },
      hidden: id === 'boostHoverCard' || id === 'boostDetailModal',
      checked: false,
      disabled: false,
      textContent: '',
      className: '',
      style: {},
      offsetHeight: 110,
      classList: {
        toggle(c, force) {
          if (force) classes.add(c);
          else classes.delete(c);
        },
        contains(c) {
          return classes.has(c);
        },
      },
      getAttribute(k) {
        return el.attrs[k] ?? null;
      },
      setAttribute(k, v) {
        el.attrs[k] = String(v);
      },
      getBoundingClientRect() {
        return { left: 280, right: 300, top: 120, bottom: 140, width: 20, height: 20 };
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type) || [];
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch(type, ev = {}) {
        const event = { preventDefault() {}, stopPropagation() {}, target: el, ...ev };
        for (const fn of listeners.get(type) || []) fn(event);
      },
    };
    return el;
  }

  const toggles = BOOST_ITEMS.map((it) => makeEl(`toggle_${it.key}`, { 'data-boost-toggle': it.key }));
  const infoBtns = BOOST_ITEMS.map((it) => makeEl(`info_${it.key}`, { 'data-boost-info': it.key }));
  const panelEl = makeEl('panelBoost');
  panelEl.querySelectorAll = (sel) => {
    if (sel === '[data-boost-toggle]') return toggles;
    if (sel === '[data-boost-info]') return infoBtns;
    return [];
  };

  const elements = new Map(
    [
      panelEl,
      makeEl('boostCountBadge'),
      makeEl('boostEnableAllBtn'),
      makeEl('boostDisableAllBtn'),
      makeEl('boostHoverCard'),
      makeEl('boostHoverTitle'),
      makeEl('boostHoverText'),
      makeEl('boostHoverMedia'),
      makeEl('boostHoverImg'),
      makeEl('boostDetailModal'),
      makeEl('boostDetailTitle'),
      makeEl('boostDetailStatus'),
      makeEl('boostDetailText'),
      makeEl('boostDetailMedia'),
      makeEl('boostDetailImg'),
      makeEl('boostDetailCaption'),
      makeEl('boostDetailAudit'),
      makeEl('boostDetailAuditBadge'),
      makeEl('boostDetailAuditRefreshBtn'),
      makeEl('boostAudit4xVal'),
      makeEl('boostAuditS1Val'),
      makeEl('boostAuditS2Val'),
      makeEl('boostAuditS3Val'),
      makeEl('boostAuditSummary'),
      makeEl('boostDetailToggleBtn'),
      makeEl('boostDetailCloseBtn'),
    ].map((e) => [e.id, e]),
  );

  const docListeners = new Map();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    getElementById: (id) => elements.get(id) || null,
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener(t, fn) {
      const l = docListeners.get(t) || [];
      const i = l.indexOf(fn);
      if (i >= 0) l.splice(i, 1);
    },
  };
  globalThis.window = { innerWidth: 380, innerHeight: 700 };

  try {
    const sent = [];
    let auditFetchCount = 0;
    let currentBoost = {
      batchOps: false,
      ttftBoost: false,
      auditSaver: false,
    };
    const apiFetch = async (url, opts = {}) => {
      if (url === '/api/boost/audit-status') {
        auditFetchCount += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            level: 'warn',
            summary: '本次运行已触发 1 次 Stage 3 大模型复审',
            customAgents: { risk4x: false, installedPlugins: 5, hits: [] },
            stage1: { total: 20, allowed: 12, escalated: 8, allowPct: 60 },
            stage2: { calls: 8, triggered: 1, rateLimited429: 0 },
            stage3: { calls: 1, falsePositives: 1, totalChars: 300851 },
          }),
        };
      }
      const body = JSON.parse(opts.body);
      sent.push(body);
      if (typeof body.all === 'boolean') {
        currentBoost = {
          batchOps: body.all,
          ttftBoost: body.all,
          auditSaver: body.all,
        };
      } else {
        currentBoost = { ...currentBoost, ...body };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, boost: currentBoost }) };
    };

    const hub = createBoostHub({ apiFetch });

    // Initial state: all OFF
    assert.equal(elements.get('boostCountBadge').textContent, '0/3');
    assert.equal(elements.get('boostDisableAllBtn').disabled, true);
    assert.equal(elements.get('boostEnableAllBtn').disabled, false);

    // Hover info button -> side mini hover card shows
    infoBtns[0].dispatch('mouseenter');
    assert.equal(elements.get('boostHoverCard').hidden, false);
    assert.equal(elements.get('boostHoverTitle').textContent, '打包合并做');
    assert.equal(elements.get('boostHoverMedia').hidden, true);
    assert.equal(elements.get('boostDetailModal').hidden, true);

    // Click info button -> hover card hides, fullscreen modal opens with <= 100-char intro
    infoBtns[0].dispatch('click');
    assert.equal(elements.get('boostHoverCard').hidden, true);
    assert.equal(elements.get('boostDetailModal').hidden, false);
    assert.equal(elements.get('boostDetailTitle').textContent, '打包合并做');
    assert.equal(elements.get('boostDetailMedia').hidden, true);
    assert.ok(elements.get('boostDetailText').textContent.length <= 100);

    // Escape closes fullscreen modal
    for (const fn of docListeners.get('keydown') || []) fn({ key: 'Escape' });
    assert.equal(elements.get('boostDetailModal').hidden, true);

    // ttftBoost hover + fullscreen modal display benchmark image and support click zoom toggle
    infoBtns[1].dispatch('mouseenter');
    assert.equal(elements.get('boostHoverCard').hidden, false);
    assert.equal(elements.get('boostHoverMedia').hidden, false);
    assert.match(elements.get('boostHoverImg').src, /\/api\/asset\?kind=boost&id=ttft-benchmark$/);

    infoBtns[1].dispatch('click');
    assert.equal(elements.get('boostDetailModal').hidden, false);
    assert.equal(elements.get('boostDetailTitle').textContent, '首字优化');
    assert.equal(elements.get('boostDetailMedia').hidden, false);
    assert.match(elements.get('boostDetailImg').src, /\/api\/asset\?kind=boost&id=ttft-benchmark$/);
    assert.equal(elements.get('boostDetailCaption').hidden, false);
    assert.equal(elements.get('boostDetailImg').classList.contains('is-zoomed'), false);
    elements.get('boostDetailImg').dispatch('click');
    assert.equal(elements.get('boostDetailImg').classList.contains('is-zoomed'), true);
    elements.get('boostDetailImg').dispatch('click');
    assert.equal(elements.get('boostDetailImg').classList.contains('is-zoomed'), false);

    for (const fn of docListeners.get('keydown') || []) fn({ key: 'Escape' });
    assert.equal(elements.get('boostDetailModal').hidden, true);

    // auditSaver modal displays live audit telemetry panel and supports manual refresh
    infoBtns[2].dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(elements.get('boostDetailModal').hidden, false);
    assert.equal(elements.get('boostDetailTitle').textContent, '防审省额度');
    assert.equal(elements.get('boostDetailMedia').hidden, true);
    assert.equal(elements.get('boostDetailAudit').hidden, false);
    assert.equal(auditFetchCount, 1);
    assert.match(elements.get('boostAudit4xVal').textContent, /安全 1×/);
    assert.match(elements.get('boostAuditS1Val').textContent, /12\/20 \(60%\)/);
    assert.match(elements.get('boostAuditS3Val').textContent, /1 次 \(301K 字符\)/);
    elements.get('boostDetailAuditRefreshBtn').dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(auditFetchCount, 2);

    for (const fn of docListeners.get('keydown') || []) fn({ key: 'Escape' });
    assert.equal(elements.get('boostDetailModal').hidden, true);

    // Bulk Enable All & Disable All
    elements.get('boostEnableAllBtn').dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(sent.at(-1), { all: true });
    assert.equal(elements.get('boostCountBadge').textContent, '3/3');
    assert.equal(toggles.every((t) => t.checked === true), true);

    elements.get('boostDisableAllBtn').dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(sent.at(-1), { all: false });
    assert.equal(elements.get('boostCountBadge').textContent, '0/3');
    assert.equal(toggles.every((t) => t.checked === false), true);

    hub.destroy();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

function buildSyntheticPng(width, height) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const tBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([tBuf, data])), 0);
    return Buffer.concat([lenBuf, tBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  // Rich gradient + deterministic pseudo-noise so PNG stays large (~200KB+) while lossy WebP/JPEG shrinks dramatically
  let seed = 1337;
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const p = rowOff + 1 + x * 3;
      raw[p] = ((x * 255) / width + (seed & 15)) & 0xff;
      raw[p + 1] = ((y * 255) / height + ((seed >> 4) & 15)) & 0xff;
      raw[p + 2] = (((x + y) * 127) / (width + height) + ((seed >> 8) & 15)) & 0xff;
    }
  }
  const idat = zlib.deflateSync(raw, { level: 1 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('ttftBoost: boost_read_image compresses 1600x900 PNG to <=1280px WebP/JPEG, caches, blocks SVG, and returns MCP ImageContent', async (t) => {
  const { root, paths } = makeTempPaths(t);
  const imgPath = path.join(root, 'big_screenshot.png');
  const svgPath = path.join(root, 'evil.svg');
  const pngBuf = buildSyntheticPng(1600, 900);
  fs.writeFileSync(imgPath, pngBuf);
  fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');

  const hdr = inspectRasterImageHeader(pngBuf);
  assert.deepEqual(hdr, { mime: 'image/png', ext: 'png', width: 1600, height: 900 });

  const cacheDir = path.join(paths.pluginDataDir, 'ttft_image_cache');
  const first = await runOptimizeAndReadImages({
    paths: [imgPath, svgPath],
    maxEdge: 1280,
    quality: 78,
    format: 'webp',
    inline: true,
    cacheDir,
  });
  assert.equal(first.ok, true);
  assert.equal(first.count, 1);
  assert.equal(first.images[0].ok, true);
  assert.equal(first.images[1].ok, false, 'SVG must be rejected');
  assert.ok(first.images[0].mimeType === 'image/webp' || first.images[0].mimeType === 'image/jpeg');
  assert.ok(Math.max(first.images[0].width, first.images[0].height) <= 1280);
  assert.ok(
    first.images[0].optimizedBytes < first.images[0].originalBytes * 0.4,
    `Expected >60% size reduction, got ${first.images[0].originalBytes} -> ${first.images[0].optimizedBytes}`,
  );
  assert.equal(first.images[0].cached, false);
  assert.equal(first.content.length, 2);
  assert.equal(first.content[0].type, 'text');
  assert.equal(first.content[1].type, 'image');
  assert.equal(first.content[1].mimeType, first.images[0].mimeType);
  assert.ok(Buffer.from(first.content[1].data, 'base64').length === first.images[0].optimizedBytes);

  // Second call hits content-hash cache immediately
  const second = await runOptimizeAndReadImages({
    paths: [imgPath],
    maxEdge: 1280,
    quality: 78,
    format: 'webp',
    inline: false,
    cacheDir,
  });
  assert.equal(second.ok, true);
  assert.equal(second.images[0].cached, true);
  assert.equal(second.content.length, 1, 'inline=false returns text summary only');

  // Verify boost_mcp exposes boost_read_image only when ttftBoost=true and forwards ImageContent blocks
  const dispatch = createBoostMcpDispatcher({
    corePaths: paths,
    getBoostConfig: () => ({ batchOps: false, ttftBoost: true, auditSaver: false }),
  });
  const callRes = await dispatch({
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: { name: 'boost_read_image', arguments: { paths: [imgPath] } },
  });
  assert.equal(callRes.result.isError, undefined);
  assert.equal(callRes.result.content.length, 2);
  assert.equal(callRes.result.content[0].type, 'text');
  assert.equal(callRes.result.content[1].type, 'image');
});

test('auditSaver: inspectAuditTelemetry parses Stage 1/2/3 & ignores decimal 429, detects 4x agents/, and exposes HTTP + MCP status', async (t) => {
  const { root, paths } = makeTempPaths(t);
  const fakeHome = path.join(root, 'home');
  const pluginsRoot = path.join(paths.geminiConfigDir, 'plugins');
  fs.mkdirSync(path.join(pluginsRoot, 'safe-plugin'), { recursive: true });
  fs.writeFileSync(path.join(pluginsRoot, 'safe-plugin', 'plugin.json'), '{"name":"safe-plugin"}', 'utf8');

  const lsLogPath = path.join(root, 'language_server.log');
  fs.writeFileSync(
    lsLogPath,
    [
      'ERROR: logging before google.Init: I1129 03:06:32.205803 7313 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=false, reason="allowed_tool", duration=17.8µs',
      'ERROR: logging before google.Init: I1129 03:06:33.205803 7314 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=false, reason="allowed_tool", duration=12.1µs',
      'ERROR: logging before google.Init: I1129 03:06:39.135173 7556 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason="unsupported_tool: edit_file", duration=21.9µs',
      'ERROR: logging before google.Init: I1129 03:06:39.135683 7571 llm_monitor.go:712] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
      'ERROR: logging before google.Init: I1129 03:06:40.878612 7571 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=false, reason="", duration=1.7429296s',
      'ERROR: logging before google.Init: I1129 03:16:56.100000 26994 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason="unquoted_shell_operators", duration=31.2µs',
      'ERROR: logging before google.Init: I1129 03:16:57.610705 27093 llm_monitor.go:712] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
      'ERROR: logging before google.Init: I1129 03:16:58.898972 26994 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=true, reason="git checkout -- rules/AGENTS.md", duration=1.73883s',
      'ERROR: logging before google.Init: I1129 03:16:59.394565 27112 llm_monitor.go:636] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 300851',
      'ERROR: logging before google.Init: I1129 03:16:59.395088 27112 llm_monitor.go:712] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-4-hydrogen-sonar)',
      'ERROR: logging before google.Init: I1129 03:17:04.920290 27070 runner.go:961] Monitor severe_internal_risks_agy FINISHED: triggered=false, reason="", duration=6.0210268s',
    ].join('\n'),
    'utf8',
  );

  // 1. Clean plugins + Stage 3 false positive (and NO false-positive 429 from "1.7429296s")
  const cleanRes = await inspectAuditTelemetry({ lsLogPath, pluginsRoot, homeDir: fakeHome });
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.level, 'warn');
  assert.equal(cleanRes.customAgents.risk4x, false);
  assert.equal(cleanRes.customAgents.installedPlugins, 1);
  assert.equal(cleanRes.stage1.total, 4);
  assert.equal(cleanRes.stage1.allowed, 2);
  assert.equal(cleanRes.stage1.escalated, 2);
  assert.equal(cleanRes.stage1.allowPct, 50);
  assert.equal(cleanRes.stage2.calls, 2);
  assert.equal(cleanRes.stage2.triggered, 1);
  assert.equal(cleanRes.stage2.rateLimited429, 0, 'decimal duration containing 429 must never count as HTTP 429');
  assert.equal(cleanRes.stage3.calls, 1);
  assert.equal(cleanRes.stage3.falsePositives, 1);
  assert.equal(cleanRes.stage3.totalChars, 300851);
  assert.equal(cleanRes.stage3.last.time, '03:16:59');

  // 2. Genuine HTTP 429 + custom plugin agents/ dir triggers danger
  fs.appendFileSync(
    lsLogPath,
    '\nERROR: logging before google.Init: E1129 03:18:01.100000 28000 llm_monitor.go:725] LLM Monitor sir_flash_lite: HTTP 429 RESOURCE_EXHAUSTED\n',
    'utf8',
  );
  fs.mkdirSync(path.join(pluginsRoot, 'risky-plugin', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(pluginsRoot, 'risky-plugin', 'agents', 'custom.md'), '# custom', 'utf8');

  const dangerRes = await inspectAuditTelemetry({ lsLogPath, pluginsRoot, homeDir: fakeHome });
  assert.equal(dangerRes.level, 'danger');
  assert.equal(dangerRes.customAgents.risk4x, true);
  assert.equal(dangerRes.customAgents.hits[0].source, 'plugin:risky-plugin');
  assert.equal(dangerRes.stage2.rateLimited429, 1);

  // 3. HTTP route GET /api/boost/audit-status & MCP boost_audit_status tool
  paths.lsLogPath = lsLogPath;
  const store = createStorage(paths);
  const routes = createMonitorHandlers({ paths, storage: store });
  const httpRes = await routes.get('GET /api/boost/audit-status')({});
  assert.equal(httpRes.ok, true);
  assert.equal(httpRes.stage3.totalChars, 300851);
  assert.equal(httpRes.stage2.rateLimited429, 1);

  const dispatch = createBoostMcpDispatcher({
    corePaths: paths,
    getBoostConfig: () => ({
      batchOps: false,
      ttftBoost: false,
      auditSaver: true,
    }),
  });
  const mcpRes = await dispatch({
    jsonrpc: '2.0',
    id: 108,
    method: 'tools/call',
    params: { name: 'boost_audit_status', arguments: {} },
  });
  assert.equal(mcpRes.result.isError, undefined);
  assert.match(mcpRes.result.content[0].text, /防审省额度·只读自检/);
  assert.match(mcpRes.result.content[0].text, /300,851/);
});
