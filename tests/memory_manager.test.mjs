import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import { createStorage } from '../sidecars/agy_monitor/backend/storage.mjs';
import {
  HOST_RECLAIM_ACK_NAME,
  HOST_RECLAIM_REQ_NAME,
  buildHostSlimSpecKey,
  buildZeroInvasiveGoEnvScript,
  classifyMemorySnapshot,
  createMemoryManager,
  normalizeHostMemorySlim,
} from '../sidecars/agy_monitor/backend/memory_manager.mjs';
import { buildMainHookScript } from '../sidecars/agy_monitor/backend/hud_injector.mjs';
import { buildFrontendBundle } from '../sidecars/agy_monitor/backend/bundle_builder.mjs';
import { createMonitorHandlers } from '../sidecars/agy_monitor/main.mjs';

async function makeTempEnv() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-mem-test-'));
  const pluginDataDir = path.join(tmpDir, 'plugin_data');
  const conversationsDir = path.join(tmpDir, 'conversations');
  await fs.mkdir(pluginDataDir, { recursive: true });
  await fs.mkdir(conversationsDir, { recursive: true });
  const paths = resolvePaths({
    pluginDataDir,
    conversationsDir,
    brainDir: path.join(tmpDir, 'brain'),
  });
  const storage = createStorage(paths);
  return {
    tmpDir,
    paths,
    storage,
    async cleanup() {
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

test('classifyMemorySnapshot groups host main, renderers, language_server, pluginSelf, and diagnostics accurately', () => {
  const rawSnap = {
    ok: true,
    ts: 1795525000000,
    supportedScope: 'full-windows',
    system: { totalMb: 16177, availableMb: 620, loadPct: 96 },
    processes: [
      {
        pid: 37280,
        ppid: 48608,
        name: 'Antigravity',
        hasMainWindow: false,
        uiaLoaded: true,
        privateWsMb: 1795.3,
        workingSetMb: 1931.4,
        privateCommitMb: 3421.6,
        uptimeSec: 25441,
      },
      {
        pid: 48936,
        ppid: 37280,
        name: 'Antigravity',
        hasMainWindow: false,
        uiaLoaded: false,
        privateWsMb: 494.0,
        workingSetMb: 567.1,
        privateCommitMb: 590.1,
        uptimeSec: 25440,
      },
      {
        pid: 18036,
        ppid: 37280,
        name: 'Antigravity',
        hasMainWindow: false,
        uiaLoaded: false,
        privateWsMb: 237.9,
        workingSetMb: 286.5,
        privateCommitMb: 682.4,
        uptimeSec: 25441,
      },
      {
        pid: 12304,
        ppid: 37280,
        name: 'language_server',
        hasMainWindow: false,
        uiaLoaded: false,
        privateWsMb: 771.0,
        workingSetMb: 827.5,
        privateCommitMb: 927.7,
        uptimeSec: 25441,
      },
      {
        pid: 13408,
        ppid: 42784,
        name: 'agy_backdrop',
        hasMainWindow: false,
        uiaLoaded: false,
        privateWsMb: 370.2,
        workingSetMb: 398.0,
        privateCommitMb: 945.2,
        uptimeSec: 42489,
      },
      {
        pid: 9001,
        ppid: 37280,
        name: 'node',
        hasMainWindow: false,
        uiaLoaded: false,
        privateWsMb: 45.5,
        workingSetMb: 62.0,
        privateCommitMb: 54.0,
        uptimeSec: 3600,
      },
      {
        pid: 9002,
        ppid: 37280,
        name: 'node',
        hasMainWindow: false,
        uiaLoaded: false,
        privateWsMb: 60.0,
        workingSetMb: 70.0,
        privateCommitMb: 75.0,
        uptimeSec: 3600,
      },
    ],
  };

  const result = classifyMemorySnapshot(rawSnap, {
    extraPidSet: new Set([9001]),
    largestConvDb: { convId: 'conv-huge', sizeBytes: 150 * 1024 * 1024, sizeMb: 150.0 },
    zeroUiaMode: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.level, 'high');
  assert.equal(result.groups.hostMain.count, 1);
  assert.equal(result.groups.hostMain.privateWsMb, 1795.3);
  assert.equal(result.groups.hostMain.uiaLoaded, true);
  assert.equal(result.groups.hostRenderers.count, 2);
  assert.equal(result.groups.hostRenderers.privateWsMb, 731.9);
  assert.equal(result.groups.languageServer.count, 1);
  assert.equal(result.groups.languageServer.privateWsMb, 771);
  assert.equal(result.groups.pluginSelf.count, 2);
  assert.equal(result.groups.pluginSelf.privateWsMb, 415.7);
  assert.equal(result.groups.otherExtensions.count, 1);
  assert.equal(result.groups.otherExtensions.privateWsMb, 60);
  assert.equal(result.topProcesses[0].pid, 37280);

  const diagIds = new Set(result.diagnostics.map((d) => d.id));
  assert.ok(diagIds.has('uia_axtree_loaded'));
  assert.ok(diagIds.has('companion_bloat'));
  assert.ok(diagIds.has('large_conv_db'));
  assert.ok(diagIds.has('high_system_pressure'));
  const uiaDiag = result.diagnostics.find((d) => d.id === 'uia_axtree_loaded');
  assert.equal(uiaDiag.code, 'uia_active_restart_hint');
});

test('memory HTTP routes persist zeroUiaMode/memoryGuard settings, trim memory, and run auto-guard safely', async () => {
  const env = await makeTempEnv();
  try {
    let currentMainMb = 2100;
    let trimCalls = 0;
    let restartCalls = 0;
    let shrinkCalls = 0;

    const mockDriver = {
      async captureSnapshot() {
        return {
          ok: true,
          ts: Date.now(),
          supportedScope: 'full-windows',
          system: { totalMb: 16384, availableMb: 2048, loadPct: 87 },
          processes: [
            {
              pid: 1001,
              ppid: 1,
              name: 'Antigravity',
              hasMainWindow: true,
              uiaLoaded: false,
              privateWsMb: currentMainMb,
              workingSetMb: currentMainMb + 80,
              privateCommitMb: currentMainMb + 400,
              uptimeSec: 1200,
            },
            {
              pid: 1002,
              ppid: 1001,
              name: 'agy_backdrop',
              hasMainWindow: false,
              uiaLoaded: false,
              privateWsMb: 38.5,
              workingSetMb: 52.0,
              privateCommitMb: 44.0,
              uptimeSec: 1200,
            },
          ],
        };
      },
      async trimMemory() {
        trimCalls += 1;
        const before = currentMainMb + 38.5;
        currentMainMb = 920;
        const after = currentMainMb + 38.5;
        return {
          ok: true,
          trimmedCount: 2,
          failedCount: 0,
          beforeTotalPrivateWsMb: before,
          afterTotalPrivateWsMb: after,
          freedMb: Math.round((before - after) * 10) / 10,
          snapshot: await mockDriver.captureSnapshot(),
        };
      },
      async restartCompanions() {
        restartCalls += 1;
      },
    };

    const manager = createMemoryManager({
      paths: env.paths,
      storage: env.storage,
      onShrinkInternal: () => {
        shrinkCalls += 1;
      },
      driver: mockDriver,
    });

    const routes = createMonitorHandlers({
      paths: env.paths,
      storage: env.storage,
      memoryManager: manager,
    });

    // 1. Default status & defaults persistence
    const initialStatus = await routes.get('GET /api/memory/status')({ force: '1' });
    assert.equal(initialStatus.ok, true);
    assert.equal(initialStatus.settings.zeroUiaMode, false);
    assert.equal(initialStatus.settings.memoryGuard.autoTrimEnabled, true);
    assert.equal(initialStatus.settings.memoryGuard.thresholdMb, 1800);
    assert.equal(initialStatus.summary.totalPrivateWsMb, 2138.5);

    // 2. Update settings & verify disk persistence across themes.json + user_prefs.json
    const updated = await routes.get('POST /api/memory/settings')({
      zeroUiaMode: true,
      autoTrimEnabled: true,
      thresholdMb: 1500,
      intervalMin: 15,
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.settings.zeroUiaMode, true);
    assert.equal(updated.settings.memoryGuard.thresholdMb, 1500);
    assert.equal(updated.settings.memoryGuard.intervalMin, 15);

    const savedThemes = await env.storage.getThemes();
    const savedPrefs = await env.storage.getPrefs();
    assert.equal(savedThemes.zeroUiaMode, true);
    assert.equal(savedPrefs.memoryGuard.thresholdMb, 1500);

    // 3. Auto-guard tick triggers because 2138.5 MB >= 1500 MB threshold
    const guardRes1 = await manager.runAutoGuardTick();
    assert.equal(guardRes1.triggered, true);
    assert.equal(trimCalls, 1);
    assert.equal(shrinkCalls, 1);
    assert.equal(guardRes1.result.optimize.freedMb, 1180);

    // 4. Second auto-guard tick is skipped due to cooldown
    const guardRes2 = await manager.runAutoGuardTick();
    assert.equal(guardRes2.triggered, false);
    assert.equal(guardRes2.reason, 'cooldown');

    // 5. Manual optimize & restart companions routes
    currentMainMb = 1400;
    const optRes = await routes.get('POST /api/memory/optimize')({});
    assert.equal(optRes.ok, true);
    assert.equal(trimCalls, 2);
    assert.equal(optRes.optimize.freedMb, 480);

    const restartRes = await routes.get('POST /api/memory/restart-companions')({});
    assert.equal(restartRes.ok, true);
    assert.equal(restartCalls, 1);
  } finally {
    await env.cleanup();
  }
});

test('expanded onShrinkInternal invokes optional HUD/CDP cache clearers, prunes sessions_meta, and liteMode preference plumbing propagates to HUD/CDP', async () => {
  const env = await makeTempEnv();
  try {
    // Seed brainDir with one existing session
    await fs.mkdir(path.join(env.paths.brainDir, 'conv-alive'), { recursive: true });

    const nowMs = Date.now();
    const veryOldMs = nowMs - 120 * 24 * 3600 * 1000;
    const orphanOldMs = nowMs - 3 * 3600 * 1000;
    const staleLastSeen = {
      'conv-alive': nowMs - 1000,
      'conv-fav': veryOldMs,
      'conv-expired': veryOldMs,
      'conv-orphan': orphanOldMs,
    };
    const staleAgents = {
      'conv-alive': nowMs - 1000,
      'agent-expired': veryOldMs,
      'agent-orphan': orphanOldMs,
    };
    await env.storage.updateSessionsMeta({
      favoriteIds: ['conv-fav'],
      favoriteTitles: {
        'conv-fav': 'Kept Favorite',
        'conv-unfavorited-orphan': 'Should Be Pruned',
      },
      lastSeenModifiedMs: staleLastSeen,
      lastSeenByConv: staleLastSeen,
      lastSeenByAgent: staleAgents,
    });

    const calls = {
      hudClear: 0,
      cdpClearMod: 0,
      cdpClearInst: 0,
      progressPrune: 0,
      workerShrink: 0,
      stagedArgs: [],
      cdpSyncArgs: [],
    };

    const mockHudInjectorMod = {
      clearHudInjectorCaches() {
        calls.hudClear += 1;
      },
      async stageLiveHudAssets(_paths, themes, opts) {
        calls.stagedArgs.push({ themeLite: themes?.liteMode, optLite: opts?.liteMode });
      },
    };
    const mockCdpBridgeMod = {
      clearCdpBridgeCaches() {
        calls.cdpClearMod += 1;
      },
    };
    const mockCdpBridge = {
      clearCaches() {
        calls.cdpClearInst += 1;
      },
      async sync(themes, opts) {
        calls.cdpSyncArgs.push({ themeLite: themes?.liteMode, optLite: opts?.liteMode, lang: opts?.hostLanguage });
        return { connected: false, styleApplied: false };
      },
      async syncHostLanguage() {
        return { connected: false };
      },
      getStatus() {
        return { connected: false };
      },
      isHudInjected() {
        return false;
      },
    };
    const mockHudPublisher = {
      pruneProgressCache() {
        calls.progressPrune += 1;
      },
      refreshFromDb() {
        return Promise.resolve();
      },
      writePayload() {
        return Promise.resolve();
      },
    };
    const mockMemDriver = {
      async captureSnapshot() {
        return {
          ok: true,
          ts: Date.now(),
          supportedScope: 'full-windows',
          system: { totalMb: 16384, availableMb: 8192, loadPct: 50 },
          processes: [],
        };
      },
      async trimMemory() {
        return {
          ok: true,
          trimmedCount: 1,
          failedCount: 0,
          beforeTotalPrivateWsMb: 300,
          afterTotalPrivateWsMb: 200,
          freedMb: 100,
          snapshot: await mockMemDriver.captureSnapshot(),
        };
      },
    };

    const routes = createMonitorHandlers({
      paths: env.paths,
      storage: env.storage,
      hudPublisher: mockHudPublisher,
      cdpBridge: mockCdpBridge,
      memoryDriver: mockMemDriver,
      shrinkWorkerMemory: () => {
        calls.workerShrink += 1;
      },
      hudInjectorModule: mockHudInjectorMod,
      cdpBridgeModule: mockCdpBridgeMod,
    });

    // 1. Trigger POST /api/memory/optimize -> invokes all shrink hooks + prunes sessions_meta.json
    const optRes = await routes.get('POST /api/memory/optimize')({});
    assert.equal(optRes.ok, true);
    assert.equal(calls.hudClear, 1);
    assert.equal(calls.cdpClearMod, 1);
    assert.equal(calls.cdpClearInst, 1);
    assert.equal(calls.progressPrune, 1);
    assert.equal(calls.workerShrink, 1);

    const metaAfter = await env.storage.getSessionsMeta();
    assert.equal(metaAfter.favoriteTitles['conv-fav'], 'Kept Favorite');
    assert.equal('conv-unfavorited-orphan' in metaAfter.favoriteTitles, false);
    assert.equal('conv-alive' in metaAfter.lastSeenByConv, true);
    assert.equal('conv-fav' in metaAfter.lastSeenByConv, true, 'Favorited conv must be preserved');
    assert.equal('conv-expired' in metaAfter.lastSeenByConv, false);
    assert.equal('conv-orphan' in metaAfter.lastSeenByConv, false);
    assert.equal('agent-expired' in metaAfter.lastSeenByAgent, false);
    assert.equal('agent-orphan' in metaAfter.lastSeenByAgent, false);

    // 2. Verify pruneSessionsMeta enforces maxSeenConvs cap while keeping newest + favorites
    const bulkSeen = { 'conv-fav': 10 };
    for (let i = 1; i <= 25; i += 1) {
      bulkSeen[`conv-bulk-${i}`] = nowMs - (30 - i) * 1000;
    }
    await env.storage.updateSessionsMeta({ lastSeenModifiedMs: bulkSeen, lastSeenByConv: bulkSeen });
    const pruneRes = await env.storage.pruneSessionsMeta({ maxSeenConvs: 8, nowMs });
    assert.equal(pruneRes.pruned, true);
    const cappedMeta = await env.storage.getSessionsMeta();
    assert.equal(Object.keys(cappedMeta.lastSeenByConv).length, 8);
    assert.equal('conv-fav' in cappedMeta.lastSeenByConv, true);
    assert.equal('conv-bulk-25' in cappedMeta.lastSeenByConv, true);
    assert.equal('conv-bulk-1' in cappedMeta.lastSeenByConv, false);

    // 3. Opt-in liteMode preference plumbing: default false -> POST /api/preferences/lite-mode -> HUD & CDP refresh
    const prefsDefault = await routes.get('GET /api/preferences')({});
    assert.equal(prefsDefault.liteMode, false);

    const enableRes = await routes.get('POST /api/preferences/lite-mode')({ enabled: true });
    assert.equal(enableRes.ok, true);
    assert.equal(enableRes.liteMode, true);
    assert.equal((await env.storage.getPrefs()).liteMode, true);
    assert.equal((await routes.get('GET /api/preferences')({})).liteMode, true);
    assert.deepEqual(calls.stagedArgs[0], { themeLite: true, optLite: true });
    assert.equal(calls.cdpSyncArgs[0].themeLite, true);
    assert.equal(calls.cdpSyncArgs[0].optLite, true);

    const disableRes = await routes.get('POST /api/preferences/lite-mode')({ enabled: false });
    assert.equal(disableRes.ok, true);
    assert.equal(disableRes.liteMode, false);
    assert.equal((await env.storage.getPrefs()).liteMode, false);
    assert.deepEqual(calls.stagedArgs[1], { themeLite: false, optLite: false });
  } finally {
    await env.cleanup();
  }
});

test('host deep memory slimming: Go/GPU/V8 config, zero-invasive Go env commands, language_server/extension diagnostics, and live host cache reclaim handshake', async () => {
  const env = await makeTempEnv();
  try {
    // 1. Normalization & zero-invasive Go command builder
    const norm = normalizeHostMemorySlim({ enabled: true, goMemLimitMb: 384, goGcPercent: 40, gpuMemLimitMb: 256, v8MaxOldSpaceMb: 768 });
    assert.equal(norm.enabled, true);
    assert.equal(norm.goMemLimitMb, 384);
    assert.equal(buildHostSlimSpecKey(norm), 'on|go:384:40|gpu:256|v8:768');
    const goEnv = buildZeroInvasiveGoEnvScript(norm);
    assert.match(goEnv.winEnableCmd, /GOMEMLIMIT','384MiB'/);
    assert.match(goEnv.winEnableCmd, /GOGC','40'/);
    assert.match(goEnv.winDisableCmd, /\$null/);

    // 2. Live main-hook heartbeat + simulated host_mem_reclaim_ack handshake
    await fs.writeFile(
      env.paths.nativeHudStatusFile,
      JSON.stringify({
        version: '2.3.3',
        pid: 1234,
        mountedCount: 1,
        hostSlimActive: false,
        hostSlimStartupKey: 'off',
        updatedAtMs: Date.now(),
      }),
      'utf8',
    );
    await env.storage.updatePrefs({ antiBanLevel: 'high' });

    const fakeSnap = {
      ok: true,
      ts: Date.now(),
      supportedScope: 'full-windows',
      system: { totalMb: 16384, availableMb: 4096, loadPct: 75 },
      processes: [
        { pid: 100, ppid: 1, name: 'Antigravity', hasMainWindow: true, uiaLoaded: false, privateWsMb: 300, workingSetMb: 340, privateCommitMb: 420, uptimeSec: 600 },
        { pid: 200, ppid: 100, name: 'language_server', hasMainWindow: false, uiaLoaded: false, privateWsMb: 720, workingSetMb: 750, privateCommitMb: 920, uptimeSec: 600 },
        { pid: 301, ppid: 100, name: 'node', hasMainWindow: false, uiaLoaded: false, privateWsMb: 60, workingSetMb: 65, privateCommitMb: 70, uptimeSec: 600 },
        { pid: 302, ppid: 100, name: 'node', hasMainWindow: false, uiaLoaded: false, privateWsMb: 60, workingSetMb: 65, privateCommitMb: 70, uptimeSec: 600 },
        { pid: 303, ppid: 100, name: 'node', hasMainWindow: false, uiaLoaded: false, privateWsMb: 60, workingSetMb: 65, privateCommitMb: 70, uptimeSec: 600 },
        { pid: 304, ppid: 100, name: 'node', hasMainWindow: false, uiaLoaded: false, privateWsMb: 60, workingSetMb: 65, privateCommitMb: 70, uptimeSec: 600 },
      ],
    };

    const mgr = createMemoryManager({
      paths: env.paths,
      storage: env.storage,
      driver: {
        captureSnapshot: async () => fakeSnap,
        trimMemory: async () => ({
          ok: true,
          trimmedCount: 6,
          failedCount: 0,
          beforeTotalPrivateWsMb: 1260,
          afterTotalPrivateWsMb: 980,
          freedMb: 280,
          snapshot: fakeSnap,
        }),
      },
    });
    const routes = createMonitorHandlers({ paths: env.paths, storage: env.storage, memoryManager: mgr });

    // Diagnostics catch both language_server bloat & heavy extensions
    const st0 = await routes.get('GET /api/memory/status')({ force: '1' });
    assert.ok(st0.diagnostics.some((d) => d.code === 'language_server_enable_slim'));
    assert.ok(st0.diagnostics.some((d) => d.code === 'heavy_extensions'));

    // Persist hostSlim via /api/memory/settings -> runtime reports needsRestart=true
    const upd = await routes.get('POST /api/memory/settings')({
      hostSlim: { enabled: true, goMemLimitMb: 512, gpuMemLimitMb: 256, v8MaxOldSpaceMb: 1024 },
    });
    assert.equal(upd.ok, true);
    assert.equal(upd.status.settings.hostSlim.enabled, true);
    assert.equal(upd.status.settings.hostSlim.gpuMemLimitMb, 256);
    assert.equal(upd.status.hostSlimRuntime.needsRestart, true);

    // Simulate Electron main process answering host_mem_reclaim_req.json
    const reqFile = path.join(env.paths.pluginDataDir, HOST_RECLAIM_REQ_NAME);
    const ackFile = path.join(env.paths.pluginDataDir, HOST_RECLAIM_ACK_NAME);
    const responder = (async () => {
      for (let i = 0; i < 30; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        try {
          const raw = await fs.readFile(reqFile, 'utf8');
          const req = JSON.parse(raw);
          if (req?.nonce) {
            await fs.writeFile(
              ackFile,
              JSON.stringify({
                nonce: req.nonce,
                ok: true,
                clearedHttpCache: true,
                clearedCodeCache: true,
                clearedWebContents: 3,
                ranMainGc: true,
                reclaimedAtMs: Date.now(),
              }),
              'utf8',
            );
            return;
          }
        } catch {}
      }
    })();

    const optRes = await routes.get('POST /api/memory/optimize')({});
    await responder;
    assert.equal(optRes.ok, true);
    assert.equal(optRes.optimize.hostReclaim.ok, true);
    assert.equal(optRes.optimize.hostReclaim.clearedHttpCache, true);
    assert.equal(optRes.optimize.hostReclaim.clearedWebContents, 3);

    // Verify Electron main hook script & frontend bundle contracts
    const hookSrc = buildMainHookScript();
    assert.doesNotThrow(() => new Function(hookSrc));
    assert.match(hookSrc, /process\.env\.GOMEMLIMIT/);
    assert.match(hookSrc, /force-gpu-mem-available-mb/);
    assert.match(hookSrc, /--optimize-for-size/);
    assert.match(hookSrc, /clearCodeCaches/);
    assert.match(hookSrc, /setBackgroundThrottling\(true\)/);

    const frontendDir = fileURLToPath(new URL('../sidecars/agy_monitor/frontend', import.meta.url));
    const bundle = await buildFrontendBundle(frontendDir);
    assert.equal(bundle.includes('memHostSlimToggle'), true);
  } finally {
    await env.cleanup();
  }
});

test('auto memory guard bypasses 10-min normal cooldown under emergency multi-browser / 97% RAM pressure', async () => {
  const env = await makeTempEnv();
  try {
    await env.storage.updatePrefs({
      memoryGuard: { autoTrimEnabled: true, thresholdMb: 1800, intervalMin: 10 },
    });
    let trimCalls = 0;
    let currentSnap = {
      ok: true,
      ts: Date.now(),
      supportedScope: 'full-windows',
      system: { totalMb: 16384, availableMb: 4200, loadPct: 74 },
      processes: [
        { pid: 100, ppid: 1, name: 'Antigravity', hasMainWindow: true, privateWsMb: 500, workingSetMb: 550, privateCommitMb: 700, uptimeSec: 300 },
        { pid: 101, ppid: 100, name: 'Antigravity', hasMainWindow: false, privateWsMb: 1500, workingSetMb: 1600, privateCommitMb: 1900, uptimeSec: 300 },
      ],
    };
    const mgr = createMemoryManager({
      paths: env.paths,
      storage: env.storage,
      driver: {
        captureSnapshot: async () => currentSnap,
        trimMemory: async () => {
          trimCalls += 1;
          return {
            ok: true,
            trimmedCount: currentSnap.processes.length,
            failedCount: 0,
            beforeTotalPrivateWsMb: 2000,
            afterTotalPrivateWsMb: 1200,
            freedMb: 800,
            snapshot: currentSnap,
          };
        },
      },
    });

    // 1. First normal threshold trigger succeeds
    const t0 = Date.now();
    const r1 = await mgr.runAutoGuardTick({ nowMs: t0 });
    assert.equal(r1.triggered, true);
    assert.equal(r1.emergency, false);
    assert.equal(trimCalls, 1);

    // 2. 60s later under non-emergency load (74% RAM) -> still blocked by 10-min normal cooldown
    const r2 = await mgr.runAutoGuardTick({ nowMs: t0 + 60_000 });
    assert.equal(r2.triggered, false);
    assert.equal(r2.reason, 'cooldown');
    assert.equal(trimCalls, 1);

    // 3. 15s later under 97% RAM emergency -> still obeys 45s anti-thrash emergency cooldown
    currentSnap = {
      ok: true,
      ts: Date.now(),
      supportedScope: 'full-windows',
      system: { totalMb: 16384, availableMb: 331, loadPct: 97 },
      processes: [
        { pid: 100, ppid: 1, name: 'Antigravity', hasMainWindow: true, privateWsMb: 68, workingSetMb: 80, privateCommitMb: 250, uptimeSec: 600 },
        ...Array.from({ length: 28 }, (_, i) => ({
          pid: 200 + i,
          ppid: 100,
          name: 'Antigravity',
          hasMainWindow: false,
          privateWsMb: 100,
          workingSetMb: 120,
          privateCommitMb: 155,
          uptimeSec: 120,
        })),
      ],
    };
    const r3 = await mgr.runAutoGuardTick({ nowMs: t0 + 15_000 });
    assert.equal(r3.triggered, false);
    assert.equal(r3.reason, 'cooldown');

    // 4. 60s later under 97% RAM + 28 browser renderers -> bypasses 10-min cooldown and trims immediately!
    const r4 = await mgr.runAutoGuardTick({ nowMs: t0 + 60_000 });
    assert.equal(r4.triggered, true);
    assert.equal(r4.emergency, true);
    assert.equal(trimCalls, 2);
    assert.equal(r4.result.status.autoGuardStats.autoRunCount, 2);
    assert.equal(r4.result.status.autoGuardStats.emergencyAutoCount, 1);
  } finally {
    await env.cleanup();
  }
});
