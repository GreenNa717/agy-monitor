import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { runPendingAsarWorker } from '../sidecars/agy_monitor/backend/asar_apply_worker.mjs';
import { buildFrontendBundle } from '../sidecars/agy_monitor/backend/bundle_builder.mjs';
import {
  buildMainHookScript,
  computeAsarIntegrity,
  inspectNativeHudState,
  installNativeHud,
  restoreStockAsar,
} from '../sidecars/agy_monitor/backend/hud_injector.mjs';
import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import { createQuotaClient } from '../sidecars/agy_monitor/backend/quota.mjs';
import {
  createOwnerLsWatchdog,
  createSidecarLeaderLease,
  selectOrphanedSidecarTargets,
} from '../sidecars/agy_monitor/backend/sidecar_lifecycle.mjs';
import { createStorage } from '../sidecars/agy_monitor/backend/storage.mjs';
import { createMonitorHandlers } from '../sidecars/agy_monitor/main.mjs';

function buildSyntheticAsar(filesMap) {
  const root = { files: {} };
  const chunks = [];
  let offset = 0;

  for (const [relPath, content] of Object.entries(filesMap)) {
    const segs = relPath.split('/').filter(Boolean);
    let cur = root;
    for (let i = 0; i < segs.length - 1; i += 1) {
      if (!cur.files[segs[i]]) cur.files[segs[i]] = { files: {} };
      cur = cur.files[segs[i]];
    }
    const leaf = segs[segs.length - 1];
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    cur.files[leaf] = {
      size: buf.length,
      offset: String(offset),
      integrity: computeAsarIntegrity(buf),
    };
    chunks.push(buf);
    offset += buf.length;
  }

  const jsonBuf = Buffer.from(JSON.stringify(root), 'utf8');
  const alignedLen = (jsonBuf.length + 3) & ~3;
  const headerBuf = Buffer.alloc(16 + alignedLen);
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(alignedLen + 8, 4);
  headerBuf.writeUInt32LE(alignedLen + 4, 8);
  headerBuf.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(headerBuf, 16);
  return Buffer.concat([headerBuf, ...chunks], headerBuf.length + offset);
}

test('anti-ban mode: toggles safely, migrates to zero-invasive modes, restores stock app.asar, and hard-blocks risky routes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-antiban-'));
  try {
    const asarPath = path.join(tmpDir, 'app.asar');
    const stockBuf = buildSyntheticAsar({
      'package.json': JSON.stringify({ name: 'antigravity', version: '4.3.0', main: 'dist/main.js' }),
      'dist/main.js': '"use strict";\nconsole.log("stock main");\n',
    });
    fs.writeFileSync(asarPath, stockBuf);

    const paths = resolvePaths({
      appDataDir: path.join(tmpDir, 'appdata'),
      geminiConfigDir: path.join(tmpDir, 'config'),
      hostAsarPath: asarPath,
    });
    const storage = createStorage(paths);

    // Pre-patch synthetic app.asar & write native wallpaper CSS to verify restore on Anti-Ban enable
    const installRes = await installNativeHud(paths, { skipCdpHotInject: true });
    assert.equal(installRes.ok, true);
    assert.equal((await inspectNativeHudState(paths)).state, 'installed');
    fs.mkdirSync(path.dirname(paths.nativeWallpaperCssFile), { recursive: true });
    fs.writeFileSync(paths.nativeWallpaperCssFile, 'body { background: red; }', 'utf8');

    // Default prefs must start with antiBanLevel='medium' (zero-invasive: blocking accounts, host injection & proxy out of the box)
    const initPrefs = await storage.getPrefs();
    assert.equal(initPrefs.antiBanLevel, 'medium');
    assert.equal(initPrefs.antiBanMode, true);
    assert.equal(initPrefs.proxy.enabled, false);
    const initThemes = await storage.getThemes();
    assert.equal(initThemes.hostThemeMode, 'backdrop');
    assert.equal(initThemes.hudInjectionMode, 'uia');
    assert.equal(initThemes.hudAutoReinject, false);

    // Existing persisted user preferences (e.g. antiBanLevel='off' + inject/asar) must NEVER be overwritten by new defaults
    const existingDir = path.join(tmpDir, 'existing-user');
    const existingPaths = resolvePaths({
      appDataDir: path.join(existingDir, 'appdata'),
      geminiConfigDir: path.join(existingDir, 'config'),
      hostAsarPath: asarPath,
    });
    fs.mkdirSync(path.dirname(existingPaths.userPrefsFile), { recursive: true });
    fs.writeFileSync(
      existingPaths.userPrefsFile,
      JSON.stringify({ antiBanLevel: 'off', antiBanMode: false, proxy: { enabled: true, url: 'http://127.0.0.1:7897' } }),
      'utf8',
    );
    fs.writeFileSync(
      existingPaths.themesFile,
      JSON.stringify({ hostThemeMode: 'inject', hudInjectionMode: 'asar', hudAutoReinject: true }),
      'utf8',
    );
    const existingStorage = createStorage(existingPaths);
    const preservedPrefs = await existingStorage.getPrefs();
    const preservedThemes = await existingStorage.getThemes();
    assert.equal(preservedPrefs.antiBanLevel, 'off');
    assert.equal(preservedPrefs.antiBanMode, false);
    assert.equal(preservedPrefs.proxy.enabled, true);
    assert.equal(preservedThemes.hostThemeMode, 'inject');
    assert.equal(preservedThemes.hudInjectionMode, 'asar');
    assert.equal(preservedThemes.hudAutoReinject, true);

    const routes = createMonitorHandlers({ paths, storage });
    const postAntiBan = routes.get('POST /api/preferences/anti-ban');
    const getPrefs = routes.get('GET /api/preferences');
    assert.equal(typeof postAntiBan, 'function');

    // Explicitly switch to strict (via legacy enabled=true) and verify full lockdown
    const enableRes = await postAntiBan({ enabled: true });
    assert.equal(enableRes.ok, true);
    assert.equal(enableRes.antiBanLevel, 'strict');
    assert.equal(enableRes.antiBanMode, true);
    assert.equal(enableRes.proxy.enabled, false);
    assert.equal(enableRes.themeState.hostThemeMode, 'backdrop');
    assert.equal(enableRes.themeState.hudInjectionMode, 'uia');
    assert.equal(enableRes.themeState.hudAutoReinject, false);
    assert.equal(enableRes.quotaCompliance.antiBanMode, true);
    assert.equal(enableRes.quotaCompliance.passiveOnly, true);

    // Synthetic app.asar must be restored cleanly to stock & native wallpaper CSS cleared
    assert.equal((await inspectNativeHudState(paths)).state, 'stock');
    assert.equal(fs.readFileSync(paths.nativeWallpaperCssFile, 'utf8'), '');

    // GET /api/preferences reflects antiBanMode=true
    const prefsAfter = await getPrefs();
    assert.equal(prefsAfter.antiBanMode, true);
    assert.equal(prefsAfter.quotaCompliance.passiveOnly, true);

    // Every risky route must be hard-blocked with HTTP 403 & blockedByAntiBan: true
    const blockedCalls = [
      ['POST /api/preferences/quota-query', { enabled: true }],
      ['POST /api/preferences/proxy', { enabled: true, url: 'http://127.0.0.1:7897' }],
      ['POST /api/proxy/test', { url: 'http://127.0.0.1:7897' }],
      ['POST /api/language', { language: 'zh-CN' }],
      ['POST /api/hud/native/action', { action: 'install' }],
      ['POST /api/theme/backdrop/action', { action: 'inject_sync', hostThemeMode: 'inject' }],
      ['POST /api/theme/backdrop/action', { action: 'cdp_sync', hostThemeMode: 'cdp' }],
      ['POST /api/accounts/settings', { autoSwitchEnabled: true }],
      ['POST /api/accounts/capture', {}],
      ['POST /api/accounts/oauth-add', {}],
      ['POST /api/accounts/oauth-direct/start', {}],
      ['POST /api/accounts/import', { rawInput: 'test' }],
      ['POST /api/accounts/export', { accountId: 'acc_1' }],
      ['POST /api/accounts/refresh-quota', { accountId: 'acc_1' }],
      ['POST /api/accounts/renew-at', { accountId: 'acc_1' }],
      ['POST /api/accounts/switch', { accountId: 'acc_1' }],
      ['POST /api/accounts/rollback', {}],
    ];
    for (const [routeKey, payload] of blockedCalls) {
      const handler = routes.get(routeKey);
      assert.equal(typeof handler, 'function', `Expected handler for ${routeKey}`);
      const resp = await handler(payload);
      assert.equal(resp?.status, 403, `Expected HTTP 403 for ${routeKey}`);
      const parsedBody =
        typeof resp?.body === 'string' ? JSON.parse(resp.body) : resp?.body;
      assert.equal(parsedBody?.blockedByAntiBan, true, `Expected blockedByAntiBan=true for ${routeKey}`);
    }

    // Safe local routes STILL succeed; /api/theme/save sanitizes invasive modes back to zero-invasive defaults
    const postThemeSave = routes.get('POST /api/theme/save');
    const safeThemeRes = await postThemeSave({
      themeState: {
        activePaletteId: 'forest',
        hostThemeMode: 'inject',
        hudInjectionMode: 'asar',
        hudAutoReinject: true,
      },
    });
    assert.equal(safeThemeRes.ok, true);
    assert.equal(safeThemeRes.themeState.activePaletteId, 'forest');
    assert.equal(safeThemeRes.themeState.hostThemeMode, 'backdrop');
    assert.equal(safeThemeRes.themeState.hudInjectionMode, 'uia');
    assert.equal(safeThemeRes.themeState.hudAutoReinject, false);

    // Restore action stays allowed while anti-ban mode is active
    const restoreRes = await routes.get('POST /api/hud/native/action')({ action: 'restore' });
    assert.notEqual(restoreRes?.status, 403);

    // Lite mode (pure local) stays allowed
    const liteRes = await routes.get('POST /api/preferences/lite-mode')({ enabled: true });
    assert.equal(liteRes.ok, true);
    assert.equal(liteRes.liteMode, true);

    // Disabling Anti-Ban Mode unlocks routes cleanly
    const disableRes = await postAntiBan({ enabled: false });
    assert.equal(disableRes.ok, true);
    assert.equal(disableRes.antiBanMode, false);
    const unlockedProxyRes = await routes.get('POST /api/preferences/proxy')({ enabled: false });
    assert.equal(unlockedProxyRes.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('anti-ban mode: quota client blocks active LS RPCs while preserving official passive CLI statusLine sync', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-antiban-quota-'));
  try {
    const paths = resolvePaths({
      appDataDir: path.join(tmpDir, 'appdata'),
      geminiConfigDir: path.join(tmpDir, 'config'),
      hostAsarPath: path.join(tmpDir, 'missing-app.asar'),
    });
    let activeRpcCalls = 0;
    const nowMs = Date.now();
    const quotaClient = createQuotaClient({
      paths,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49999',
        ANTIGRAVITY_CSRF_TOKEN: 'dummy-csrf-token',
      },
      isPassiveOnly: () => true,
      fetcher: async () => {
        activeRpcCalls += 1;
        return {};
      },
      userStatusFetcher: async () => {
        activeRpcCalls += 1;
        return {};
      },
      now: () => nowMs,
    });

    // 1. No statusLine file -> must NOT call local LS RPC, returns clean passive-only payload
    const noSlRes = await quotaClient.getQuotaSummary({ force: true });
    assert.equal(activeRpcCalls, 0);
    assert.equal(noSlRes.ok, false);
    assert.equal(noSlRes.passiveOnly, true);
    assert.equal(noSlRes.source, 'anti_ban_passive');
    assert.equal(noSlRes.code, 'anti_ban_passive');

    // 2. Fresh official CLI statusLine snapshot -> still served with 0 active RPCs!
    fs.mkdirSync(path.dirname(paths.officialStatusLineQuotaFile), { recursive: true });
    fs.writeFileSync(
      paths.officialStatusLineQuotaFile,
      JSON.stringify({
        updatedAtMs: nowMs - 1000,
        source: 'official_statusline',
        quota: {
          gemini: {
            fiveHour: { remainingFraction: 0.85, resetTime: new Date(nowMs + 3600_000).toISOString() },
            weekly: { remainingFraction: 0.92, resetTime: new Date(nowMs + 86400_000).toISOString() },
          },
        },
      }),
      'utf8',
    );

    const withSlRes = await quotaClient.getQuotaSummary({ force: true });
    assert.equal(activeRpcCalls, 0);
    assert.equal(withSlRes.ok, true);
    assert.equal(withSlRes.source, 'official_statusline');
    assert.ok(Array.isArray(withSlRes.groups) && withSlRes.groups.length > 0);
    assert.equal(quotaClient.getComplianceStatus({ antiBanMode: true }).activeSource, 'official_statusline');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('anti-ban mode: native Electron main hook skips proxy env, proxy switches, and debug port when antiBanMode=true', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-antiban-hook-'));
  try {
    const fakeHome = tmpDir;
    const pluginDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'agy-monitor');
    const prefsDir = path.join(fakeHome, '.gemini', 'antigravity', 'plugin_data', 'agy-monitor');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.mkdirSync(prefsDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'plugin.json'), '{"name":"agy-monitor"}', 'utf8');
    fs.writeFileSync(
      path.join(prefsDir, 'user_prefs.json'),
      JSON.stringify({
        antiBanMode: true,
        proxy: {
          enabled: true,
          url: 'http://127.0.0.1:7897',
          bypass: 'localhost,127.0.0.1,::1',
          forceHttp1: true,
        },
        themeState: {
          hostThemeMode: 'inject',
          hudInjectionMode: 'asar',
        },
      }),
      'utf8',
    );

    const appendedSwitches = [];
    const fakeEnv = {};
    const fakeElectron = {
      app: {
        commandLine: {
          hasSwitch: () => false,
          appendSwitch: (k, v) => appendedSwitches.push([k, v]),
        },
        whenReady: () => ({ then: () => ({ catch: () => {} }) }),
        on: () => {},
      },
      BrowserWindow: { getAllWindows: () => [] },
      ipcMain: { on: () => {} },
      session: { defaultSession: { setProxy: () => Promise.resolve() } },
    };

    const fakeOs = {
      ...os,
      homedir: () => fakeHome,
    };
    const fakeRequire = (mod) => {
      if (mod === 'fs') return fs;
      if (mod === 'path') return path;
      if (mod === 'os') return fakeOs;
      if (mod === 'electron') return fakeElectron;
      if (mod === 'child_process') return { execFileSync: () => '' };
      throw new Error(`Unexpected require: ${mod}`);
    };

    const hookSrc = buildMainHookScript();
    const sandbox = {
      require: fakeRequire,
      module: { exports: {} },
      exports: {},
      process: {
        env: fakeEnv,
        platform: process.platform,
        pid: 4242,
        on: () => {},
      },
      globalThis: {},
      Buffer,
      URL,
      setTimeout: () => 1,
      setInterval: () => 1,
      clearTimeout: () => {},
      clearInterval: () => {},
    };
    vm.runInNewContext(hookSrc, sandbox, { filename: 'agy-monitor-hud-main.js' });

    assert.equal(fakeEnv.HTTP_PROXY, undefined);
    assert.equal(fakeEnv.HTTPS_PROXY, undefined);
    assert.equal(fakeEnv.GODEBUG, undefined);
    assert.equal(appendedSwitches.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('anti-ban mode: selectable risk levels (off / high / medium / strict) enforce exact tier boundaries', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-antiban-levels-'));
  try {
    const asarPath = path.join(tmpDir, 'app.asar');
    fs.writeFileSync(
      asarPath,
      buildSyntheticAsar({
        'package.json': JSON.stringify({ name: 'antigravity', version: '4.3.0', main: 'dist/main.js' }),
        'dist/main.js': '"use strict";\nconsole.log("stock main");\n',
      }),
    );

    const paths = resolvePaths({
      appDataDir: path.join(tmpDir, 'appdata'),
      geminiConfigDir: path.join(tmpDir, 'config'),
      hostAsarPath: asarPath,
    });
    const storage = createStorage(paths);
    assert.equal((await installNativeHud(paths, { skipCdpHotInject: true })).ok, true);
    assert.equal((await inspectNativeHudState(paths)).state, 'installed');

    const routes = createMonitorHandlers({ paths, storage });
    const postAntiBan = routes.get('POST /api/preferences/anti-ban');
    const parseBody = (resp) => (typeof resp?.body === 'string' ? JSON.parse(resp.body) : resp?.body);

    // Invalid level rejected with HTTP 400
    const badRes = await postAntiBan({ level: 'unknown_tier' });
    assert.equal(badRes?.status, 400);

    // 1. Level "high": blocks ONLY multi-account; keeps app.asar, proxy, host language, and active quota RPC!
    await storage.updatePrefs({ proxy: { enabled: true, url: '' } });
    const highRes = await postAntiBan({ level: 'high' });
    assert.equal(highRes.ok, true);
    assert.equal(highRes.antiBanMode, true);
    assert.equal(highRes.antiBanLevel, 'high');
    assert.equal(highRes.antiBanPolicy.blockAccounts, true);
    assert.equal(highRes.antiBanPolicy.blockHostInject, false);
    assert.equal(highRes.antiBanPolicy.blockProxy, false);
    assert.equal(highRes.antiBanPolicy.blockActiveQuotaRpc, false);
    assert.equal(highRes.proxy.enabled, true);
    assert.equal(highRes.quotaCompliance.passiveOnly, false);
    assert.equal((await inspectNativeHudState(paths)).state, 'installed');

    const accCaptureHigh = await routes.get('POST /api/accounts/capture')({});
    assert.equal(accCaptureHigh?.status, 403);
    assert.equal(parseBody(accCaptureHigh)?.antiBanLevel, 'high');

    const proxyHigh = await routes.get('POST /api/preferences/proxy')({ enabled: true, url: 'http://127.0.0.1:7897' });
    assert.equal(proxyHigh.ok, true);
    const langHigh = await routes.get('POST /api/language')({ language: 'zh-CN' });
    assert.equal(langHigh.ok, true);
    const quotaHigh = await routes.get('POST /api/preferences/quota-query')({ enabled: true });
    assert.equal(quotaHigh.ok, true);

    // 2. Level "medium": blocks accounts + host injection + proxy & restores stock app.asar, while keeping active quota RPC!
    const medRes = await postAntiBan({ level: 'medium' });
    assert.equal(medRes.ok, true);
    assert.equal(medRes.antiBanLevel, 'medium');
    assert.equal(medRes.antiBanPolicy.blockAccounts, true);
    assert.equal(medRes.antiBanPolicy.blockHostInject, true);
    assert.equal(medRes.antiBanPolicy.blockProxy, true);
    assert.equal(medRes.antiBanPolicy.blockActiveQuotaRpc, false);
    assert.equal(medRes.proxy.enabled, false);
    assert.equal(medRes.themeState.hostThemeMode, 'backdrop');
    assert.equal(medRes.themeState.hudInjectionMode, 'uia');
    assert.equal(medRes.quotaCompliance.passiveOnly, false);
    assert.equal((await inspectNativeHudState(paths)).state, 'stock');

    assert.equal((await routes.get('POST /api/preferences/proxy')({ enabled: true }))?.status, 403);
    assert.equal((await routes.get('POST /api/language')({ language: 'zh-CN' }))?.status, 403);
    assert.equal((await routes.get('POST /api/hud/native/action')({ action: 'install' }))?.status, 403);
    assert.equal((await routes.get('POST /api/accounts/switch')({ accountId: 'acc_1' }))?.status, 403);
    // Active local quota RPC remains enabled in "medium"!
    const quotaMed = await routes.get('POST /api/preferences/quota-query')({ enabled: true });
    assert.equal(quotaMed.ok, true);

    // 3. Level "strict": additionally blocks active local quota RPC
    const strictRes = await postAntiBan({ level: 'strict' });
    assert.equal(strictRes.ok, true);
    assert.equal(strictRes.antiBanLevel, 'strict');
    assert.equal(strictRes.antiBanPolicy.blockActiveQuotaRpc, true);
    assert.equal(strictRes.quotaCompliance.passiveOnly, true);
    const quotaStrict = await routes.get('POST /api/preferences/quota-query')({ enabled: true });
    assert.equal(quotaStrict?.status, 403);
    assert.equal(parseBody(quotaStrict)?.antiBanLevel, 'strict');

    // 4. Native hook respects "high" (does NOT suppress proxy/debug port) vs "medium" (suppresses!)
    const hookHome = path.join(tmpDir, 'hook-high-home');
    const pluginDir = path.join(hookHome, '.gemini', 'config', 'plugins', 'agy-monitor');
    const prefsDir = path.join(hookHome, '.gemini', 'antigravity', 'plugin_data', 'agy-monitor');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.mkdirSync(prefsDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'plugin.json'), '{"name":"agy-monitor"}', 'utf8');
    fs.writeFileSync(
      path.join(prefsDir, 'user_prefs.json'),
      JSON.stringify({
        antiBanLevel: 'high',
        antiBanMode: true,
        proxy: { enabled: true, url: 'http://127.0.0.1:7897', bypass: 'localhost,127.0.0.1,::1', forceHttp1: false },
      }),
      'utf8',
    );
    const fakeEnv = {};
    const switches = [];
    vm.runInNewContext(
      buildMainHookScript(),
      {
        require: (mod) => {
          if (mod === 'fs') return fs;
          if (mod === 'path') return path;
          if (mod === 'os') return { ...os, homedir: () => hookHome };
          if (mod === 'electron') {
            return {
              app: {
                isReady: () => false,
                commandLine: {
                  hasSwitch: () => false,
                  appendSwitch: (k, v) => switches.push([k, v]),
                },
                whenReady: () => ({ then: () => ({ catch: () => {} }) }),
                on: () => {},
              },
              BrowserWindow: { getAllWindows: () => [] },
              ipcMain: { on: () => {} },
              session: { defaultSession: { setProxy: () => Promise.resolve() } },
            };
          }
          if (mod === 'child_process') return { execFileSync: () => '' };
          throw new Error(`Unexpected require: ${mod}`);
        },
        module: { exports: {} },
        exports: {},
        process: { env: fakeEnv, platform: process.platform, pid: 4343, on: () => {} },
        globalThis: {},
        Buffer,
        URL,
        setTimeout: () => 1,
        setInterval: () => 1,
        clearTimeout: () => {},
        clearInterval: () => {},
      },
      { filename: 'agy-monitor-hud-main-high.js' },
    );
    assert.equal(fakeEnv.HTTP_PROXY, 'http://127.0.0.1:7897');
    assert.ok(switches.some(([k]) => k === 'proxy-server'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('quota expiry & HUD cleanup: expired reset window bypasses TTL and stale cache expires instead of freezing ghost numbers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-expiry-'));
  try {
    const paths = resolvePaths({
      appDataDir: path.join(tmpDir, 'appdata'),
      geminiConfigDir: path.join(tmpDir, 'config'),
      hostAsarPath: path.join(tmpDir, 'missing-app.asar'),
    });
    let currentNow = 1_800_000_000_000;
    let callCount = 0;
    let shouldFail = false;

    const client = createQuotaClient({
      paths,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49999',
        ANTIGRAVITY_CSRF_TOKEN: 'dummy-csrf-token',
      },
      ttlMs: 60_000,
      minForceIntervalMs: 5_000,
      isPassiveOnly: () => false,
      now: () => currentNow,
      fetcher: async () => {
        callCount += 1;
        if (shouldFail) {
          throw new Error('LS offline');
        }
        if (callCount === 1) {
          return {
            groups: [
              {
                displayName: 'Gemini Models',
                buckets: [
                  {
                    bucketId: 'gemini-5h',
                    remainingFraction: 0.62,
                    resetTime: new Date(currentNow + 15_000).toISOString(),
                  },
                ],
              },
            ],
          };
        }
        return {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                {
                  bucketId: 'gemini-5h',
                  remainingFraction: 0.77,
                  resetTime: new Date(currentNow + 3 * 3600_000).toISOString(),
                },
              ],
            },
          ],
        };
      },
      userStatusFetcher: null,
    });

    const first = await client.getQuotaSummary({ force: false });
    assert.equal(first.ok, true);
    assert.equal(first.groups[0].fiveHour.remainingPct, 62);
    assert.equal(callCount, 1);

    // Advance 20s (< 60s TTL, but PAST the 15s resetTimeMs!) -> MUST bypass TTL and fetch fresh 77%!
    currentNow += 20_000;
    const afterReset = await client.getQuotaSummary({ force: false });
    assert.equal(callCount, 2);
    assert.equal(afterReset.ok, true);
    assert.equal(afterReset.groups[0].fiveHour.remainingPct, 77);

    // Advance 12 minutes (> 10 min MAX_STALE_FALLBACK_AGE_MS) and fail RPC -> MUST NOT return ok:true stale ghost data!
    shouldFail = true;
    currentNow += 12 * 60_000;
    const afterLongOutage = await client.getQuotaSummary({ force: false });
    assert.equal(afterLongOutage.ok, false);
    assert.equal(afterLongOutage.groups.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('anti-ban mode: frontend DOM elements and compiled bundle wire Anti-Ban switch & banners cleanly', async () => {
  const frontendDir = path.resolve(process.cwd(), 'sidecars/agy_monitor/frontend');
  const html = fs.readFileSync(path.join(frontendDir, 'index.html'), 'utf8');
  assert.ok(html.includes('id="otherAntiBanCard"'));
  assert.ok(html.includes('id="otherAntiBanToggle"'));
  assert.ok(html.includes('id="otherAntiBanLevelGroup"'));
  assert.ok(html.includes('data-antiban-level="high"'));
  assert.ok(html.includes('data-antiban-level="medium"'));
  assert.ok(html.includes('data-antiban-level="strict"'));
  assert.ok(html.includes('id="themeAntiBanBanner"'));
  assert.ok(html.includes('id="accAntiBanBanner"'));
  assert.ok(html.includes('关闭防封模式才可使用'));
  assert.ok(html.includes('id="accGoToOtherAntiBanBtn"'));
  assert.ok(html.includes('id="antiBanConfirmModal"'));
  assert.ok(html.includes('id="antiBanConfirmOkBtn"'));
  assert.ok(html.includes('id="antiBanConfirmCancelBtn"'));
  assert.ok(html.includes('https://antigravity.google/terms/'));
  assert.ok(html.includes('id="antiBanLockTooltip"'));

  const bundle = await buildFrontendBundle(frontendDir);
  assert.doesNotThrow(() => new vm.Script(bundle, { filename: 'bundle.js' }));
  assert.match(bundle, /\/api\/preferences\/anti-ban/);
  assert.match(bundle, /setAntiBanLevel/);
  assert.match(bundle, /setAntiBanMode/);
  assert.match(bundle, /is-antiban-locked/);
  assert.match(bundle, /antiBanConfirmModal/);
  assert.match(bundle, /data-antiban-lock-tip/);
});

test('sidecar lifecycle: owner LS watchdog detects dead loopback LS and leader lease prevents multi-sidecar races', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lifecycle-'));
  const srv = net.createServer((sock) => sock.end());
  try {
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;

    let orphanedCalls = 0;
    const watchdog = createOwnerLsWatchdog({
      lsAddress: `127.0.0.1:${port}`,
      maxConsecutiveFailures: 2,
      probeTimeoutMs: 500,
      onOrphaned: () => {
        orphanedCalls += 1;
      },
    });
    assert.equal(await watchdog.checkOnce(), true);
    assert.equal(watchdog.getFailureCount(), 0);
    assert.equal(orphanedCalls, 0);

    // Close LS server -> 2 consecutive failures trigger onOrphaned cleanly
    await new Promise((resolve) => srv.close(resolve));
    assert.equal(await watchdog.checkOnce(), false);
    assert.equal(orphanedCalls, 0);
    assert.equal(await watchdog.checkOnce(), false);
    assert.equal(orphanedCalls, 1);
    watchdog.stop();

    // Leader lease: same LS keeps single leader; newer LS session immediately takes over
    const leaseFile = path.join(tmpDir, 'sidecar_leader.json');
    const alivePids = new Set([1001, 1002, 2001]);
    let nowMs = 1_800_000_000_000;
    const eventsA = [];
    const leaseA = createSidecarLeaderLease({
      leaseFile,
      pid: 1001,
      lsAddress: 'localhost:50001',
      startedAtMs: 1000,
      settleVerifyMs: 0,
      heartbeatMs: 60_000,
      isPidAliveFn: (p) => alivePids.has(p),
      now: () => nowMs,
      onLeadershipChange: (v) => eventsA.push(v),
    });
    const leaseB = createSidecarLeaderLease({
      leaseFile,
      pid: 1002,
      lsAddress: 'localhost:50001',
      startedAtMs: 1005,
      settleVerifyMs: 0,
      heartbeatMs: 60_000,
      isPidAliveFn: (p) => alivePids.has(p),
      now: () => nowMs,
    });
    assert.equal(leaseA.start(), true);
    assert.equal(leaseA.isLeader(), true);
    assert.equal(leaseB.start(), false);
    assert.equal(leaseB.isLeader(), false);

    // Newer Antigravity session (different LS port + newer start) supersedes leaseA immediately
    const leaseNew = createSidecarLeaderLease({
      leaseFile,
      pid: 2001,
      lsAddress: 'localhost:50002',
      startedAtMs: 2000,
      settleVerifyMs: 0,
      heartbeatMs: 60_000,
      isPidAliveFn: (p) => alivePids.has(p),
      now: () => nowMs,
    });
    assert.equal(leaseNew.start(), true);
    assert.equal(leaseNew.isLeader(), true);
    assert.equal(leaseA.tick(), false);
    assert.equal(leaseA.isLeader(), false);
    assert.equal(eventsA[eventsA.length - 1], false);

    // When newer leader exits, remaining alive sibling cleanly promotes
    leaseNew.stop();
    alivePids.delete(2001);
    assert.equal(leaseB.tick(), true);
    assert.equal(leaseB.isLeader(), true);

    leaseA.stop();
    leaseB.stop();

    // Pure orphan classifier: flags only dead-grandparent legacy sidecars, never live host or live sidecars
    const orphanTargets = selectOrphanedSidecarTargets(
      [
        { ProcessId: 30156, ParentProcessId: 12188, Name: 'Antigravity.exe', CommandLine: '"Antigravity.exe"' },
        { ProcessId: 18748, ParentProcessId: 30156, Name: 'language_server.exe', CommandLine: 'language_server.exe' },
        { ProcessId: 47108, ParentProcessId: 18748, Name: 'cmd.exe', CommandLine: 'cmd.exe /c agy-node.cmd main.mjs' },
        { ProcessId: 22148, ParentProcessId: 47108, Name: 'Antigravity.exe', CommandLine: '"Antigravity.exe" --import=file:///C:/x/sidecar_sdk/register_loader.js main.mjs' },
        { ProcessId: 43524, ParentProcessId: 29816, Name: 'cmd.exe', CommandLine: 'cmd.exe /c agy-node.cmd main.mjs' },
        { ProcessId: 18156, ParentProcessId: 43524, Name: 'Antigravity.exe', CommandLine: '"Antigravity.exe" --import=file:///C:/x/sidecar_sdk/register_loader.js main.mjs' },
        { ProcessId: 16512, ParentProcessId: 18156, Name: 'agy_backdrop.exe', CommandLine: 'agy_backdrop.exe --parent-pid 18156' },
      ],
      { selfPid: 22148 },
    );
    assert.deepEqual(orphanTargets.sidecarPids, [18156]);
    assert.deepEqual(orphanTargets.wrapperPids, [43524]);
    assert.deepEqual(orphanTargets.backdropPids, [16512]);
  } finally {
    try {
      srv.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('deferred app.asar restore watches real Electron host PID (never sidecar PID) and worker reads job.watchPid dynamically', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-asar-watchpid-'));
  const origRename = fsp.rename;
  try {
    const asarPath = path.join(tmpDir, 'app.asar');
    const stockAsar = buildSyntheticAsar({
      'package.json': JSON.stringify({ name: 'antigravity', version: '2.36.0', main: 'dist/main.js' }),
      'dist/main.js': '"use strict";\nconsole.log("stock");\n',
    });
    fs.writeFileSync(asarPath, stockAsar);
    const paths = resolvePaths({
      appDataDir: path.join(tmpDir, 'appdata'),
      geminiConfigDir: path.join(tmpDir, 'config'),
      hostAsarPath: asarPath,
      devToolsActivePortFile: path.join(tmpDir, 'missing_dt'),
    });
    paths.disableDeferredWorker = true;
    await installNativeHud(paths, { force: true });
    assert.equal((await inspectNativeHudState(paths)).state, 'installed');

    // Heartbeat has no live host PID -> restoreStockAsar MUST record watchPid=0 (NOT sidecar process.pid!)
    fs.mkdirSync(path.dirname(paths.nativeHudStatusFile), { recursive: true });
    fs.writeFileSync(
      paths.nativeHudStatusFile,
      JSON.stringify({ version: '2.3.0', pid: 99999999, updatedAtMs: Date.now() }),
      'utf8',
    );
    fsp.rename = async (src, dst) => {
      if (src === asarPath || dst === asarPath) {
        const err = new Error('EBUSY');
        err.code = 'EBUSY';
        throw err;
      }
      return origRename.call(fsp, src, dst);
    };
    const restoreRes = await restoreStockAsar(paths);
    fsp.rename = origRename;
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.queuedForExit, true);

    const jobPath = path.join(paths.pluginDataDir, 'pending_asar_job.json');
    const job = JSON.parse(fs.readFileSync(jobPath, 'utf8'));
    assert.equal(job.action, 'restore');
    assert.equal(job.watchPid, 0, 'Must NOT pin watchPid to sidecar process.pid when host PID is dead/unknown');

    // Even if worker was spawned with a live stale CLI watchPid=process.pid, dynamic job.watchPid=0 lets it apply!
    const workerRes = await runPendingAsarWorker(jobPath, {
      watchPid: process.pid,
      pollMs: 25,
      maxWaitMs: 2000,
    });
    assert.equal(workerRes.status, 'applied');
    assert.equal((await inspectNativeHudState(paths)).state, 'stock');
  } finally {
    fsp.rename = origRename;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('anti-ban mode: remembers and restores per-level user settings cleanly when switching across tiers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-antiban-profiles-'));
  try {
    const asarPath = path.join(tmpDir, 'app.asar');
    const stockBuf = buildSyntheticAsar({
      'package.json': JSON.stringify({ name: 'antigravity', version: '4.3.0', main: 'dist/main.js' }),
      'dist/main.js': '"use strict";\nconsole.log("stock main");\n',
    });
    fs.writeFileSync(asarPath, stockBuf);

    const paths = resolvePaths({
      appDataDir: path.join(tmpDir, 'appdata'),
      geminiConfigDir: path.join(tmpDir, 'config'),
      hostAsarPath: asarPath,
    });
    const storage = createStorage(paths);
    let accountAutoSwitch = false;
    const mockAccounts = {
      async listAccounts() {
        return { settings: { autoSwitchEnabled: accountAutoSwitch } };
      },
      async updateAccountSettings(patch = {}) {
        if (typeof patch.autoSwitchEnabled === 'boolean') {
          accountAutoSwitch = patch.autoSwitchEnabled;
        }
        return { ok: true, settings: { autoSwitchEnabled: accountAutoSwitch } };
      },
      async stopOauthWatch() {},
      async cancelDirectBrowserOauth() {},
    };
    const routes = createMonitorHandlers({
      paths,
      storage,
      accountManager: mockAccounts,
    });
    const postAntiBan = routes.get('POST /api/preferences/anti-ban');

    // 1. Switch to "off" and customize full-power settings
    await postAntiBan({ level: 'off' });
    await routes.get('POST /api/preferences/proxy')({ enabled: true, url: 'http://127.0.0.1:7897' });
    await routes.get('POST /api/theme/backdrop/action')({ action: 'inject_sync', hostThemeMode: 'inject' });
    await routes.get('POST /api/hud/native/action')({ action: 'install' });
    await storage.saveThemes({ hudAutoReinject: true, backdropEnabled: true, hudEnabled: true });
    await routes.get('POST /api/language')({ language: 'zh-CN' });
    accountAutoSwitch = true;

    // 2. Switch to "high" and configure distinct settings (e.g. proxy OFF, CDP theme, English UI)
    const toHigh = await postAntiBan({ level: 'high' });
    assert.equal(toHigh.ok, true);
    assert.equal(accountAutoSwitch, false, 'high tier must disable account auto-switch');
    await routes.get('POST /api/preferences/proxy')({ enabled: false });
    await storage.saveThemes({ hostThemeMode: 'cdp', hudInjectionMode: 'cdp', hudAutoReinject: false });
    await routes.get('POST /api/language')({ language: 'en' });

    // 3. Switch to "medium" -> forces backdrop/uia/proxy=false & restores stock app.asar; customize backdropEnabled=false in medium
    const toMed = await postAntiBan({ level: 'medium' });
    assert.equal(toMed.ok, true);
    assert.equal(toMed.proxy.enabled, false);
    assert.equal(toMed.themeState.hostThemeMode, 'backdrop');
    assert.equal(toMed.themeState.hudInjectionMode, 'uia');
    assert.equal((await inspectNativeHudState(paths)).state, 'stock');
    await storage.saveThemes({ backdropEnabled: false, hudEnabled: true });
    await routes.get('POST /api/preferences/quota-query')({ enabled: false });

    // 4. Switch to "strict"
    const toStrict = await postAntiBan({ level: 'strict' });
    assert.equal(toStrict.ok, true);
    assert.equal(toStrict.quotaCompliance.passiveOnly, true);

    // 5. Switch back to "high" -> MUST restore high's exact settings (cdp + proxy=false + en + quotaQueryEnabled=true)
    const backHigh = await postAntiBan({ level: 'high' });
    assert.equal(backHigh.ok, true);
    assert.equal(backHigh.restoredProfile, true);
    assert.equal(backHigh.proxy.enabled, false);
    assert.equal(backHigh.themeState.hostThemeMode, 'cdp');
    assert.equal(backHigh.themeState.hudInjectionMode, 'cdp');
    assert.equal(backHigh.themeState.hudAutoReinject, false);
    assert.equal(backHigh.language, 'en');
    assert.equal(backHigh.quotaQueryEnabled, true);
    assert.equal(accountAutoSwitch, false);

    // 6. Switch back to "off" -> MUST restore off's exact settings (inject + asar + proxy=true + zh-CN + autoSwitch=true + app.asar reinstalled!)
    const backOff = await postAntiBan({ level: 'off' });
    assert.equal(backOff.ok, true);
    assert.equal(backOff.restoredProfile, true);
    assert.equal(backOff.proxy.enabled, true);
    assert.equal(backOff.proxy.url, 'http://127.0.0.1:7897');
    assert.equal(backOff.themeState.hostThemeMode, 'inject');
    assert.equal(backOff.themeState.hudInjectionMode, 'asar');
    assert.equal(backOff.themeState.hudAutoReinject, true);
    assert.equal(backOff.themeState.backdropEnabled, true);
    assert.equal(backOff.language, 'zh-CN');
    assert.equal(backOff.quotaQueryEnabled, true);
    assert.equal(accountAutoSwitch, true);
    assert.equal((await inspectNativeHudState(paths)).state, 'installed');

    // 7. Switch back to "medium" -> MUST restore medium's backdropEnabled=false & quotaQueryEnabled=false while enforcing backdrop/uia/stock!
    const backMed = await postAntiBan({ level: 'medium' });
    assert.equal(backMed.ok, true);
    assert.equal(backMed.restoredProfile, true);
    assert.equal(backMed.themeState.backdropEnabled, false);
    assert.equal(backMed.themeState.hostThemeMode, 'backdrop');
    assert.equal(backMed.themeState.hudInjectionMode, 'uia');
    assert.equal(backMed.quotaQueryEnabled, false);
    assert.equal(backMed.proxy.enabled, false);
    assert.equal((await inspectNativeHudState(paths)).state, 'stock');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PR #11 integration: CDP bridge respects isOwnerActive/relinquish/preserveHostDom, watchdog requireInitialReachable, and fs.watch lease handover', async () => {
  const { createCdpThemeBridge } = await import('../sidecars/agy_monitor/backend/cdp_theme_bridge.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pr11-int-'));
  try {
    const paths = resolvePaths({
      appDataDir: path.join(tmpDir, 'appdata'),
      geminiConfigDir: path.join(tmpDir, 'config'),
    });

    // 1. CDP bridge refuses sync/updateHudData when isOwnerActive() === false & supports preserveHostDom
    let ownerActive = false;
    let freshCalls = 0;
    const bridge = createCdpThemeBridge(paths, {
      isOwnerActive: () => ownerActive,
      resolveLatestState: async () => {
        freshCalls += 1;
        return { themes: { hostThemeMode: 'backdrop', backdropEnabled: false }, hostLanguage: 'en', liteMode: false };
      },
    });
    const statusWhileFollower = await bridge.sync({ hostThemeMode: 'cdp', backdropEnabled: true, cdpPort: 9229 });
    assert.equal(statusWhileFollower.connected, false);
    const hudWhileFollower = await bridge.updateHudData({ pct: 50 });
    assert.equal(hudWhileFollower, false);
    assert.equal(typeof bridge.relinquish, 'function');
    bridge.relinquish();
    await bridge.dispose({ preserveHostDom: true });
    assert.equal(freshCalls, 0);

    // 2. createOwnerLsWatchdog with requireInitialReachable=true ignores pre-connect failures until first reachable
    let alive = false;
    let orphanedCount = 0;
    const wd = createOwnerLsWatchdog({
      lsAddress: '127.0.0.1:45555',
      maxConsecutiveFailures: 2,
      requireInitialReachable: true,
      probeFn: async () => alive,
      onOrphaned: () => {
        orphanedCount += 1;
      },
    });
    await wd.checkOnce();
    await wd.checkOnce();
    await wd.checkOnce();
    assert.equal(orphanedCount, 0, 'never triggers orphan exit before initial reachability');
    alive = true;
    assert.equal(await wd.checkOnce(), true);
    alive = false;
    await wd.checkOnce();
    assert.equal(orphanedCount, 0);
    await wd.checkOnce();
    assert.equal(orphanedCount, 1, 'triggers orphan exit once previously live LS drops');
    wd.stop();

    // 3. createSidecarLeaderLease fs.watch detects superseding newer LS lease rapidly without waiting for heartbeat
    const leaseFile = path.join(tmpDir, 'sidecar_leader.json');
    let lostTriggered = false;
    const oldLease = createSidecarLeaderLease({
      leaseFile,
      pid: 11111,
      lsAddress: '127.0.0.1:41001',
      startedAtMs: 1000,
      heartbeatMs: 60_000,
      settleVerifyMs: 0,
      isPidAliveFn: () => true,
      onLeadershipChange: (leading) => {
        if (!leading) lostTriggered = true;
      },
    });
    assert.equal(oldLease.start(), true);
    assert.equal(oldLease.isLeader(), true);

    const newLease = createSidecarLeaderLease({
      leaseFile,
      pid: 22222,
      lsAddress: '127.0.0.1:41002',
      startedAtMs: 2000,
      heartbeatMs: 60_000,
      settleVerifyMs: 0,
      isPidAliveFn: () => true,
    });
    assert.equal(newLease.start(), true);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(lostTriggered, true, 'old leader must detect takeover via fs.watch within 150ms');
    assert.equal(oldLease.isLeader(), false);

    oldLease.stop();
    newLease.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
