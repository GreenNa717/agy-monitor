/**
 * One-click local machine repair & clean uninstaller for AGY Console (agy-monitor).
 *
 * Restores every local modification AGY Console may have touched:
 *  1. Stops Windows/macOS companion processes (backdrop & desktop pet) and
 *     restores Antigravity main window opacity via `agy_backdrop.exe --restore-opacity`.
 *  2. Clears live CDP-injected wallpaper/HUD/host-i18n DOM and removes runtime staged
 *     assets and generated CDP/backdrop desktop shortcuts.
 *  3. Restores stock Antigravity `app.asar` (immediately when unlocked, or atomically
 *     via detached `asar_apply_worker.mjs` on Antigravity exit when locked).
 *  4. Removes our official Antigravity CLI `statusLine` callback from
 *     `~/.gemini/antigravity-cli/settings.json` without touching other CLI settings.
 *  5. Resets persisted intrusive switches (when keeping user data) and cleanly removes
 *     the installed plugin directory (`~/.gemini/config/plugins/agy-monitor`).
 *
 * When invoked from inside the running sidecar itself, spawns a tiny self-deleting
 * detached cleanup helper from `os.tmpdir()` so Windows file/SQLite/directory handles
 * are released cleanly after the sidecar finishes sending its HTTP response and exits.
 */

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { restoreHostOpacityFallback } from './backdrop_manager.mjs';
import { mergeBoostRulesIntoContent } from './boost_tools.mjs';
import { restoreStockAsar } from './hud_injector.mjs';
import { uninstallOfficialStatusLineHook } from './quota.mjs';
import { detectWindowsHostEnv, resolveWindowsHostDirs } from './wsl_bridge.mjs';

const PLUGIN_DIR_NAME = 'agy-monitor';

export const RUNTIME_STAGED_AND_LAUNCHER_FILES = Object.freeze([
  'native_wallpaper.css',
  'native_hud_renderer.js',
  'native_wallpaper_engine.js',
  'native_host_i18n.js',
  'native_hud_status.json',
  'native_hud_guide.txt',
  'hud_telemetry.json',
  'hud_active_view.json',
  'hud_display.json',
  'console_viewport.json',
  'backdrop_status.json',
  'backdrop_error.log',
  'lightbox_cmd.json',
  'sidecar_leader.json',
  'pet_status.json',
  'launch_desktop_pet.vbs',
  'host_mem_reclaim_req.json',
  'host_mem_reclaim_ack.json',
  'agy_statusline_bridge.mjs',
  'official_statusline_quota.json',
  'launch_antigravity_cdp.vbs',
  '启动_Antigravity_高清壁纸模式_CDP.cmd',
  'Antigravity (高清壁纸).lnk',
  'launch_backdrop.vbs',
  '启动整机壁纸伴侣.cmd',
]);

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, ...options }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function samePathLoose(a, b) {
  if (!a || !b) return false;
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isPathInsideOrSame(childPath, parentPath) {
  if (!childPath || !parentPath) return false;
  const child = path.resolve(childPath);
  const parent = path.resolve(parentPath);
  const normChild = process.platform === 'win32' ? child.toLowerCase() : child;
  const normParent = process.platform === 'win32' ? parent.toLowerCase() : parent;
  if (normChild === normParent) return true;
  const sep = path.sep;
  return normChild.startsWith(normParent.endsWith(sep) ? normParent : `${normParent}${sep}`);
}

export function resolveInstalledPluginDir(paths = {}) {
  const cfgDir =
    typeof paths?.geminiConfigDir === 'string' && paths.geminiConfigDir.trim()
      ? path.resolve(paths.geminiConfigDir)
      : path.join(os.homedir(), '.gemini', 'config');
  return path.join(cfgDir, 'plugins', PLUGIN_DIR_NAME);
}

export function resolveSidecarDataRoot(paths = {}) {
  if (typeof paths?.sidecarDataDir !== 'string' || !paths.sidecarDataDir.trim()) {
    return path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', PLUGIN_DIR_NAME);
  }
  const resolved = path.resolve(paths.sidecarDataDir);
  let cursor = resolved;
  while (cursor && cursor !== path.dirname(cursor)) {
    if (
      path.basename(cursor).toLowerCase() === PLUGIN_DIR_NAME &&
      path.basename(path.dirname(cursor)).toLowerCase() === 'sidecar_data'
    ) {
      return cursor;
    }
    cursor = path.dirname(cursor);
  }
  return resolved;
}

function resolveDetachedNodeRuntime() {
  const curExec = process.execPath || 'node';
  const baseName = path.basename(curExec).toLowerCase();
  const isElectronHost = Boolean(process.versions?.electron) || !baseName.startsWith('node');
  if (!isElectronHost) {
    return { execPath: curExec, env: { ...process.env } };
  }
  if (process.platform === 'win32') {
    const candidates = [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
      path.join(
        process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
        'Programs',
        'nodejs',
        'node.exe',
      ),
    ];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c)) {
          const cleanEnv = { ...process.env };
          delete cleanEnv.ELECTRON_RUN_AS_NODE;
          delete cleanEnv.ELECTRON_NO_ASAR;
          return { execPath: c, env: cleanEnv };
        }
      } catch {
        // ignore
      }
    }
  }
  return {
    execPath: curExec,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ASAR: '1' },
  };
}

function removePathWithRetrySync(targetPath, attempts = 12, delayMs = 200) {
  const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!st) return false;
  if (st.isSymbolicLink()) {
    try {
      fs.rmdirSync(targetPath);
    } catch {
      fs.unlinkSync(targetPath);
    }
    return true;
  }
  const sab = new Int32Array(new SharedArrayBuffer(4));
  let lastErr;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.rmSync(targetPath, { recursive: true, force: true });
      return true;
    } catch (err) {
      lastErr = err;
      if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(err?.code) || i === attempts - 1) {
        throw err;
      }
      Atomics.wait(sab, 0, 0, delayMs);
    }
  }
  if (lastErr) throw lastErr;
  return false;
}

function purgeDirPreservingFilesSync(dirPath, keepFileNames = new Set()) {
  if (!dirPath || !fs.existsSync(dirPath)) return false;
  if (keepFileNames.size === 0) {
    return removePathWithRetrySync(dirPath);
  }
  let removedAny = false;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (keepFileNames.has(entry.name)) continue;
    try {
      removePathWithRetrySync(path.join(dirPath, entry.name));
      removedAny = true;
    } catch {
      // best effort
    }
  }
  return removedAny;
}

async function stopAllCompanions(paths, restoreOpacityFn) {
  const pluginDataDir = paths?.pluginDataDir || '';
  const stopped = [];
  let opacityRestored = false;
  let wslStagingCleaned = false;
  const hostInfo = detectWindowsHostEnv();

  if (process.platform === 'win32' && pluginDataDir) {
    const backdropExe = paths?.backdropExeFile || path.join(pluginDataDir, 'bin', 'agy_backdrop.exe');
    const petExe = path.join(pluginDataDir, 'bin', 'agy_desktop_pet.exe');

    if (fs.existsSync(backdropExe)) {
      await execFileAsync(backdropExe, ['--stop'], { timeout: 4000 })
        .then(() => stopped.push('backdrop'))
        .catch(() => {});
    }
    if (typeof restoreOpacityFn === 'function') {
      const opRes = await Promise.resolve(restoreOpacityFn(paths)).catch(() => null);
      if (opRes === true || opRes?.ok) {
        opacityRestored = true;
      }
    }
    if (fs.existsSync(petExe)) {
      await execFileAsync(petExe, ['--stop'], { timeout: 4000 })
        .then(() => stopped.push('desktop_pet'))
        .catch(() => {});
    }
  } else if (hostInfo.isWsl && hostInfo.hasWindowsHost) {
    const dirs = await resolveWindowsHostDirs(hostInfo).catch(() => null);
    const stagePosix = dirs?.stagingDirPosix || '';
    if (stagePosix) {
      const wslBackdropExe = path.join(stagePosix, 'bin', 'agy_backdrop.exe');
      const wslPetExe = path.join(stagePosix, 'bin', 'agy_desktop_pet.exe');
      if (fs.existsSync(wslBackdropExe)) {
        await execFileAsync(wslBackdropExe, ['--stop'], { timeout: 4000 })
          .then(() => stopped.push('backdrop_wsl'))
          .catch(() => {});
      }
      if (typeof restoreOpacityFn === 'function') {
        const opRes = await Promise.resolve(restoreOpacityFn(paths)).catch(() => null);
        if (opRes === true || opRes?.ok) {
          opacityRestored = true;
        }
      }
      if (fs.existsSync(wslPetExe)) {
        await execFileAsync(wslPetExe, ['--stop'], { timeout: 4000 })
          .then(() => stopped.push('desktop_pet_wsl'))
          .catch(() => {});
      }
      try {
        if (fs.existsSync(stagePosix)) {
          fs.rmSync(stagePosix, { recursive: true, force: true });
          wslStagingCleaned = true;
        }
      } catch {
        // ignore best-effort WSL staging cleanup error
      }
    }
  } else if (process.platform === 'darwin' && pluginDataDir) {
    const petMacBin = path.join(pluginDataDir, 'bin', 'agy_desktop_pet_mac');
    if (fs.existsSync(petMacBin)) {
      await execFileAsync(petMacBin, ['--stop', '--data-dir', pluginDataDir], { timeout: 4000 })
        .then(() => stopped.push('desktop_pet_mac'))
        .catch(() => {});
    }
  }

  return { stopped, opacityRestored, wslStagingCleaned };
}

function neutralizeInstalledRulesAndHooksSync(targetDir) {
  if (!targetDir) return;
  const rulesPath = path.join(targetDir, 'rules', 'AGENTS.md');
  if (fs.existsSync(rulesPath)) {
    try {
      const existing = fs.readFileSync(rulesPath, 'utf8');
      const stripped = mergeBoostRulesIntoContent(existing, {});
      if (stripped !== existing) {
        fs.writeFileSync(rulesPath, stripped, 'utf8');
      }
    } catch {
      // ignore
    }
  }
  const hooksPath = path.join(targetDir, 'hooks.json');
  if (fs.existsSync(hooksPath)) {
    try {
      const doc = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
        for (const key of Object.keys(doc)) {
          if (doc[key] && typeof doc[key] === 'object') {
            doc[key].enabled = false;
          }
        }
        fs.writeFileSync(hooksPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
      }
    } catch {
      // ignore
    }
  }
}

function buildDetachedCleanupHelperSource({
  parentPid,
  targetDir,
  pluginDataDir,
  sidecarDataRoot,
  purgeData,
  keepPendingAsarFiles,
  uninstallSentinel,
}) {
  const cfg = JSON.stringify({
    parentPid: Number(parentPid) || 0,
    targetDir: targetDir || '',
    pluginDataDir: pluginDataDir || '',
    sidecarDataRoot: sidecarDataRoot || '',
    purgeData: Boolean(purgeData),
    keepPendingAsarFiles: Boolean(keepPendingAsarFiles),
    uninstallSentinel: uninstallSentinel || '',
  });

  return [
    `import { execFileSync } from 'node:child_process';`,
    `import fs from 'node:fs';`,
    `import path from 'node:path';`,
    `import { fileURLToPath } from 'node:url';`,
    `const CFG = ${cfg};`,
    `const SELF = fileURLToPath(import.meta.url);`,
    `const KEEP_PENDING = new Set(['pending_asar_job.json', 'pending_asar_worker.pid', 'backups']);`,
    `const sleep = (ms) => new Promise((r) => setTimeout(r, ms));`,
    `function isAlive(pid) {`,
    `  if (!Number.isInteger(pid) || pid <= 0) return false;`,
    `  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }`,
    `}`,
    `function terminatePluginProcessesWin(targetDir) {`,
    `  if (process.platform !== 'win32' || !targetDir) return;`,
    `  try {`,
    `    const norm = path.resolve(targetDir).toLowerCase().replace(/'/g, "''");`,
    `    const ps = [`,
    `      "$target = '" + norm + "'",`,
    `      "$selfPid = " + process.pid,`,
    `      "$procs = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $selfPid -and ($_.Name -ieq 'node.exe' -or $_.Name -ieq 'cmd.exe') -and $_.CommandLine -and $_.CommandLine.ToLower().Contains($target) }",`,
    `      "foreach ($p in $procs) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }"`,
    `    ].join('; ');`,
    `    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 6000, stdio: 'ignore' });`,
    `  } catch {}`,
    `}`,
    `async function rmRetry(p) {`,
    `  if (!p) return;`,
    `  for (let i = 0; i < 30; i += 1) {`,
    `    const st = fs.lstatSync(p, { throwIfNoEntry: false });`,
    `    if (!st) return;`,
    `    try {`,
    `      if (st.isSymbolicLink()) {`,
    `        try { fs.rmdirSync(p); } catch { fs.unlinkSync(p); }`,
    `      } else {`,
    `        fs.rmSync(p, { recursive: true, force: true });`,
    `      }`,
    `      return;`,
    `    } catch {`,
    `      if (i === 1 && CFG.targetDir && p === CFG.targetDir) terminatePluginProcessesWin(CFG.targetDir);`,
    `      await sleep(250);`,
    `    }`,
    `  }`,
    `}`,
    `async function run() {`,
    `  const deadline = Date.now() + 8000;`,
    `  while (CFG.parentPid > 0 && isAlive(CFG.parentPid) && Date.now() < deadline) {`,
    `    await sleep(150);`,
    `  }`,
    `  await sleep(250);`,
    `  if (CFG.targetDir) {`,
    `    terminatePluginProcessesWin(CFG.targetDir);`,
    `    await sleep(200);`,
    `    await rmRetry(CFG.targetDir);`,
    `  }`,
    `  if (CFG.purgeData) {`,
    `    if (CFG.sidecarDataRoot) await rmRetry(CFG.sidecarDataRoot);`,
    `    if (CFG.pluginDataDir && fs.existsSync(CFG.pluginDataDir)) {`,
    `      if (CFG.keepPendingAsarFiles) {`,
    `        for (const entry of fs.readdirSync(CFG.pluginDataDir, { withFileTypes: true })) {`,
    `          if (KEEP_PENDING.has(entry.name)) continue;`,
    `          await rmRetry(path.join(CFG.pluginDataDir, entry.name));`,
    `        }`,
    `      } else {`,
    `        await rmRetry(CFG.pluginDataDir);`,
    `      }`,
    `    }`,
    `  }`,
    `  if (CFG.uninstallSentinel) { try { fs.rmSync(CFG.uninstallSentinel, { force: true }); } catch {} }`,
    `  try { fs.rmSync(SELF, { force: true }); } catch {}`,
    `}`,
    `run().finally(() => process.exit(0));`,
    ``,
  ].join('\n');
}

async function spawnDetachedCleanupHelper(options) {
  const helperPath = path.join(
    os.tmpdir(),
    `agy_monitor_uninstall_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.mjs`,
  );
  const source = buildDetachedCleanupHelperSource(options);
  await fsp.writeFile(helperPath, source, 'utf8');
  const runtime = resolveDetachedNodeRuntime();
  const child = spawn(runtime.execPath, [helperPath], {
    cwd: os.tmpdir(),
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: runtime.env,
  });
  child.unref?.();
  return { helperPath, pid: child.pid || 0 };
}

/**
 * Execute full local machine repair + clean uninstall of AGY Console.
 */
export async function repairAndUninstallPlugin({
  paths = {},
  targetDir = undefined,
  purgeData = false,
  removePluginFiles = true,
  deferSelfRemoval = false,
  allowGitRepo = false,
  stopLiveServices = null,
  clearCdpHostDom = null,
  resetStoredSwitches = null,
  restoreAsarFn = restoreStockAsar,
  uninstallStatusLineFn = uninstallOfficialStatusLineHook,
  restoreOpacityFn = restoreHostOpacityFallback,
  spawnCleanupHelperFn = spawnDetachedCleanupHelper,
} = {}) {
  const resolvedTargetDir = path.resolve(targetDir || resolveInstalledPluginDir(paths));
  const pluginDataDir = typeof paths?.pluginDataDir === 'string' && paths.pluginDataDir ? path.resolve(paths.pluginDataDir) : '';
  const sidecarDataRoot = resolveSidecarDataRoot(paths);
  const steps = [];

  const targetExistsEarly = Boolean(fs.lstatSync(resolvedTargetDir, { throwIfNoEntry: false }));
  const targetIsGitRepoEarly = !allowGitRepo && targetExistsEarly && fs.existsSync(path.join(resolvedTargetDir, '.git'));
  const uninstallSentinel =
    pluginDataDir && removePluginFiles && !targetIsGitRepoEarly
      ? path.join(pluginDataDir, 'uninstalling.lock')
      : '';
  if (uninstallSentinel) {
    try {
      fs.mkdirSync(pluginDataDir, { recursive: true });
      fs.writeFileSync(uninstallSentinel, `${JSON.stringify({ pid: process.pid, startedAtMs: Date.now() })}\n`, 'utf8');
    } catch {
      // non-fatal sentinel write error
    }
  }

  // Step 1: Stop live watchers & external companions + restore host window opacity
  if (typeof stopLiveServices === 'function') {
    await Promise.resolve(stopLiveServices()).catch(() => {});
  }
  const companionRes = await stopAllCompanions(paths, restoreOpacityFn);
  steps.push({
    id: 'companions',
    ok: true,
    label: '已停止伴侣进程并恢复窗口透明度',
    stopped: companionRes.stopped,
    opacityRestored: companionRes.opacityRestored,
  });

  // Step 2: Revert live CDP DOM / host i18n and remove runtime staged / launcher files
  let cdpCleared = false;
  if (typeof clearCdpHostDom === 'function') {
    try {
      await Promise.resolve(clearCdpHostDom());
      cdpCleared = true;
    } catch {
      cdpCleared = false;
    }
  }
  const removedStagedFiles = [];
  if (pluginDataDir && fs.existsSync(pluginDataDir)) {
    for (const fileName of RUNTIME_STAGED_AND_LAUNCHER_FILES) {
      const fullPath = path.join(pluginDataDir, fileName);
      if (fs.existsSync(fullPath)) {
        try {
          fs.rmSync(fullPath, { force: true });
          removedStagedFiles.push(fileName);
        } catch {
          // ignore
        }
      }
    }
  }
  steps.push({
    id: 'staged_assets',
    ok: true,
    label: '已清理实时注入资源与快捷启动项',
    cdpCleared,
    removedCount: removedStagedFiles.length,
  });

  // Step 3: Restore stock Antigravity app.asar (or queue atomic restore on Antigravity exit)
  let asarRestored = false;
  let asarAlreadyStock = false;
  let asarPendingRestart = false;
  let asarError = '';
  try {
    const asarRes = await Promise.resolve(restoreAsarFn(paths));
    asarAlreadyStock = Boolean(asarRes?.alreadyStock);
    asarRestored = Boolean(asarRes?.ok && asarRes?.diskWritten && !asarAlreadyStock);
    asarPendingRestart = Boolean(asarRes?.queuedForExit || (asarRes?.pendingRestart && !asarRes?.diskWritten));
    if (!asarRes?.ok && asarRes?.error) {
      asarError = String(asarRes.error);
    }
  } catch (err) {
    asarError = err?.message || '还原 app.asar 失败';
  }
  steps.push({
    id: 'asar',
    ok: !asarError,
    label: asarAlreadyStock
      ? 'Antigravity 原版 app.asar 完好，无需还原'
      : asarRestored
        ? '已还原 Antigravity 原版 app.asar'
        : asarPendingRestart
          ? '已备好原版 app.asar，关闭 Antigravity 后将自动完成还原'
          : asarError || '未检测到需要还原的 app.asar',
    alreadyStock: asarAlreadyStock,
    restored: asarRestored,
    pendingRestart: asarPendingRestart,
    error: asarError || undefined,
  });

  // Step 4: Remove official CLI statusLine callback from ~/.gemini/antigravity-cli/settings.json
  let statusLineRemoved = false;
  let statusLineError = '';
  try {
    const slRes = await Promise.resolve(uninstallStatusLineFn(paths));
    statusLineRemoved = Boolean(slRes?.ok);
    if (!slRes?.ok && slRes?.error) {
      statusLineError = String(slRes.error);
    }
  } catch (err) {
    statusLineError = err?.message || '移除 CLI statusLine 失败';
  }
  steps.push({
    id: 'statusline',
    ok: statusLineRemoved,
    label: statusLineRemoved ? '已移除官方 CLI statusLine 回调配置' : statusLineError || '跳过 CLI 配置',
    error: statusLineError || undefined,
  });

  // Step 5: Reset persisted intrusive toggles when keeping user data
  if (!purgeData && typeof resetStoredSwitches === 'function') {
    await Promise.resolve(resetStoredSwitches()).catch(() => {});
  }

  // Step 6: Remove installed plugin directory (and optional user data)
  let removedPlugin = false;
  let scheduledSelfRemoval = false;
  let skippedDevRepo = false;
  let purgedData = false;
  let removeError = '';

  const targetExists = Boolean(fs.lstatSync(resolvedTargetDir, { throwIfNoEntry: false }));
  const targetIsGitRepo = !allowGitRepo && targetExists && fs.existsSync(path.join(resolvedTargetDir, '.git'));
  const runningInsideTarget = Boolean(
    paths?.pluginRoot && isPathInsideOrSame(paths.pluginRoot, resolvedTargetDir),
  );
  const shouldDeferRemoval = Boolean(deferSelfRemoval && (runningInsideTarget || purgeData));

  if (removePluginFiles && targetIsGitRepo) {
    skippedDevRepo = true;
  } else if (removePluginFiles) {
    if (targetExists) {
      neutralizeInstalledRulesAndHooksSync(resolvedTargetDir);
    }
    if (shouldDeferRemoval) {
      try {
        await Promise.resolve(
          spawnCleanupHelperFn({
            parentPid: process.pid,
            targetDir: targetExists ? resolvedTargetDir : '',
            pluginDataDir,
            sidecarDataRoot,
            purgeData: Boolean(purgeData),
            keepPendingAsarFiles: Boolean(asarPendingRestart),
            uninstallSentinel,
          }),
        );
        removedPlugin = targetExists;
        scheduledSelfRemoval = true;
        purgedData = Boolean(purgeData);
      } catch (err) {
        removeError = err?.message || '启动后台卸载清理失败';
      }
    } else {
      try {
        if (targetExists) {
          removedPlugin = removePathWithRetrySync(resolvedTargetDir);
        }
        if (purgeData) {
          if (sidecarDataRoot && fs.existsSync(sidecarDataRoot)) {
            removePathWithRetrySync(sidecarDataRoot);
            purgedData = true;
          }
          if (pluginDataDir && fs.existsSync(pluginDataDir)) {
            const keepSet = asarPendingRestart
              ? new Set(['pending_asar_job.json', 'pending_asar_worker.pid', 'backups'])
              : new Set();
            if (purgeDirPreservingFilesSync(pluginDataDir, keepSet)) {
              purgedData = true;
            }
          }
        }
        if (uninstallSentinel && fs.existsSync(uninstallSentinel)) {
          try {
            fs.rmSync(uninstallSentinel, { force: true });
          } catch {
            // ignore
          }
        }
      } catch (err) {
        removeError = err?.message || '移除插件目录失败';
      }
    }
  }

  steps.push({
    id: 'plugin_files',
    ok: !removeError,
    label: removeError
      ? `移除插件目录失败：${removeError}`
      : skippedDevRepo
        ? '检测到 Git 开发源码仓库，已仅修复本机设置并跳过删除源码目录'
        : scheduledSelfRemoval
          ? '已安排退出后彻底移除插件目录'
          : removedPlugin
            ? '已移除插件安装目录'
            : '未检测到可移除的插件安装目录',
    targetDir: resolvedTargetDir,
    removedPlugin,
    scheduledSelfRemoval,
    skippedDevRepo,
    purgedData,
    error: removeError || undefined,
  });

  const ok = !removeError;
  const restartRequired = true;
  const message = !ok
    ? `卸载未完全成功：${removeError}`
    : asarPendingRestart
      ? '本机设置已修复并完成卸载；请关闭并重启一次 Antigravity，原版 app.asar 将在退出时自动还原。'
      : '本机设置已全部修复并卸载 AGY Console；重启一次 Antigravity 即可彻底清理面板缓存。';

  return {
    ok,
    message,
    restartRequired,
    targetDir: resolvedTargetDir,
    pluginDataDir,
    removedPlugin,
    scheduledSelfRemoval,
    skippedDevRepo,
    purgedData,
    asarRestored,
    asarAlreadyStock,
    asarPendingRestart,
    statusLineRemoved,
    opacityRestored: companionRes.opacityRestored,
    companionsStopped: companionRes.stopped,
    sameAsPluginRoot: Boolean(paths?.pluginRoot && samePathLoose(paths.pluginRoot, resolvedTargetDir)),
    steps,
  };
}
