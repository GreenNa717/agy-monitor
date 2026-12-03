import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import { createStorage } from '../sidecars/agy_monitor/backend/storage.mjs';
import { createMonitorHandlers } from '../sidecars/agy_monitor/main.mjs';
import {
  repairAndUninstallPlugin,
  RUNTIME_STAGED_AND_LAUNCHER_FILES,
} from '../sidecars/agy_monitor/backend/uninstaller.mjs';

function makeTempEnv(prefix = 'agy-uninstall-test-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const geminiConfigDir = path.join(root, '.gemini', 'config');
  const appDataDir = path.join(root, '.gemini', 'antigravity');
  const installedPluginDir = path.join(geminiConfigDir, 'plugins', 'agy-monitor');
  const cliSettingsFile = path.join(root, '.gemini', 'antigravity-cli', 'settings.json');
  fs.mkdirSync(installedPluginDir, { recursive: true });
  fs.writeFileSync(path.join(installedPluginDir, 'plugin.json'), '{"name":"agy-monitor","version":"1.4.1"}\n', 'utf8');
  fs.mkdirSync(path.dirname(cliSettingsFile), { recursive: true });
  fs.writeFileSync(
    cliSettingsFile,
    JSON.stringify(
      {
        theme: 'dark',
        statusLine: {
          type: 'command',
          command: 'node "C:\\demo\\agy_statusline_bridge.mjs"',
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  const paths = resolvePaths({
    pluginRoot: installedPluginDir,
    appDataDir,
    geminiConfigDir,
    antigravityCliSettingsFile: cliSettingsFile,
    hostAsarPath: '',
  });
  return { root, paths, installedPluginDir, cliSettingsFile };
}

test('repairAndUninstallPlugin restores settings, cleans staged/CLI/plugin files, and preserves user data by default', async (t) => {
  const { root, paths, installedPluginDir, cliSettingsFile } = makeTempEnv();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Seed runtime staged files, launcher shortcuts, and user wallpaper data
  for (const name of RUNTIME_STAGED_AND_LAUNCHER_FILES.slice(0, 6)) {
    fs.writeFileSync(path.join(paths.pluginDataDir, name), 'staged', 'utf8');
  }
  fs.writeFileSync(path.join(paths.pluginDataDir, 'Antigravity (高清壁纸).lnk'), 'lnk', 'utf8');
  const customWp = path.join(paths.customWallpapersDir, 'my-wp.png');
  fs.writeFileSync(customWp, 'pngdata', 'utf8');

  let stoppedLive = false;
  let clearedCdp = false;
  let resetSwitches = false;
  let restoredAsar = false;

  const res = await repairAndUninstallPlugin({
    paths,
    purgeData: false,
    stopLiveServices: () => {
      stoppedLive = true;
    },
    clearCdpHostDom: () => {
      clearedCdp = true;
    },
    resetStoredSwitches: () => {
      resetSwitches = true;
    },
    restoreAsarFn: async () => {
      restoredAsar = true;
      return { ok: true, diskWritten: true, alreadyStock: false, pendingRestart: true };
    },
    restoreOpacityFn: async () => ({ ok: true }),
  });

  assert.equal(res.ok, true);
  assert.equal(stoppedLive, true);
  assert.equal(clearedCdp, true);
  assert.equal(resetSwitches, true);
  assert.equal(restoredAsar, true);
  assert.equal(res.asarRestored, true);
  assert.equal(res.statusLineRemoved, true);
  assert.equal(res.removedPlugin, true);
  assert.equal(res.purgedData, false);

  // Installed plugin dir removed
  assert.equal(fs.existsSync(installedPluginDir), false);

  // Staged runtime & shortcut files removed
  assert.equal(fs.existsSync(path.join(paths.pluginDataDir, 'native_wallpaper.css')), false);
  assert.equal(fs.existsSync(path.join(paths.pluginDataDir, 'Antigravity (高清壁纸).lnk')), false);

  // Personal wallpapers preserved when purgeData is false
  assert.equal(fs.existsSync(customWp), true);

  // Official CLI settings.json had statusLine stripped while keeping other keys
  const cliAfter = JSON.parse(fs.readFileSync(cliSettingsFile, 'utf8'));
  assert.equal(cliAfter.theme, 'dark');
  assert.equal('statusLine' in cliAfter, false);
});

test('repairAndUninstallPlugin purgeData removes personal data but keeps pending asar job when Antigravity is running', async (t) => {
  const { root, paths, installedPluginDir } = makeTempEnv('agy-uninstall-purge-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const pendingJob = path.join(paths.pluginDataDir, 'pending_asar_job.json');
  const pendingPid = path.join(paths.pluginDataDir, 'pending_asar_worker.pid');
  const userPrefs = path.join(paths.pluginDataDir, 'user_prefs.json');
  fs.writeFileSync(pendingJob, '{"action":"restore"}\n', 'utf8');
  fs.writeFileSync(pendingPid, '12345', 'utf8');
  fs.writeFileSync(userPrefs, '{"liteMode":true}\n', 'utf8');

  const res = await repairAndUninstallPlugin({
    paths,
    purgeData: true,
    restoreAsarFn: async () => ({ ok: true, diskWritten: false, queuedForExit: true, pendingRestart: true }),
    restoreOpacityFn: async () => ({ ok: true }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.asarPendingRestart, true);
  assert.equal(res.purgedData, true);
  assert.equal(fs.existsSync(installedPluginDir), false);
  assert.equal(fs.existsSync(userPrefs), false);
  assert.equal(fs.existsSync(pendingJob), true, 'Pending restore job must survive until Antigravity exits');
  assert.equal(fs.existsSync(pendingPid), true, 'Pending worker pid file must survive until Antigravity exits');
});

test('repairAndUninstallPlugin refuses to delete a Git development repository', async (t) => {
  const { root, paths, installedPluginDir } = makeTempEnv('agy-uninstall-git-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.mkdirSync(path.join(installedPluginDir, '.git'), { recursive: true });

  const res = await repairAndUninstallPlugin({
    paths,
    purgeData: false,
    restoreAsarFn: async () => ({ ok: true, alreadyStock: true, diskWritten: true }),
    restoreOpacityFn: async () => ({ ok: true }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.skippedDevRepo, true);
  assert.equal(res.removedPlugin, false);
  assert.equal(fs.existsSync(installedPluginDir), true, 'Dev repo containing .git must never be deleted');
});

test('POST /api/plugin/uninstall enforces confirm=true, resets stored switches, and schedules deferred exit when configured', async (t) => {
  const { root, paths } = makeTempEnv('agy-uninstall-api-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const storage = createStorage(paths);
  await storage.updatePrefs({
    antiBanLevel: 'off',
    antiBanMode: false,
    proxy: { enabled: true, mode: 'custom', url: 'http://127.0.0.1:7897' },
    memoryGuard: { hostSlim: { enabled: true, goMemLimitMb: 512 } },
  });
  await storage.saveThemes({
    hostThemeMode: 'inject',
    hudInjectionMode: 'asar',
    backdropEnabled: true,
    hudEnabled: true,
    hudAutoReinject: true,
  });

  let prepareCalled = false;
  let exitCalled = false;
  let helperSpawnOpts = null;

  const routes = createMonitorHandlers({
    paths,
    storage,
    ResponseCtor: Response,
    hudInjectorModule: {
      restoreStockAsar: async () => ({ ok: true, alreadyStock: true, diskWritten: true }),
    },
    onUninstallPrepare: () => {
      prepareCalled = true;
    },
    onUninstallExit: () => {
      exitCalled = true;
    },
    uninstallerFn: (opts) =>
      repairAndUninstallPlugin({
        ...opts,
        spawnCleanupHelperFn: async (spawnOpts) => {
          helperSpawnOpts = spawnOpts;
          return { helperPath: 'mock-helper.mjs', pid: 9999 };
        },
      }),
  });

  const handler = routes.get('POST /api/plugin/uninstall');
  assert.equal(typeof handler, 'function');

  // 1. Reject missing confirmation
  const badRes = await handler({ confirm: false });
  assert.equal(badRes.status, 400);
  assert.equal(prepareCalled, false);
  assert.equal(exitCalled, false);

  // 2. Confirmed uninstall runs repair, resets persisted switches, and triggers deferred self-exit
  const okRes = await handler({ confirm: true, purgeData: false });
  assert.equal(okRes.ok, true);
  assert.equal(prepareCalled, true);
  assert.equal(okRes.scheduledSelfRemoval, true);
  assert.equal(exitCalled, true);
  assert.equal(helperSpawnOpts?.purgeData, false);

  const prefsAfter = await storage.getPrefs();
  assert.equal(prefsAfter.antiBanLevel, 'medium');
  assert.equal(prefsAfter.proxy.enabled, false);
  assert.equal(prefsAfter.memoryGuard.hostSlim.enabled, false);

  const themesAfter = await storage.getThemes();
  assert.equal(themesAfter.hostThemeMode, 'backdrop');
  assert.equal(themesAfter.hudInjectionMode, 'uia');
  assert.equal(themesAfter.backdropEnabled, false);
  assert.equal(themesAfter.hudEnabled, false);
});
