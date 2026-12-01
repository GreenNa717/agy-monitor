import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_GEMINI_NET_CONFIG,
  buildMihomoSplitOverride,
  compareCheckupWithBaseline,
  computeTrimmedMean,
  isIsolatedAiGroupName,
  normalizeGeminiNetConfig,
  sanitizePublicGeminiNetConfig,
} from '../sidecars/agy_monitor/backend/gemini_net_optimizer.mjs';
import { buildMainHookScript } from '../sidecars/agy_monitor/backend/hud_injector.mjs';
import { buildFrontendBundle } from '../sidecars/agy_monitor/backend/bundle_builder.mjs';
import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import { createStorage } from '../sidecars/agy_monitor/backend/storage.mjs';
import { createMonitorHandlers } from '../sidecars/agy_monitor/main.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, '../sidecars/agy_monitor/frontend');

test('gemini_net_optimizer: trimmed mean drops outliers cleanly, config defaults to follow & blocks non-loopback SSRF', () => {
  // 3-round outlier drop (matches real 342.5 / 385.8 / 746.2 spike)
  const stat3 = computeTrimmedMean([385.8, 342.5, 746.2]);
  assert.deepEqual(stat3.dropped, [746.2]);
  assert.deepEqual(stat3.kept, [342.5, 385.8]);
  assert.equal(stat3.mean, 364.1);

  // 3-round tight cluster keeps all 3 samples
  const tight3 = computeTrimmedMean([358.1, 327.0, 355.5]);
  assert.deepEqual(tight3.dropped, []);
  assert.equal(tight3.mean, 346.9);

  // 5-round Olympic trim drops min & max
  const stat5 = computeTrimmedMean([40, 85, 88, 91, 410]);
  assert.deepEqual(stat5.dropped, [40, 410]);
  assert.equal(stat5.mean, 88);

  // Defaults to follow mode (protects fixed IP / account warming)
  assert.equal(DEFAULT_GEMINI_NET_CONFIG.nodeMode, 'follow');
  const norm = normalizeGeminiNetConfig({
    nodeMode: 'invalid',
    clashControllerUrl: 'http://evil.example.com:9090',
    clashSecret: 'my-secret',
    pinCooldownMin: 5,
  });
  assert.equal(norm.nodeMode, 'follow');
  assert.equal(norm.clashControllerUrl, '', 'non-loopback controller URL must be rejected');
  assert.equal(norm.pinCooldownMin, 10, 'cooldown clamped to >=10m');

  const pub = sanitizePublicGeminiNetConfig(norm);
  assert.equal(pub.hasClashSecret, true);
  assert.equal(pub.clashSecret, undefined, 'secret must never leak in public config');

  // Isolated AI group matcher protects foreground groups
  assert.equal(isIsolatedAiGroupName('AGY-Gemini'), true);
  assert.equal(isIsolatedAiGroupName('🤖 AI'), true);
  assert.equal(isIsolatedAiGroupName('Google AI'), true);
  assert.equal(isIsolatedAiGroupName('GLOBAL'), false);
  assert.equal(isIsolatedAiGroupName('节点选择'), false);
  assert.equal(isIsolatedAiGroupName('流媒体'), false);
  assert.equal(isIsolatedAiGroupName('Proxy'), false);

  // Split-routing override covers Antigravity & Gemini endpoints
  const ov = buildMihomoSplitOverride({ groupName: 'AGY-Gemini' });
  assert.match(ov.jsOverride, /cloudcode-pa\.googleapis\.com/);
  assert.match(ov.jsOverride, /Antigravity\.exe/);
  assert.match(ov.yamlRules, /AGY-Gemini/);
});

test('gemini_net HTTP routes: follow mode NEVER switches nodes, auto mode switches isolated AI group with pin cooldown, checkup tracks baseline delta', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gnet-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paths = resolvePaths({
    appDataDir: path.join(dir, 'appData'),
    geminiConfigDir: path.join(dir, 'config'),
    pluginDataDir: path.join(dir, 'pluginData'),
    sidecarDataDir: path.join(dir, 'sidecarData'),
  });
  const storage = createStorage(paths);

  let warmRunning = false;
  const fakeWarmKeeper = {
    start() { warmRunning = true; },
    stop() { warmRunning = false; },
    getStatus() { return { active: warmRunning, connected: warmRunning, lastPingMs: warmRunning ? 85.4 : null, pingCount: warmRunning ? 3 : 0 }; },
  };

  let checkupSeq = 0;
  const fakeCheckupRunner = async () => {
    checkupSeq += 1;
    const coldMean = checkupSeq === 1 ? 364.1 : 255.0;
    return {
      ok: true,
      checkedAtMs: Date.now(),
      targetHost: 'daily-cloudcode-pa.googleapis.com',
      proxy: { mode: 'system', displayUrl: 'http://127.0.0.1:7897', tunInterfaces: [], doubleProxyRisk: false },
      h2: { okCount: 3, totalCount: 3, successRate: 100, coldTtfb: { mean: coldMean, dropped: [] }, warmTtfb: { mean: 87.3, dropped: [] } },
      h1: { okCount: 3, totalCount: 3, successRate: 100, coldTtfb: { mean: 346.9, dropped: [] }, warmTtfb: { mean: 90.5, dropped: [] } },
      warmPool: { mean: 85.4, samples: [85.4, 86.1, 84.7], dropped: [] },
      clash: { detected: true, authorized: true, isolatedGroups: [{ name: 'AGY-Gemini', now: 'HK-01', nodeCount: 2 }], selectedGroup: { name: 'AGY-Gemini', now: 'HK-01', nodeCount: 2 } },
      historicalTtft: { sampleCount: 5, trimmedMeanMs: 2400 },
      recommendations: [],
    };
  };

  let switchCalls = 0;
  const routes = createMonitorHandlers({
    paths,
    storage,
    geminiWarmKeeper: fakeWarmKeeper,
    geminiCheckupRunner: fakeCheckupRunner,
    clashGroupInspector: async () => ({
      detected: true,
      authorized: true,
      url: 'http://127.0.0.1:9097',
      mode: 'rule',
      isGlobalMode: false,
      isolatedGroups: [{ name: 'AGY-Gemini', now: 'HK-01', nodeCount: 2, nodes: ['HK-01', 'JP-01'] }],
      selectedGroup: { name: 'AGY-Gemini', now: 'HK-01', nodeCount: 2, nodes: ['HK-01', 'JP-01'] },
    }),
    clashGroupBenchmarker: async () => ({
      ok: true,
      groupName: 'AGY-Gemini',
      testedCount: 2,
      results: [
        { name: 'JP-01', ok: true, successRate: 100, meanMs: 92.0 },
        { name: 'HK-01', ok: true, successRate: 100, meanMs: 280.0 },
      ],
      bestNode: { name: 'JP-01', ok: true, successRate: 100, meanMs: 92.0 },
    }),
    clashNodeSwitcher: async () => {
      switchCalls += 1;
      return { ok: true, status: 204 };
    },
  });

  // 1. Default follow mode: even with applyBest=true, NEVER switches nodes
  const followRes = await routes.get('POST /api/network/gemini/clash/nodes')({ applyBest: true });
  assert.equal(followRes.ok, true);
  assert.equal(followRes.switched, false);
  assert.equal(followRes.blockedReason, 'follow_mode');
  assert.equal(switchCalls, 0);

  // 2. Opt into auto mode -> switches isolated AI group once, then respects pin cooldown
  const cfgRes = await routes.get('POST /api/network/gemini/config')({ nodeMode: 'auto', warmKeepAlive: true });
  assert.equal(cfgRes.ok, true);
  assert.equal(cfgRes.config.nodeMode, 'auto');
  assert.equal(warmRunning, true);

  const autoRes1 = await routes.get('POST /api/network/gemini/clash/nodes')({ applyBest: true });
  assert.equal(autoRes1.switched, true);
  assert.equal(autoRes1.switchedTo, 'JP-01');
  assert.equal(switchCalls, 1);

  const autoRes2 = await routes.get('POST /api/network/gemini/clash/nodes')({ applyBest: true });
  assert.equal(autoRes2.switched, false);
  assert.equal(autoRes2.blockedReason, 'pin_cooldown');
  assert.equal(switchCalls, 1);

  // 3. Baseline save & after-optimization delta comparison
  const ck1 = await routes.get('POST /api/network/gemini/checkup')({ saveAsBaseline: true });
  assert.equal(ck1.baselineSaved, true);
  const ck2 = await routes.get('POST /api/network/gemini/checkup')({});
  assert.equal(ck2.comparison.h2Cold.baselineMs, 364.1);
  assert.equal(ck2.comparison.h2Cold.currentMs, 255.0);
  assert.ok(ck2.comparison.h2Cold.deltaMs < 0);

  // 4. Main hook disable-quic & frontend bundle compile cleanly
  assert.match(buildMainHookScript(), /appendSwitch\('disable-quic'\)/);
  const bundle = await buildFrontendBundle(FRONTEND_DIR);
  assert.doesNotThrow(() => new vm.Script(bundle, { filename: 'bundle-gemini-net.js' }));
  const html = fs.readFileSync(path.join(FRONTEND_DIR, 'index.html'), 'utf8');
  assert.match(html, /id="otherGeminiNetCard"/);
  assert.match(html, /data-gnet-mode="follow"/);
  assert.match(html, /data-gnet-mode="auto"/);
});
