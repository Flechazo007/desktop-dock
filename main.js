'use strict';

const {
  app, BrowserWindow, ipcMain, screen, shell, Menu, Tray, nativeImage, dialog, powerMonitor
} = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFileSync, execFile } = require('child_process');
const { COLS, PER_PAGE, buildPages } = require('./src/layout');

const SHOT_MODE = process.argv.includes('--shot');

/* 用户数据放 %APPDATA%\desktop-dock\，不再跟程序文件混在一起，
   这样以后更新 / 覆盖程序目录都不会动到收纳内容和摆放位置。
   老版本把 config.json 存在程序目录，首次启动会自动拷一份过来。 */
const DATA_DIR = app.getPath('userData');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const CONFIG_BAK = path.join(DATA_DIR, 'config.bak.json');
const DESKTOP_VISIBILITY_STATE_PATH = path.join(DATA_DIR, 'desktop-visibility.json');
const TASKBAR_APPEARANCE_STATE_PATH = path.join(DATA_DIR, 'taskbar-appearance.json');
const LEGACY_CONFIG = path.join(__dirname, 'config.json');

// 窗口四周留白，用来放柔和投影 / 环境光，避免被窗口边界裁掉
// 横框下沿贴着任务栏，所以下方留白小一些，免得挡住任务栏的点击
const M_SIDE = 26;
const M_TOP = 26;
const M_BOTTOM = 16;
const BAR_H = 72;
const BAR_WIN_H = BAR_H + M_TOP + M_BOTTOM;
const PANEL_W = 832;
const PANEL_H = 672;
const MAX_FAV = 12;

let barWin = null;
let panelWin = null;
let tray = null;
let config = null;
let userHidden = false;
let menuGuard = 0;
let flashTimer = null;
let pushTimer = null;
let desktopSyncTimer = null;
let desktopVisibilityRetryTimer = null;
let desktopAppearanceUpdate = null;
const DESKTOP_VISIBILITY_RETRY_DELAYS = [2000, 5000, 10000, 20000];
const desktopWatchers = [];
let lastBarWidth = 620;
const iconCache = new Map();

/* ------------------------------------------------------------------ 配置 */

// 建数据目录，并把老版本放在程序目录里的数据拷过来（只拷一次，绝不删除原文件）
function ensureDataDir() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
  const copyOnce = (from, to) => {
    try {
      if (!fs.existsSync(to) && fs.existsSync(from)) {
        fs.copyFileSync(from, to);
        console.log('已迁移用户数据', from, '->', to);
      }
    } catch (e) { console.error('迁移用户数据失败', from, e.message); }
  };
  copyOnce(LEGACY_CONFIG, CONFIG_PATH);
  copyOnce(LEGACY_LINK_CACHE, LINK_CACHE_PATH);
}

function readJsonFile(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; }
}

/* 启动耗时埋点：设置环境变量 DOCK_TRACE=1 时写 startup-trace.log，平时完全不写 */
const TRACE = !!process.env.DOCK_TRACE;
const T0 = Date.now();
function mark(name) {
  if (!TRACE) return;
  try {
    fs.appendFileSync(path.join(DATA_DIR, 'startup-trace.log'), `${Date.now() - T0}\t${name}\t+${Date.now() - T0 - (mark.last || 0)}ms\n`);
    mark.last = Date.now() - T0;
    console.log('TRACE', name, Date.now() - T0);
  } catch (_) {}
}

function defaultConfig() {
  return {
    version: 2,
    autostart: false,
    bar: { height: 76, bottomOffset: 4, alwaysOnTop: false, favorites: [] },
    panel: { width: PANEL_W, height: PANEL_H, theme: 'glass' },
    items: []
  };
}

function newId() {
  return crypto.randomUUID();
}

function ensureTree(list) {
  for (const it of list) {
    if (!it.id) it.id = newId();
    if (it.cell) {
      const c = it.cell;
      if (!Number.isInteger(c.p) || !Number.isInteger(c.c) || !Number.isInteger(c.r) ||
          c.p < 0 || c.c < 0 || c.r < 0 || c.c > 6 || c.r > 4) delete it.cell;
    }
    if (it.type === 'folder') {
      it.type = 'group';
      it.size = it.size || 2;
    }
    if (it.type === 'group') {
      it.children = Array.isArray(it.children) ? it.children : [];
      it.size = it.size === 3 ? 3 : 2;
      ensureTree(it.children);
    } else {
      it.type = 'app';
    }
  }
  return list;
}

function loadConfig() {
  // 主文件读不出来（损坏 / 被清空）时退回上一版备份，避免退回原始状态
  let raw = readJsonFile(CONFIG_PATH);
  if (!raw) {
    raw = readJsonFile(CONFIG_BAK);
    if (raw) console.warn('config.json 无法解析，已从 config.bak.json 恢复');
  }

  const base = defaultConfig();
  config = base;

  if (raw) {
    config.bar = Object.assign({}, base.bar, raw.bar || {});
    config.panel = Object.assign({}, base.panel, raw.panel || {});
    config.panel.theme = config.panel.theme === 'jelly' ? 'jelly' : 'glass';
    config.autostart = autostartGet();
    config.items = ensureTree(Array.isArray(raw.items) ? raw.items : []);
    // v1 -> v2：旧配置里没有 favorites，用前 8 个应用补上
    if (!Array.isArray(raw.bar && raw.bar.favorites)) {
      config.bar.favorites = config.items
        .filter((x) => x.type === 'app')
        .slice(0, 8)
        .map((x) => x.id);
    }
  } else {
    config.items = ensureTree(scanDesktop().map((it) => Object.assign({ id: newId() }, it)));
    config.bar.favorites = config.items
      .filter((x) => x.type === 'app')
      .slice(0, 8)
      .map((x) => x.id);
    saveConfig();
  }

  // 收藏里的失效 id 清理一遍；收藏只允许应用
  const valid = new Set();
  const walk = (list) => {
    for (const it of list) {
      valid.add(it.id);
      if (it.type === 'group') walk(it.children);
    }
  };
  walk(config.items);
  const favSet = new Set();
  config.bar.favorites = (config.bar.favorites || []).filter((id) => {
    if (!valid.has(id) || favSet.has(id)) return false;
    const e = findEntry(id);
    return e && e.item.type === 'app';
  });
  config.bar.favorites.length = Math.min(config.bar.favorites.length, MAX_FAV);
  saveConfig();
}

function saveConfig() {
  if (SHOT_MODE) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const json = JSON.stringify(config, null, 2);
    // 先把上一版内容留成备份（仅当它是合法 JSON），再原子替换主文件
    try {
      const cur = fs.readFileSync(CONFIG_PATH, 'utf8');
      JSON.parse(cur);
      fs.writeFileSync(CONFIG_BAK, cur, 'utf8');
    } catch (_) {}
    const tmp = CONFIG_PATH + '.tmp';
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, CONFIG_PATH);
  } catch (e) {
    console.error('保存配置失败', e);
  }
}

/* ------------------------------------------ 开机自启（「启动」文件夹快捷方式） */

const STARTUP_LNK = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', '桌面收纳坞.lnk');

function autostartGet() {
  try { return fs.existsSync(STARTUP_LNK); } catch (_) { return false; }
}

function autostartSet(on) {
  try {
    if (on) {
      fs.mkdirSync(path.dirname(STARTUP_LNK), { recursive: true });
      const wscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
      const ok = shell.writeShortcutLink(STARTUP_LNK, 'create', {
        target: wscript,
        args: `"${path.join(__dirname, '启动收纳坞.vbs')}"`,
        cwd: __dirname,
        icon: path.join(__dirname, 'icon.ico'),
        iconIndex: 0,
        description: '桌面收纳坞'
      });
      config.autostart = !!ok && fs.existsSync(STARTUP_LNK);
      saveConfig();
      return config.autostart;
    }
    if (fs.existsSync(STARTUP_LNK)) fs.unlinkSync(STARTUP_LNK);
    config.autostart = false;
    saveConfig();
    return true;
  } catch (e) {
    console.error('设置开机自启失败', e.message);
    return false;
  }
}

// 说明：不做「lnk 被删就自动补回」——否则用 取消开机自启.vbs / 任务管理器禁用后，
// 下次启动又被补上，用户会以为关不掉。开关以「启动」文件夹里 lnk 是否存在为准。

/* ------------------------------------------------------- 桌面扫描 / 图标 */

function desktopDirectories() {
  const dirs = new Set();
  try { dirs.add(app.getPath('desktop')); } catch (_) {}
  if (process.env.PUBLIC) dirs.add(path.join(process.env.PUBLIC, 'Desktop'));
  dirs.add('C:\\Users\\Public\\Desktop');
  return dirs;
}

function scanDesktop() {
  const exts = new Set(['.lnk', '.url', '.exe', '.bat', '.cmd', '.appref-ms']);
  const found = new Map();
  for (const dir of desktopDirectories()) {
    if (!dir) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const name = entry.name;
        const ext = path.extname(name).toLowerCase();
        if (entry.isDirectory() || !exts.has(ext)) continue;
        const appName = path.basename(name, ext);
        if (/收纳坞|DesktopDock/i.test(appName)) continue;
        const filePath = path.join(dir, name);
        found.set(normalizeShortcutPath(filePath), { type: 'app', name: appName, path: filePath });
      }
    } catch (_) {}
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

function normalizeShortcutPath(filePath) {
  return path.win32.normalize(filePath).toLowerCase();
}

function importMissingDesktopShortcuts(shortcuts = scanDesktop()) {
  const existingPaths = new Set();
  const collectPaths = (items) => {
    for (const item of items) {
      if (item.type === 'group') collectPaths(item.children || []);
      else if (item.path) existingPaths.add(normalizeShortcutPath(item.path));
    }
  };
  collectPaths(config.items);

  const added = shortcuts.filter((item) => !existingPaths.has(normalizeShortcutPath(item.path)));
  if (!added.length) return 0;

  // 固定当前布局，并从最后一个实际占用的格子后面开始追加。
  let next = 0;
  for (const tiles of buildPages(config.items, true)) {
    for (const { item, page, col, row, span } of tiles) {
      item.cell = { p: page, c: col, r: row };
      const last = page * PER_PAGE + (row + span - 1) * COLS + col + span - 1;
      next = Math.max(next, last + 1);
    }
  }
  for (const item of added) {
    const cell = { p: Math.floor(next / PER_PAGE), c: next % COLS, r: Math.floor(next % PER_PAGE / COLS) };
    config.items.push({ ...item, id: newId(), cell });
    next++;
  }
  return added.length;
}

function syncDesktopShortcuts() {
  const added = importMissingDesktopShortcuts();
  if (added) afterChange();
  return added;
}

function watchDesktopShortcuts() {
  let knownPaths = new Set(scanDesktop().map((item) => normalizeShortcutPath(item.path)));
  const scheduleSync = () => {
    clearTimeout(desktopSyncTimer);
    desktopSyncTimer = setTimeout(() => {
      const shortcuts = scanDesktop();
      const newShortcuts = shortcuts.filter((item) => !knownPaths.has(normalizeShortcutPath(item.path)));
      knownPaths = new Set(shortcuts.map((item) => normalizeShortcutPath(item.path)));
      if (importMissingDesktopShortcuts(newShortcuts)) {
        saveConfig();
        pushState();
      }
    }, 450);
  };
  for (const dir of desktopDirectories()) {
    try {
      const watcher = fs.watch(dir, scheduleSync);
      watcher.on('error', (error) => console.warn('无法监听桌面快捷方式变化。', error.message));
      desktopWatchers.push(watcher);
    } catch (error) {
      console.warn('无法监听桌面快捷方式变化。', error.message);
    }
  }
}

/* 现场编译 C# 调 Win32 的辅助：同步版给退出流程用，异步版给启动用（别阻塞主线程） */
function psSync(script, timeout = 9000) {
  return String(execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script
  ], { encoding: 'utf8', windowsHide: true, timeout }));
}

function psAsync(script, timeout = 9000) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script
    ], { encoding: 'utf8', windowsHide: true, timeout }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout || ''));
    });
  });
}

function iconsScript(desiredHidden) {
  const desiredValue = desiredHidden === null ? -1 : (desiredHidden ? 1 : 0);
  const source = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32;

public static class DesktopDockDesktopIcons {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindow(string className, string windowName);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string className, string windowName);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    private static extern int GetWindowLong(IntPtr window, int index);

    [DllImport("user32.dll")]
    private static extern bool ShowWindowAsync(IntPtr window, int command);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, IntPtr lParam,
        uint flags, uint timeout, out IntPtr result);

    private static int ReadHidden() {
        using (var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced")) {
            return key == null ? 0 : Convert.ToInt32(key.GetValue("HideIcons", 0));
        }
    }

    private static bool Matches(IntPtr icons, int desired) {
        // 只检查图标窗口自身，避免将 Win+D 或父窗口暂时不可见当作隐藏成功。
        int style = GetWindowLong(icons, -16);
        bool hidden = (style & 0x10000000) == 0;
        return style != 0 && ReadHidden() == desired && hidden == (desired == 1);
    }

    public static int Apply(int desired) {
        int current = ReadHidden();
        if (desired < 0) return current;

        IntPtr desktop = FindWindow("Progman", null);
        IntPtr window = FindWindowEx(desktop, IntPtr.Zero, "SHELLDLL_DefView", null);
        IntPtr worker = IntPtr.Zero;
        while (window == IntPtr.Zero) {
            worker = FindWindowEx(IntPtr.Zero, worker, "WorkerW", null);
            if (worker == IntPtr.Zero) break;
            window = FindWindowEx(worker, IntPtr.Zero, "SHELLDLL_DefView", null);
        }
        if (window == IntPtr.Zero) throw new InvalidOperationException("Could not find the Windows desktop window.");

        IntPtr icons = FindWindowEx(window, IntPtr.Zero, "SysListView32", null);
        if (icons == IntPtr.Zero) throw new InvalidOperationException("The Windows desktop icon view is not ready.");
        if (Matches(icons, desired)) return desired;

        if (current != desired) {
            IntPtr result;
            IntPtr sent = SendMessageTimeout(window, 0x0111, (IntPtr)0x7402, IntPtr.Zero, 0x0002, 1500, out result);
            if (sent == IntPtr.Zero) throw new InvalidOperationException("Windows did not accept the desktop icon visibility command.");
        } else {
            // Explorer 重新创建图标窗口时，窗口可见性可能暂时和已保存的设置不同。
            ShowWindowAsync(icons, desired == 1 ? 0 : 8);
        }

        DateTime deadline = DateTime.UtcNow.AddSeconds(2);
        do {
            Thread.Sleep(100);
            if (Matches(icons, desired)) return desired;
        } while (DateTime.UtcNow < deadline);

        throw new InvalidOperationException("Windows did not confirm the desktop icon visibility change.");
    }
}`;
  return `Add-Type -TypeDefinition @'\n${source}\n'@\n[DesktopDockDesktopIcons]::Apply(${desiredValue})`;
}

function parseHidden(stdout) {
  const match = String(stdout).trim().match(/(?:^|\r?\n)([01])\s*$/);
  if (!match) throw new Error('Windows did not return the desktop icon visibility state.');
  return match[1] === '1';
}

// 同步（退出时恢复用）
function runDesktopIconVisibilityCommand(desiredHidden) {
  return parseHidden(psSync(iconsScript(desiredHidden)));
}

function saveDesktopVisibilityState(state) {
  const temporaryPath = DESKTOP_VISIBILITY_STATE_PATH + '.tmp';
  fs.writeFileSync(temporaryPath, JSON.stringify(state), 'utf8');
  fs.renameSync(temporaryPath, DESKTOP_VISIBILITY_STATE_PATH);
}

// 启动时用：全程异步，别占用主线程（现场编译 C# 要 4 秒左右）
async function hideDesktopIconsAsync() {
  const saved = readJsonFile(DESKTOP_VISIBILITY_STATE_PATH);
  if (!saved || typeof saved.restoreHidden !== 'boolean') {
    const restoreHidden = parseHidden(await psAsync(iconsScript(null)));
    if (app.isQuitting) return;
    saveDesktopVisibilityState({ restoreHidden });
  }
  if (!(await psAsync(iconsScript(true)).then(parseHidden))) {
    throw new Error('Windows did not hide desktop icons.');
  }
}

function ensureDesktopIconsHidden(attempt = 0) {
  if (app.isQuitting) return;
  desktopAppearanceUpdate = hideDesktopIconsAsync()
    .then(() => {
      mark('hideIcons');
      // 登录后 Explorer 仍可能重新创建桌面图标窗口，再复查一次。
      return attempt === 0 ? DESKTOP_VISIBILITY_RETRY_DELAYS[0] : null;
    })
    .catch((error) => {
      const delay = DESKTOP_VISIBILITY_RETRY_DELAYS[attempt];
      if (delay !== undefined) return delay;
      console.error('隐藏桌面图标失败。', error.message);
      return null;
    })
    .then((delay) => {
      desktopAppearanceUpdate = null;
      if (delay === null || app.isQuitting) return;
      desktopVisibilityRetryTimer = setTimeout(() => ensureDesktopIconsHidden(attempt + 1), delay);
    });
}

function restoreDesktopIcons() {
  if (SHOT_MODE || !fs.existsSync(DESKTOP_VISIBILITY_STATE_PATH)) return;

  const saved = readJsonFile(DESKTOP_VISIBILITY_STATE_PATH);
  if (!saved || typeof saved.restoreHidden !== 'boolean') return;

  try {
    runDesktopIconVisibilityCommand(saved.restoreHidden);
    fs.unlinkSync(DESKTOP_VISIBILITY_STATE_PATH);
  } catch (error) {
    console.error('恢复桌面图标显示状态失败。', error.message);
  }
}

function taskbarScript(accentState) {
  const source = `
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class DesktopDockTaskbarAppearance {
    [StructLayout(LayoutKind.Sequential)]
    private struct AccentPolicy {
        public int State;
        public int Flags;
        public int GradientColor;
        public int AnimationId;
        public int BorderColor;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WindowCompositionAttributeData {
        public int Attribute;
        public IntPtr Data;
        public int Size;
    }

    private delegate bool EnumWindowsCallback(IntPtr window, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsCallback callback, IntPtr parameter);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder className, int maxCount);

    [DllImport("user32.dll", EntryPoint = "SetWindowCompositionAttribute", SetLastError = true)]
    private static extern bool SetWindowCompositionAttribute(IntPtr window, ref WindowCompositionAttributeData data);

    public static string Apply(int accentState) {
        var results = new StringBuilder();
        bool foundTaskbar = false;
        bool failed = false;
        EnumWindows((window, parameter) => {
            var className = new StringBuilder(128);
            GetClassName(window, className, className.Capacity);
            string name = className.ToString();
            if (name != "Shell_TrayWnd" && name != "Shell_SecondaryTrayWnd") return true;

            foundTaskbar = true;
            var policy = new AccentPolicy { State = accentState, Flags = accentState == 2 ? 2 : 0 };
            int size = Marshal.SizeOf(typeof(AccentPolicy));
            IntPtr memory = Marshal.AllocHGlobal(size);
            try {
                Marshal.StructureToPtr(policy, memory, false);
                var data = new WindowCompositionAttributeData { Attribute = 19, Data = memory, Size = size };
                bool applied = SetWindowCompositionAttribute(window, ref data);
                results.Append(name).Append(':').Append(applied ? "ok" : "failed").Append(' ');
                if (!applied) failed = true;
            } finally {
                Marshal.FreeHGlobal(memory);
            }
            return !failed;
        }, IntPtr.Zero);

        if (!foundTaskbar) throw new InvalidOperationException("Could not find the Windows taskbar.");
        if (failed) throw new InvalidOperationException("Windows rejected a taskbar appearance change.");
        return results.ToString().Trim();
    }
}`;
  return `Add-Type -TypeDefinition @'\n${source}\n'@\n[DesktopDockTaskbarAppearance]::Apply(${accentState})`;
}

// 同步（退出时恢复用）
function runTaskbarAppearanceCommand(accentState) {
  return psSync(taskbarScript(accentState), 8000).trim();
}

// 异步（启动时用）
function runTaskbarAsync(accentState) {
  return psAsync(taskbarScript(accentState)).then((s) => String(s).trim());
}

// 启动时用：异步版，之前的残留状态也用异步恢复，免得开机时卡住界面
async function applyTaskbarTransparencyAsync() {
  if (SHOT_MODE) return;
  try {
    if (fs.existsSync(TASKBAR_APPEARANCE_STATE_PATH)) {
      const saved = readJsonFile(TASKBAR_APPEARANCE_STATE_PATH);
      if (saved && saved.restore === 'windows-default') {
        await runTaskbarAsync(0);
      }
      try { fs.unlinkSync(TASKBAR_APPEARANCE_STATE_PATH); } catch (_) {}
    }
    const temporaryPath = TASKBAR_APPEARANCE_STATE_PATH + '.tmp';
    fs.writeFileSync(temporaryPath, JSON.stringify({ restore: 'windows-default' }), 'utf8');
    fs.renameSync(temporaryPath, TASKBAR_APPEARANCE_STATE_PATH);
    const result = await runTaskbarAsync(2);
    if (!/(?:Shell_TrayWnd|Shell_SecondaryTrayWnd):ok/.test(result)) {
      throw new Error('Windows did not confirm the taskbar appearance change.');
    }
  } catch (error) {
    console.error('设置任务栏透明效果失败，收纳坞仍将继续运行。', error.message);
    try { fs.unlinkSync(TASKBAR_APPEARANCE_STATE_PATH); } catch (_) {}
  }
}

function restoreTaskbarAppearance() {
  if (SHOT_MODE || !fs.existsSync(TASKBAR_APPEARANCE_STATE_PATH)) return;

  try {
    const saved = readJsonFile(TASKBAR_APPEARANCE_STATE_PATH);
    if (!saved || saved.restore !== 'windows-default') return;
    runTaskbarAppearanceCommand(0);
    fs.unlinkSync(TASKBAR_APPEARANCE_STATE_PATH);
  } catch (error) {
    console.error('恢复 Windows 任务栏默认外观失败。', error.message);
  }
}

/* --------------------------------------------------- 快捷方式目标解析 */

const LINK_CACHE_PATH = path.join(DATA_DIR, 'link-cache.json');
const LEGACY_LINK_CACHE = path.join(__dirname, 'link-cache.json');
let linkCache = {};

function loadLinkCache() {
  try {
    linkCache = JSON.parse(fs.readFileSync(LINK_CACHE_PATH, 'utf8')) || {};
  } catch (_) {
    linkCache = {};
  }
}

function saveLinkCache() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LINK_CACHE_PATH, JSON.stringify(linkCache, null, 1), 'utf8');
  } catch (_) {}
}

function allShortcutPaths() {
  const out = [];
  const walk = (list) => {
    for (const it of list) {
      if (it.type === 'group') walk(it.children || []);
      else if (it.path && /\.(lnk|url)$/i.test(it.path)) out.push(it.path);
    }
  };
  walk(config.items);
  return out;
}

function mtimeOf(p) {
  try { return fs.statSync(p).mtimeMs; } catch (_) { return 0; }
}

// 用一次 PowerShell 批量解析 .lnk（COM 读 TargetPath / IconLocation，比解析二进制可靠）
function resolveShortcuts(paths) {
  return new Promise((resolve) => {
    if (!paths.length) return resolve(false);
    let execFile;
    try { execFile = require('child_process').execFile; } catch (_) { return resolve(false); }

    const tmp = app.getPath('temp');
    const inFile = path.join(tmp, 'desktop-dock-links.in.json');
    const outFile = path.join(tmp, 'desktop-dock-links.out.json');
    const psFile = path.join(tmp, 'desktop-dock-links.ps1');
    const ps = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      '$list = Get-Content -LiteralPath $env:DOCK_IN -Raw -Encoding UTF8 | ConvertFrom-Json',
      '$sh = New-Object -ComObject WScript.Shell',
      '$res = @()',
      'foreach ($p in $list) {',
      '  try {',
      '    $sc = $sh.CreateShortcut($p)',
      '    $res += [pscustomobject]@{ p = $p; t = [string]$sc.TargetPath; i = [string]$sc.IconLocation; a = [string]$sc.Arguments; d = [string]$sc.WorkingDirectory }',
      '  } catch { }',
      '}',
      '@($res) | ConvertTo-Json -Compress | Set-Content -LiteralPath $env:DOCK_OUT -Encoding UTF8'
    ].join('\r\n');

    try {
      fs.writeFileSync(inFile, JSON.stringify(paths), 'utf8');
      fs.writeFileSync(psFile, ps, 'utf8');
    } catch (_) {
      return resolve(false);
    }

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', psFile],
      {
        windowsHide: true,
        timeout: 15000,
        env: Object.assign({}, process.env, { DOCK_IN: inFile, DOCK_OUT: outFile })
      },
      (err) => {
        if (err) {
          console.error('解析快捷方式失败', err.message);
          return resolve(false);
        }
        let rows = [];
        try {
          let txt = fs.readFileSync(outFile, 'utf8');
          txt = txt.replace(/^\uFEFF/, '').trim();
          const parsed = JSON.parse(txt);
          rows = Array.isArray(parsed) ? parsed : [parsed];
        } catch (e) {
          console.error('读取解析结果失败', e.message);
          return resolve(false);
        }
        let changed = false;
        for (const r of rows) {
          if (!r || !r.p) continue;
          const key = String(r.p).toLowerCase();
          const prev = linkCache[key] || {};
          const next = {
            target: r.t || '',
            icon: r.i || '',
            args: r.a || '',
            dir: r.d || '',
            mtime: mtimeOf(r.p)
          };
          // 解析失败（空 target 且无 icon）时不要把已经好用的旧记录覆盖成空的
          const empty = !next.target && !(next.icon || '').split(',')[0].trim();
          if (empty && prev.target) continue;
          if (JSON.stringify(prev) !== JSON.stringify(next)) {
            linkCache[key] = next;
            changed = true;
          }
        }
        if (changed) saveLinkCache();
        resolve(changed);
      }
    );
  });
}

// 记录是否「有用」：target 或 icon 至少有一个真实存在
function linkRecordOk(p, rec) {
  if (!rec) return false;
  const iconFile = (rec.icon || '').split(',')[0].trim();
  return !!((rec.target && fs.existsSync(rec.target)) || (iconFile && fs.existsSync(iconFile)));
}

function refreshLinkCacheIfNeeded(force) {
  const paths = allShortcutPaths();
  const todo = paths.filter((p) => {
    const rec = linkCache[p.toLowerCase()];
    if (!rec) return true;
    // 之前用 PowerShell 解析失败留下的空记录，mtime 一致也会被一直跳过 → 这里补上重试
    if (!linkRecordOk(p, rec)) return true;
    return rec.mtime !== mtimeOf(p) || !!force;
  });
  if (!todo.length) return Promise.resolve(false);
  return resolveShortcuts(todo);
}

/* -------------------------------------------------- .lnk 纯 Node 解析兜底 */

// PowerShell/COM 不可用（或被安全策略拦）时，直接从 .lnk 二进制里把目标路径捞出来
function parseLnkTarget(p) {
  let buf;
  try { buf = fs.readFileSync(p); } catch (_) { return ''; }
  if (buf.length < 0x4c || buf.readUInt32LE(0) !== 0x4c) return '';

  const flags = buf.readUInt32LE(0x14);
  let off = 0x4c;

  const pick = (cands, base) => {
    for (const c of cands) {
      if (!c) continue;
      const full = c.replace(/\0.*$/, '');
      if (!full) continue;
      if (/^[A-Za-z]:[\\/]/.test(full) && fs.existsSync(full)) return full;
      if (base && fs.existsSync(path.join(base, full))) return path.join(base, full);
    }
    return '';
  };

  // 1) LinkInfo（HasLinkInfo = 0x2）：LocalBasePath + CommonPathSuffix，或 Unicode 版本
  if (flags & 0x2) {
    let li = -1;
    if (flags & 0x1) {
      // 跳过 LinkTargetIDList：0x4C 处是 2 字节长度
      const idlSize = buf.readUInt16LE(0x4c);
      li = 0x4c + 2 + idlSize;
    } else {
      li = 0x4c;
    }
    try {
      if (li + 0x1c <= buf.length) {
        const infoSize = buf.readUInt32LE(li);
        const headSize = buf.readUInt32LE(li + 4);
        const baseOff = buf.readUInt32LE(li + 0x10);
        const suffixOff = buf.readUInt32LE(li + 0x18);
        const ansiBase = baseOff ? buf.toString('latin1', li + baseOff, li + infoSize).replace(/\0.*$/s, '') : '';
        const ansiSuffix = suffixOff ? buf.toString('latin1', li + suffixOff, li + infoSize).replace(/\0.*$/s, '') : '';
        const cands = [];
        if (ansiBase) cands.push(ansiBase + ansiSuffix);
        if (headSize >= 0x24) {
          const uniBaseOff = buf.readUInt32LE(li + 0x1c);
          const uniSuffixOff = buf.readUInt32LE(li + 0x20);
          const uniBase = uniBaseOff ? buf.toString('utf16le', li + uniBaseOff, li + infoSize).replace(/\0.*$/s, '') : '';
          const uniSuffix = uniSuffixOff ? buf.toString('utf16le', li + uniSuffixOff, li + infoSize).replace(/\0.*$/s, '') : '';
          if (uniBase) cands.push(uniBase + uniSuffix);
        }
        const hit = pick(cands, '');
        if (hit) return hit;
      }
    } catch (_) {}
  }

  // 2) 兜底：整份文件里扫 exe/ico 路径（ANSI/GBK 与 UTF-16LE 两种编码都试）
  const scans = [];
  const text = buf.toString('latin1');
  const re = /[A-Za-z]:[\\/][\x20-\x7e]{2,240}?\.(?:exe|ico|dll)/gi;
  let m;
  while ((m = re.exec(text))) scans.push(m[0]);
  const uni = buf.toString('utf16le');
  const re2 = /[A-Za-z]:[\\/][\x20-\x7e]{2,240}?\.(?:exe|ico)/gi;
  while ((m = re2.exec(uni))) scans.push(m[0]);
  // 兜底再试一次 GBK 解码，处理中文目录
  try {
    const gbk = new TextDecoder('gbk').decode(buf);
    const re3 = /[A-Za-z]:[\\/][^\0"<>|*?\r\n]{2,240}?\.(?:exe|ico)/gi;
    while ((m = re3.exec(gbk))) scans.push(m[0]);
  } catch (_) {}
  const exe = scans.filter((s) => /\.exe$/i.test(s) && fs.existsSync(s));
  if (exe.length) return exe[0];
  const ico = scans.filter((s) => /\.ico$/i.test(s) && fs.existsSync(s));
  return ico[0] || '';
}

// 用二进制解析结果补齐缓存里缺的记录
function lnkFallbackTarget(p) {
  const rec = linkCache[p.toLowerCase()];
  if (linkRecordOk(p, rec)) return '';
  const t = parseLnkTarget(p);
  if (!t) return '';
  if (!rec) linkCache[p.toLowerCase()] = { target: t, icon: '', args: '', dir: path.dirname(t), mtime: mtimeOf(p) };
  else { rec.target = t; rec.mtime = mtimeOf(p); }
  saveLinkCache();
  return t;
}

function urlIconFile(p) {
  try {
    const txt = fs.readFileSync(p, 'utf8');
    const m = txt.match(/^\s*IconFile\s*=\s*(.+)$/im);
    if (m) return m[1].trim().replace(/^"|"$/g, '');
  } catch (_) {}
  return '';
}

// .url 里的 URL=file:///D:/.../xxx.exe 这种本地目标，可以直接拿它的图标
function urlTargetFile(p) {
  try {
    const txt = fs.readFileSync(p, 'utf8');
    const m = txt.match(/^\s*URL\s*=\s*(.+)$/im);
    if (!m) return '';
    let u = m[1].trim();
    if (!/^file:\/\//i.test(u)) return '';
    u = decodeURIComponent(u.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\');
    if (fs.existsSync(u)) return u;
  } catch (_) {}
  return '';
}

// 决定“用哪个文件的图标”
function iconSourceFor(p) {
  const ext = path.extname(p).toLowerCase();
  if (ext === '.lnk') {
    const rec = linkCache[p.toLowerCase()];
    if (rec) {
      const iconPath = (rec.icon || '').split(',')[0].trim();
      if (iconPath && fs.existsSync(iconPath)) return iconPath;
      if (rec.target && fs.existsSync(rec.target)) return rec.target;
    }
    const t = lnkFallbackTarget(p);
    if (t) return t;
    return p;
  }
  if (ext === '.url') {
    const f = urlIconFile(p);
    if (f && fs.existsSync(f)) return f;
    const t = urlTargetFile(p);
    if (t) return t;
    return p;
  }
  return p;
}

/* Windows 的 SHGetFileInfo 在几十个并发调用时会偶发返回「通用图标」，
   所以这里限制并发（4 条），既快又不至于把 shell 打懵；
   再把几种通用图标的哈希认出来，遇到就当作失败，改用字母占位。 */
const ICON_CONCURRENCY = 4;
let iconActive = 0;
const iconWaiters = [];
let genericHashCache = null;

function acquireIconSlot() {
  if (iconActive < ICON_CONCURRENCY) {
    iconActive++;
    return Promise.resolve();
  }
  return new Promise((res) => iconWaiters.push(res));
}

function releaseIconSlot() {
  const next = iconWaiters.shift();
  if (next) next();
  else iconActive--;
}

async function shellIcon(src) {
  await acquireIconSlot();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const img = await app.getFileIcon(src, { size: 'large' });
        if (img && !img.isEmpty()) return img;
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 40 + attempt * 60));
    }
    return null;
  } finally {
    releaseIconSlot();
  }
}

function imageHash(img) {
  return crypto.createHash('md5').update(img.toPNG()).digest('hex');
}

// 现场造几个「没有图标」的文件，把系统返回的通用图标指纹收集起来
async function genericIconHashes() {
  if (genericHashCache) return genericHashCache;
  const set = new Set();
  const tmp = app.getPath('temp');
  const dir = path.join(tmp, 'dock-generic-dir');
  const seeds = [
    path.join(tmp, 'dock-generic.zzz'),
    path.join(tmp, 'dock-generic.exe'),
    path.join(tmp, 'dock-generic.html'),
    dir
  ];
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of seeds.slice(0, 3)) {
      if (!fs.existsSync(f)) fs.writeFileSync(f, Buffer.alloc(0));
    }
    for (const f of seeds) {
      const img = await shellIcon(f);
      if (img) set.add(imageHash(img));
    }
  } catch (_) {}
  genericHashCache = set;
  return set;
}

async function iconFor(p) {
  if (!p) return null;
  if (iconCache.has(p)) return iconCache.get(p);
  let url = null;
  const src = iconSourceFor(p);
  try {
    if (/\.(ico|png|jpg|jpeg|bmp)$/i.test(src)) {
      if (fs.existsSync(src)) url = require('url').pathToFileURL(src).href;
    } else {
      const generic = await genericIconHashes();
      let img = await shellIcon(src);
      if (img && generic.has(imageHash(img))) {
        // 拿到的是通用图标 → 若是快捷方式，再试一次解析出来的真实目标
        const alt = /\.lnk$/i.test(p) ? parseLnkTarget(p) : (/\.url$/i.test(p) ? urlTargetFile(p) : '');
        if (alt && alt !== src && /\.(exe|ico)$/i.test(alt)) {
          const img2 = await shellIcon(alt);
          img = img2 && !generic.has(imageHash(img2)) ? img2 : null;
        } else {
          img = null;
        }
      }
      if (img && !img.isEmpty()) url = img.toDataURL();
    }
  } catch (_) {}
  iconCache.set(p, url);
  if (url) scheduleIconSave();
  return url;
}

/* 图标落盘缓存：开机时直接从磁盘读，不用再一个个问 shell 要（首启动才慢一次） */
const ICON_CACHE_PATH = path.join(DATA_DIR, 'icons.json');
let iconSaveTimer = null;

function loadIconCache() {
  const raw = readJsonFile(ICON_CACHE_PATH);
  if (!raw || typeof raw !== 'object') return;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' && v.startsWith('data:')) iconCache.set(k, v);
  }
}

function scheduleIconSave() {
  if (SHOT_MODE || iconSaveTimer) return;
  iconSaveTimer = setTimeout(() => {
    iconSaveTimer = null;
    try {
      const obj = {};
      for (const [k, v] of iconCache) if (v) obj[k] = v;
      fs.writeFileSync(ICON_CACHE_PATH + '.tmp', JSON.stringify(obj), 'utf8');
      fs.renameSync(ICON_CACHE_PATH + '.tmp', ICON_CACHE_PATH);
    } catch (_) {}
  }, 1500);
}

/* --------------------------------------------------------- 数据查询/修改 */

function findEntry(id, list, parentId) {
  const arr = list || config.items;
  for (let i = 0; i < arr.length; i++) {
    const it = arr[i];
    if (it.id === id) return { list: arr, index: i, item: it, parentId: parentId || null };
    if (it.type === 'group') {
      const hit = findEntry(id, it.children || [], it.id);
      if (hit) return hit;
    }
  }
  return null;
}

function groupById(id) {
  const e = findEntry(id);
  return e && e.item.type === 'group' ? e.item : null;
}

function favIndex(id) {
  return config.bar.favorites.indexOf(id);
}

const iconPending = new Map();

function iconForFast(p) {
  if (!p) return Promise.resolve(null);
  if (iconCache.has(p)) return Promise.resolve(iconCache.get(p));
  if (iconPending.has(p)) return iconPending.get(p);
  const job = iconFor(p).finally(() => iconPending.delete(p));
  iconPending.set(p, job);
  return job;
}

async function appEntry(it) {
  return {
    id: it.id,
    type: 'app',
    name: it.name,
    path: it.path,
    icon: await iconForFast(it.path),
    cell: it.cell || null
  };
}

async function buildState() {
  // 先把所有图标并发取一遍（同一个文件只取一次），再拼状态
  const paths = [];
  const collect = (list) => {
    for (const it of list) {
      if (it.type === 'group') collect(it.children || []);
      else if (it.path) paths.push(it.path);
    }
  };
  collect(config.items);
  await Promise.all(paths.map(iconForFast));

  const favorites = [];
  for (const id of config.bar.favorites) {
    const e = findEntry(id);
    if (e && e.item.type === 'app') favorites.push(await appEntry(e.item));
  }

  const items = [];
  for (const it of config.items) {
    if (it.type === 'group') {
      const cap = it.size * it.size;
      const children = [];
      for (const c of it.children.slice(0, cap)) children.push(await appEntry(c));
      items.push({
        id: it.id,
        type: 'group',
        size: it.size,
        name: it.name,
        cap,
        total: it.children.length,
        children,
        cell: it.cell || null
      });
    } else {
      items.push(await appEntry(it));
    }
  }

  return {
    favorites,
    items,
    bar: { height: config.bar.height, alwaysOnTop: !!config.bar.alwaysOnTop },
    panel: { theme: config.panel.theme },
    maxFav: MAX_FAV
  };
}

let barShown = false;
let showTimer = null;

// 等图标/状态就绪再把横框亮出来；万一状态迟迟没来，兜底 4 秒也要显示
function showBarWhenReady() {
  if (!showTimer) {
    showTimer = setTimeout(() => revealBar(), 4000);
  }
}

function revealBar() {
  if (showTimer) { clearTimeout(showTimer); showTimer = null; }
  if (barShown || !barWin || barWin.isDestroyed()) return;
  barShown = true;
  barWin.showInactive();
  fitBar();
  applyBarLayer();
  mark('reveal');
}

function pushState() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(async () => {
    const st = await buildState();
    mark('stateBuilt');
    for (const w of [barWin, panelWin]) {
      if (w && !w.isDestroyed()) w.webContents.send('state:changed', st);
    }
    revealBar();
  }, 40);
}

function afterChange() {
  saveConfig();
  pushState();
  if (barWin && !barWin.isDestroyed()) fitBar();
  if (panelWin && !panelWin.isDestroyed() && panelWin.isVisible()) {
    // 保持焦点，避免操作后浮层消失
    if (!SHOT_MODE) panelWin.focus();
  }
}

// 图标全错/显示成通用图标时，从这里重建
function rebuildIcons() {
  iconCache.clear();
  genericHashCache = null;
  linkCache = {};
  try { fs.unlinkSync(ICON_CACHE_PATH); } catch (_) {}
  saveLinkCache();
  refreshLinkCacheIfNeeded(true).finally(() => {
    afterChange();
    if (panelWin && !panelWin.isDestroyed() && panelWin.isVisible()) panelWin.webContents.reload();
  });
}

function moveEntry(id, toParentId, toIndex) {
  const src = findEntry(id);
  if (!src) return false;
  if (toParentId === id) return false;
  let destList;
  if (toParentId) {
    const g = groupById(toParentId);
    if (!g) return false;
    if (src.item.type === 'group') return false;
    if (src.item.id === g.id) return false;
    destList = g.children;
    if (destList.length >= g.size * g.size && !destList.includes(src.item)) return false;
  } else {
    destList = config.items;
  }

  src.list.splice(src.index, 1);
  let idx = Number.isInteger(toIndex) ? toIndex : destList.length;
  // 同一数组内移动时，取出元素后索引要回退
  if (src.list === destList && src.index < idx) idx -= 1;
  idx = Math.max(0, Math.min(idx, destList.length));
  destList.splice(idx, 0, src.item);
  // 进收纳框 / 回到列表都清掉显式坐标，交给自动排（不会跟别人冲突）
  delete src.item.cell;
  afterChange();
  return true;
}

/* ------------------------------------------------------------------ 启动 */

async function launchPath(p) {
  if (!p) return false;
  if (SHOT_MODE) { console.log('TEST launch ' + p); return true; }
  hidePanel();
  const err = await shell.openPath(p);
  if (err) {
    try { await shell.openExternal('file:///' + String(p).replace(/\\/g, '/')); } catch (_) {}
  }
  return true;
}

/* ------------------------------------------------------------------ 窗口 */

function barGeometry() {
  const disp = screen.getPrimaryDisplay();
  const wa = disp.workArea;
  const totalH = BAR_WIN_H;
  const y = Math.round(wa.y + wa.height - totalH - (config.bar.bottomOffset || 0));
  return { disp, wa, totalH, y };
}

// 由渲染进程量出内容宽度后，主进程负责把窗口摆正（始终底部居中）
// 水平以「整个屏幕」的中心为基准，不用 workArea：任务栏贴左/右侧时 workArea 会整体偏移
function fitBar(contentWidth) {
  if (!barWin || barWin.isDestroyed()) return;
  if (Number.isFinite(contentWidth) && contentWidth > 0) lastBarWidth = contentWidth;
  const { disp, totalH, y } = barGeometry();
  // 窗口左右留出等量的透明外边距，内容（.stage 里居中）自然落在屏幕正中
  let width = Math.max(120, Math.round(lastBarWidth) + M_SIDE * 2);
  // 宽度取偶数：屏幕中心是整数，窗口一半也是整数，内容中心才能正好压住屏幕中心
  if (width % 2) width += 1;
  const cx = disp.bounds.x + disp.bounds.width / 2;
  const x = Math.round(cx - width / 2);
  barWin.setBounds({ x, y, width, height: totalH });
  // Windows 在 125% 缩放下会把请求的宽度改掉，此时按真实宽度再居正一次
  const got = barWin.getBounds();
  if (Math.abs(got.width - width) > 1) {
    barWin.setBounds({ x: Math.round(cx - got.width / 2), y: got.y, width: got.width, height: got.height });
  }
  if (SHOT_MODE) {
    console.log('TEST fitBar w', width, 'x', x, 'center', x + width / 2, 'screenCx', cx);
  }
}

/* 层级控制：
   - 桌面层（默认）：不置顶 + 压到 z-order 最底（仍在桌面窗口之上）→ 只在桌面露出，
     任何普通窗口都在它上面，不会盖住别人
   - 置顶模式：盖在其他窗口之上（用户手动开启） */
function applyBarLayer(forceTop) {
  if (!barWin || barWin.isDestroyed()) return;
  if (flashTimer) { clearTimeout(flashTimer); flashTimer = null; }
  const top = forceTop === undefined ? !!config.bar.alwaysOnTop : !!forceTop;
  try {
    if (top) {
      barWin.setAlwaysOnTop(true, 'floating');
    } else {
      barWin.setAlwaysOnTop(false);
      sinkBar();
    }
  } catch (e) {
    if (SHOT_MODE) console.log('layer err', e.message);
  }
}

/* 原生 Z 序控制（koffi 调 user32，加载失败时退回 Electron 自带 moveBottom）：
   不能再用「压到整个 z-order 最底」（moveBottom）——Win+D / 退出全屏时资源管理器会把
   桌面窗口 Progman 临时抬到普通窗口之上，压在绝对最底的横框就被桌面盖住（窗口还「可见」，
   只是看不见）。
   做法：把 Progman 设为横框的 owner（GWLP_HWNDPARENT）。Windows 的 z-order 规则是
   「owned window 永远在 owner 之上」，所以桌面被抬起时横框会被系统一起抬上去，桌面回到底部
   时它又自动待在桌面正上方、所有普通窗口之下——纯 z 序关系，不依赖定时器兜底，没有空窗期。 */
let win32 = null;
let win32Tried = false;
function getWin32() {
  if (win32Tried) return win32;
  win32Tried = true;
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    win32 = {
      GetShellWindow: user32.func('uint64 __stdcall GetShellWindow()'),
      GetWindow: user32.func('uint64 __stdcall GetWindow(uint64 hwnd, uint32 cmd)'),
      SetWindowLongPtrW: user32.func('int64 __stdcall SetWindowLongPtrW(uint64 hwnd, int index, int64 val)'),
      SetWindowPos: user32.func('bool __stdcall SetWindowPos(uint64 hwnd, uint64 after, int x, int y, int cx, int cy, uint32 flags)')
    };
  } catch (_) { win32 = null; }
  return win32;
}

const SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010, SWP_NOOWNERZORDER = 0x0200;
const GW_OWNER = 4, GWLP_HWNDPARENT = -8;
let barPinnedShell = 0; // 已把哪个桌面窗口设为 owner（0 = 还没绑）

function barHwnd() {
  try {
    const buf = barWin.getNativeWindowHandle();
    if (!buf || !buf.length) return 0;
    return buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
  } catch (_) { return 0; }
}

// 把横框绑到桌面层（Progman 正上方）；窗口正被激活（刚点了横框 / 正在拖图标）时不要动它，免得打断点击
function sinkBar() {
  if (!barWin || barWin.isDestroyed()) return;
  if (barWin.isFocused()) return;
  try {
    const w = getWin32();
    const hwnd = w ? barHwnd() : 0;
    const shell = w ? w.GetShellWindow() : 0;
    if (hwnd && shell) {
      const owned = w.GetWindow(hwnd, GW_OWNER) === shell;
      if (!owned) {
        w.SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, shell);
        barPinnedShell = 0;
      }
      if (barPinnedShell === shell && owned) return;
      if (w.SetWindowPos(hwnd, shell, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER)) {
        barPinnedShell = shell;
        return;
      }
    }
    if (typeof barWin.moveBottom === 'function') barWin.moveBottom();
  } catch (_) {}
}

function invalidateBar() {
  try {
    if (barWin && !barWin.isDestroyed() && barWin.webContents && !barWin.webContents.isDestroyed()) {
      barWin.webContents.invalidate();
    }
  } catch (_) {}
}

// 被系统藏起来 / 最小化时把它拉回桌面
function reviveBar() {
  if (!barWin || barWin.isDestroyed() || userHidden || app.isQuitting) return;
  try {
    if (barWin.isMinimized()) barWin.restore();
    if (!barWin.isVisible()) barWin.showInactive();
    fitBar();
    applyBarLayer();
    invalidateBar();
  } catch (_) {}
}

/* 桌面层看门狗：
   全屏应用（尤其独占全屏游戏）退出、切换分辨率、Win+D、锁屏恢复之后，Windows 有时会把
   窗口隐藏 / 最小化 / 留在旧坐标 / 排到桌面窗口下面，或者 DWM 干脆不给透明窗口重绘（窗口在但
   看着是透明的）。每 1.5 秒自检一次，发现不对就拉回来，保证回到桌面时它还在。 */
let barGuardTimer = null;
let barInvalidateAt = 0;

function guardBar() {
  if (SHOT_MODE || !barWin || barWin.isDestroyed() || userHidden || app.isQuitting) return;
  try {
    if (barWin.isMinimized() || !barWin.isVisible()) { reviveBar(); return; }
    const { disp, totalH, y } = barGeometry();
    const b = barWin.getBounds();
    const expX = Math.round(disp.bounds.x + disp.bounds.width / 2 - b.width / 2);
    if (Math.abs(b.y - y) > 2 || Math.abs(b.x - expX) > 2 || Math.abs(b.height - totalH) > 1) {
      fitBar();
      applyBarLayer();
      return;
    }
    if (!config.bar.alwaysOnTop) {
      sinkBar();
      const now = Date.now();
      if (now - barInvalidateAt > 4000) {
        barInvalidateAt = now;
        invalidateBar();
      }
    }
  } catch (_) {}
}

function createBar() {
  const { disp, totalH, y } = barGeometry();
  const width = 620;

  barWin = new BrowserWindow({
    x: Math.round(disp.bounds.x + (disp.bounds.width - width) / 2),
    y,
    width,
    height: totalH,
    frame: false,
    transparent: process.env.DOCK_OPAQUE ? false : true,
    backgroundColor: process.env.DOCK_OPAQUE ? '#1b1e25' : '#00000000',
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    roundedCorners: false,
    type: 'toolbar',
    icon: path.join(__dirname, 'icon.ico'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });

  if (SHOT_MODE) {
    barWin.webContents.on('console-message', (_e, l, m) => console.log(`[bar:${l}] ${m}`));
    barWin.webContents.on('did-fail-load', (_e, c, d) => console.log('bar did-fail-load', c, d));
  }
  barWin.loadFile(path.join(__dirname, 'src', 'index.html'));
  applyBarLayer();

  barWin.once('ready-to-show', () => {
    fitBar();
    applyBarLayer();
    // 先不显示：等第一批状态（含横框图标）准备好再亮出来，避免闪一下"只有一个按钮"
    showBarWhenReady();
  });

  // 失去焦点后保留正常桌面层级；始终置顶模式则遵从用户的设置。
  barWin.on('blur', () => { if (!SHOT_MODE) applyBarLayer(); });

  // Win+D / 全部最小化后，收纳坞要留在桌面上
  const keepAlive = () => {
    if (userHidden) return;
    setTimeout(() => {
      if (!barWin || barWin.isDestroyed() || userHidden) return;
      if (!barWin.isVisible()) barWin.showInactive();
      if (barWin.isMinimized()) barWin.restore();
      applyBarLayer();
    }, 120);
  };
  barWin.on('minimize', keepAlive);
  barWin.on('hide', keepAlive);

  barWin.on('closed', () => {
    barWin = null;
    barShown = false;
    barPinnedShell = 0;
    // Explorer 重启时 Progman 会被销毁，挂在它名下的 owned window 会被系统一并销毁。
    // 不是退出程序的话，等资源管理器回来自动重建横框（数据在 %APPDATA%，不会丢）
    if (!app.isQuitting && !SHOT_MODE) {
      setTimeout(() => {
        if (app.isQuitting || barWin) return;
        createBar();
        showBarWhenReady();
        pushState();
      }, 1000);
    }
  });
}

function createPanel() {
  if (panelWin && !panelWin.isDestroyed()) return panelWin;
  const wa = screen.getPrimaryDisplay().workArea;
  const w = config.panel.width || PANEL_W;
  const h = config.panel.height || PANEL_H;
  const x = Math.round(wa.x + (wa.width - w) / 2);
  const y = Math.round(wa.y + Math.max(8, (wa.height - h) / 2 - 40));

  panelWin = new BrowserWindow({
    x,
    y,
    width: w,
    height: h,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    roundedCorners: false,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });

  if (SHOT_MODE) {
    panelWin.webContents.on('console-message', (_e, l, m) => console.log(`[panel:${l}] ${m}`));
    panelWin.webContents.on('did-fail-load', (_e, c, d) => console.log('panel did-fail-load', c, d));
  }
  panelWin.loadFile(path.join(__dirname, 'src', 'all.html'));
  panelWin.setAlwaysOnTop(true, 'screen-saver');

  panelWin.on('blur', () => {
    if (SHOT_MODE) return;
    if (menuGuard > 0) return;
    hidePanel();
  });
  panelWin.on('closed', () => { panelWin = null; });
  return panelWin;
}

function showPanel() {
  const w = createPanel();
  const wa = screen.getPrimaryDisplay().workArea;
  const b = w.getBounds();
  if (b.x < wa.x || b.y < wa.y) {
    w.setPosition(Math.round(wa.x + (wa.width - b.width) / 2), Math.round(wa.y + 40));
  }
  w.show();
  w.focus();
  w.webContents.send('panel:opened');
  pushState();
}

function hidePanel() {
  if (panelWin && !panelWin.isDestroyed() && panelWin.isVisible()) panelWin.hide();
}

function setPanelTheme(theme) {
  config.panel.theme = theme === 'jelly' ? 'jelly' : 'glass';
  saveConfig();
  if (panelWin && !panelWin.isDestroyed()) {
    panelWin.webContents.send('panel:theme', config.panel.theme);
  }
}

/* ------------------------------------------------------------------ IPC */

ipcMain.handle('state:get', () => buildState());

ipcMain.handle('app:launch', (_e, p) => launchPath(p));

ipcMain.handle('bar:width', (_e, w) => { fitBar(w); return true; });

ipcMain.on('panel:open', () => showPanel());
ipcMain.on('panel:close', () => hidePanel());
ipcMain.on('panel:toggle', () => {
  if (panelWin && !panelWin.isDestroyed() && panelWin.isVisible()) hidePanel();
  else showPanel();
});

ipcMain.handle('fav:pin', (_e, { id, on }) => {
  const i = favIndex(id);
  if (on) {
    if (i >= 0) return true;
    const e = findEntry(id);
    if (!e || e.item.type !== 'app') return false;
    if (config.bar.favorites.length >= MAX_FAV) {
      dialog.showMessageBox({ message: `横框最多固定 ${MAX_FAV} 个图标，请先取消一个。`, buttons: ['好'] });
      return false;
    }
    config.bar.favorites.push(id);
  } else if (i >= 0) {
    config.bar.favorites.splice(i, 1);
  }
  afterChange();
  return true;
});

ipcMain.handle('fav:order', (_e, ids) => {
  if (!Array.isArray(ids)) return false;
  const ok = ids.filter((id) => favIndex(id) >= 0);
  if (ok.length !== config.bar.favorites.length) return false;
  config.bar.favorites = ok.slice(0, MAX_FAV);
  afterChange();
  return true;
});

ipcMain.handle('items:move', (_e, { id, toParentId, toIndex }) => moveEntry(id, toParentId || null, toIndex));

/* 精确落位：把某个条目钉到指定格子。
   layout 是拖动前整页布局的快照，先全量落盘，之后任何条目的位置都不会再被重排。 */
ipcMain.handle('items:place', (_e, payload) => {
  const p = payload || {};
  const cell = p.cell;
  if (!cell || !Number.isInteger(cell.c) || !Number.isInteger(cell.r)) return false;

  if (Array.isArray(p.layout)) {
    for (const l of p.layout) {
      if (!l || !l.id) continue;
      const e = findEntry(l.id);
      if (e && !e.parentId) e.item.cell = { p: Math.max(0, l.p | 0), c: l.c | 0, r: l.r | 0 };
    }
  }

  const src = findEntry(p.id);
  if (!src) return false;
  const span = src.item.type === 'group' ? (src.item.size === 3 ? 3 : 2) : 1;
  if (cell.c < 0 || cell.r < 0 || cell.c + span > 7 || cell.r + span > 5) return false;

  // 从收纳框里拖出来 → 先摘出来放回根列表
  if (src.parentId) {
    const g = groupById(src.parentId);
    if (g) {
      const i = g.children.indexOf(src.item);
      if (i >= 0) g.children.splice(i, 1);
    }
    config.items.push(src.item);
  }

  const swap = p.swap;
  if (swap && swap.id && swap.id !== p.id) {
    const dst = findEntry(swap.id);
    if (dst) {
      // 被顶掉的那个回到拖动项原来的格子（没有就交给自动排）
      if (!dst.parentId) {
        dst.item.cell = swap.cell
          ? { p: Math.max(0, swap.cell.p | 0), c: swap.cell.c | 0, r: swap.cell.r | 0 }
          : null;
      }
      // 从收纳框里拖出来的小图标：被顶掉的那个补进收纳框原来的小格
      const into = p.into;
      if (into && into.parentId) {
        const g = groupById(into.parentId);
        if (g && g.children.length < g.size * g.size) {
          const di = config.items.indexOf(dst.item);
          if (di >= 0) config.items.splice(di, 1);
          delete dst.item.cell;
          const idx = Number.isInteger(into.index) && into.index >= 0
            ? Math.min(into.index, g.children.length)
            : g.children.length;
          g.children.splice(idx, 0, dst.item);
        }
      }
    }
  }

  if (src.parentId && !config.items.includes(src.item)) config.items.push(src.item);
  src.item.cell = { p: Math.max(0, cell.p | 0), c: cell.c | 0, r: cell.r | 0 };
  afterChange();
  return true;
});

ipcMain.handle('group:create', (_e, { size, at }) => {
  const g = {
    id: newId(),
    type: 'group',
    size: size === 3 ? 3 : 2,
    name: size === 3 ? '九宫格收纳框' : '收纳框',
    children: []
  };
  config.items.push(g);
  if (Number.isInteger(at)) {
    config.items.splice(config.items.length - 1, 1);
    config.items.splice(Math.max(0, Math.min(at, config.items.length)), 0, g);
  }
  afterChange();
  return g.id;
});

ipcMain.handle('group:rename', (_e, { id, name }) => {
  const g = groupById(id);
  if (!g) return false;
  if (name && name.trim()) g.name = name.trim();
  afterChange();
  return true;
});

ipcMain.handle('group:size', (_e, { id, size }) => {
  const g = groupById(id);
  if (!g) return false;
  const s = size === 3 ? 3 : 2;
  if (g.children.length > s * s) return false;
  g.size = s;
  afterChange();
  return true;
});

ipcMain.handle('group:dissolve', (_e, { id }) => {
  const e = findEntry(id);
  if (!e || e.item.type !== 'group') return false;
  const kids = e.item.children.splice(0);
  e.list.splice(e.index, 1);
  const fav = favIndex(id);
  if (fav >= 0) config.bar.favorites.splice(fav, 1);
  config.items.push(...kids);
  afterChange();
  return true;
});

ipcMain.handle('items:remove', (_e, { id }) => {
  const e = findEntry(id);
  if (!e) return false;
  e.list.splice(e.index, 1);
  const fav = favIndex(id);
  if (fav >= 0) config.bar.favorites.splice(fav, 1);
  if (e.item.type === 'group') {
    for (const c of e.item.children) {
      const fi = favIndex(c.id);
      if (fi >= 0) config.bar.favorites.splice(fi, 1);
    }
  }
  afterChange();
  return true;
});

ipcMain.handle('items:addPaths', (_e, { paths, parentId }) => {
  let added = 0;
  const dest = parentId ? (groupById(parentId) || {}).children : config.items;
  if (!dest) return 0;
  for (const p of paths || []) {
    if (!p || !fs.existsSync(p)) continue;
    const isDir = fs.statSync(p).isDirectory();
    if (isDir) continue;
    const name = path.basename(p, path.extname(p));
    if (dest.some((x) => (x.path || '').toLowerCase() === p.toLowerCase())) continue;
    dest.push({ id: newId(), type: 'app', name, path: p });
    added++;
  }
  if (added) afterChange();
  return added;
});

ipcMain.handle('items:addDialog', async () => {
  const r = await dialog.showOpenDialog(panelWin || barWin, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '快捷方式 / 程序', extensions: ['lnk', 'url', 'exe', 'bat', 'cmd', 'appref-ms'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  });
  if (r.canceled || !r.filePaths.length) return 0;
  let added = 0;
  for (const p of r.filePaths) {
    if (config.items.some((x) => (x.path || '').toLowerCase() === p.toLowerCase())) continue;
    config.items.push({ id: newId(), type: 'app', name: path.basename(p, path.extname(p)), path: p });
    added++;
  }
  if (added) afterChange();
  return added;
});

ipcMain.handle('desktop:import', () => syncDesktopShortcuts());

function popMenu(template, win) {
  menuGuard++;
  const menu = Menu.buildFromTemplate(template);
  menu.popup({
    window: win || barWin || undefined,
    callback: () => {
      setTimeout(() => { menuGuard = Math.max(0, menuGuard - 1); }, 120);
    }
  });
  return true;
}

ipcMain.handle('menu:item', (_e, { id, from }) => {
  const e = findEntry(id);
  if (!e) return false;
  const it = e.item;
  const isGroup = it.type === 'group';
  const pinned = favIndex(id) >= 0;
  const groups = config.items.filter((x) => x.type === 'group' && x.id !== id);
  const template = [];

  if (!isGroup) {
    template.push({ label: '打开', click: () => launchPath(it.path) });
    if (it.path) template.push({ label: '打开文件所在位置', click: () => shell.showItemInFolder(it.path) });
    template.push({ type: 'separator' });
    template.push({
      label: pinned ? '从横框取消固定' : '固定到横框',
      click: () => {
        if (pinned) {
          config.bar.favorites.splice(favIndex(id), 1);
          afterChange();
        } else {
          if (config.bar.favorites.length >= MAX_FAV) return;
          config.bar.favorites.push(id);
          afterChange();
        }
      }
    });
    const sub = groups.map((g) => ({
      label: `${g.name}（${g.children.length}/${g.size * g.size}）`,
      enabled: g.children.length < g.size * g.size,
      click: () => moveEntry(id, g.id, g.children.length)
    }));
    if (sub.length) sub.push({ type: 'separator' });
    sub.push({
      label: '新建 2×2 收纳框',
      click: () => {
        const gid = ipcCreateGroup(2);
        moveEntry(id, gid, 0);
      }
    });
    sub.push({
      label: '新建 3×3 收纳框',
      click: () => {
        const gid = ipcCreateGroup(3);
        moveEntry(id, gid, 0);
      }
    });
    template.push({ label: '移入收纳框', submenu: sub });
  } else {
    template.push({ label: '重命名…', click: () => sendRename(id) });
    template.push({
      label: '调整尺寸',
      submenu: [
        { label: '2×2', type: 'radio', checked: it.size === 2, click: () => ipcResizeGroup(id, 2) },
        { label: '3×3', type: 'radio', checked: it.size === 3, click: () => ipcResizeGroup(id, 3) }
      ]
    });
    template.push({
      label: '解散收纳框（成员放回列表）',
      click: () => {
        const kids = it.children.splice(0);
        e.list.splice(e.index, 1);
        config.items.push(...kids);
        afterChange();
      }
    });
  }

  if (e.list !== config.items) {
    template.push({ type: 'separator' });
    template.push({ label: '移出收纳框', click: () => moveEntry(id, null, config.items.length) });
  }

  template.push({ type: 'separator' });
  template.push({ label: '上移', enabled: e.index > 0, click: () => moveEntry(id, e.parentId, e.index - 1) });
  template.push({ label: '下移', enabled: e.index < e.list.length - 1, click: () => moveEntry(id, e.parentId, e.index + 2) });
  template.push({ type: 'separator' });
  template.push({
    label: '从列表移除',
    click: () => {
      if (isGroup) {
        const kids = it.children.splice(0);
        e.list.splice(e.index, 1);
        config.items.push(...kids);
        for (const c of kids) {
          const fi = favIndex(c.id);
          if (fi >= 0) config.bar.favorites.splice(fi, 1);
        }
      } else {
        e.list.splice(e.index, 1);
        const fi = favIndex(id);
        if (fi >= 0) config.bar.favorites.splice(fi, 1);
      }
      afterChange();
    }
  });

  return popMenu(template, from === 'panel' ? panelWin : barWin);
});

function ipcCreateGroup(size, at) {
  const g = {
    id: newId(),
    type: 'group',
    size: size === 3 ? 3 : 2,
    name: size === 3 ? '九宫格收纳框' : '收纳框',
    children: []
  };
  config.items.push(g);
  if (Number.isInteger(at)) {
    config.items.splice(config.items.length - 1, 1);
    config.items.splice(Math.max(0, Math.min(at, config.items.length)), 0, g);
  }
  afterChange();
  return g.id;
}

function ipcResizeGroup(id, size) {
  const g = groupById(id);
  if (!g || g.children.length > size * size) return false;
  g.size = size;
  afterChange();
  return true;
}

function sendRename(id) {
  const win = (panelWin && panelWin.isVisible()) ? panelWin : barWin;
  if (win && !win.isDestroyed()) win.webContents.send('rename:start', { id });
}

let pendingInsertAt = null;

ipcMain.handle('menu:add', (_e, at) => {
  pendingInsertAt = Number.isInteger(at) ? at : null;
  return popMenu([
    {
      label: '添加文件 / 快捷方式…',
      click: async () => {
        const r = await dialog.showOpenDialog(panelWin || barWin, {
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: '快捷方式 / 程序', extensions: ['lnk', 'url', 'exe', 'bat', 'cmd', 'appref-ms'] }]
        });
        if (r.canceled || !r.filePaths.length) return;
        let added = 0;
        for (const p of r.filePaths) {
          if (config.items.some((x) => (x.path || '').toLowerCase() === p.toLowerCase())) continue;
          config.items.push({ id: newId(), type: 'app', name: path.basename(p, path.extname(p)), path: p });
          added++;
        }
        if (added) afterChange();
      }
    },
    { type: 'separator' },
    { label: '新建 2×2 收纳框', click: () => ipcCreateGroup(2, pendingInsertAt) },
    { label: '新建 3×3 收纳框', click: () => ipcCreateGroup(3, pendingInsertAt) },
    { type: 'separator' },
    {
      label: '从桌面重新导入',
      click: () => {
        if (!syncDesktopShortcuts()) dialog.showMessageBox({ message: '没有发现新的桌面快捷方式', buttons: ['好'] });
      }
    }
  ], panelWin);
});

ipcMain.handle('menu:bar', () => {
  return popMenu([
    { label: '全部快捷方式', click: () => showPanel() },
    { type: 'separator' },
    {
      label: '添加文件 / 快捷方式…',
      click: () => {
        showPanel();
        setTimeout(() => panelWin.webContents.send('add:click'), 60);
      }
    },
    { label: '新建 2×2 收纳框', click: () => { ipcCreateGroup(2); showPanel(); } },
    { label: '新建 3×3 收纳框', click: () => { ipcCreateGroup(3); showPanel(); } },
    { type: 'separator' },
    {
      label: '面板样式',
      submenu: [
        { label: '高级玻璃', type: 'radio', checked: config.panel.theme === 'glass', click: () => setPanelTheme('glass') },
        { label: '果冻玻璃', type: 'radio', checked: config.panel.theme === 'jelly', click: () => setPanelTheme('jelly') }
      ]
    },
    {
      label: '始终盖在其他窗口之上',
      type: 'checkbox',
      checked: !!config.bar.alwaysOnTop,
      click: (mi) => {
        config.bar.alwaysOnTop = mi.checked;
        saveConfig();
        applyBarLayer(mi.checked);
      }
    },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: autostartGet(),
      click: (mi) => {
        if (!autostartSet(mi.checked)) dialog.showMessageBox({ message: '设置开机自启失败，请检查系统权限。', buttons: ['好'] });
      }
    },
    { label: '打开数据文件夹（config 与备份）', click: () => shell.openPath(DATA_DIR) },
    { label: '重建图标缓存', click: () => rebuildIcons() },
    {
      label: '隐藏收纳坞（托盘可恢复）',
      click: () => {
        userHidden = true;
        hidePanel();
        if (barWin && !barWin.isDestroyed()) barWin.hide();
      }
    },
    { label: '退出', click: () => { app.isQuitting = true; app.quit(); } }
  ], barWin);
});

/* ------------------------------------------------------------------ 托盘 */

function makeTrayIcon() {
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
    if (!img.isEmpty()) return img.resize({ width: 20, height: 20 });
  } catch (_) {}
  return nativeImage.createEmpty();
}

function createTray() {
  if (tray) return;
  tray = new Tray(makeTrayIcon());
  tray.setToolTip('桌面收纳坞');
  const rebuild = () => {
    tray.setContextMenu(Menu.buildFromTemplate([
      {
        label: '显示收纳坞',
        click: () => {
          userHidden = false;
          if (barWin && !barWin.isDestroyed()) { barWin.showInactive(); fitBar(); applyBarLayer(); }
        }
      },
      { label: '全部快捷方式', click: () => { userHidden = false; if (barWin) barWin.showInactive(); showPanel(); } },
      { type: 'separator' },
      {
        label: '添加文件 / 快捷方式…',
        click: () => { showPanel(); setTimeout(() => panelWin.webContents.send('add:click'), 60); }
      },
      {
        label: '从桌面重新导入',
        click: () => syncDesktopShortcuts()
      },
      { type: 'separator' },
      {
        label: '面板样式',
        submenu: [
          { label: '高级玻璃', type: 'radio', checked: config.panel.theme === 'glass', click: () => { setPanelTheme('glass'); rebuild(); } },
          { label: '果冻玻璃', type: 'radio', checked: config.panel.theme === 'jelly', click: () => { setPanelTheme('jelly'); rebuild(); } }
        ]
      },
      {
        label: '始终盖在其他窗口之上',
        type: 'checkbox',
        checked: !!config.bar.alwaysOnTop,
        click: (mi) => {
          config.bar.alwaysOnTop = mi.checked;
          saveConfig();
          applyBarLayer(mi.checked);
          rebuild();
        }
      },
      {
        label: '开机自启',
        type: 'checkbox',
        checked: autostartGet(),
        click: (mi) => {
          if (!autostartSet(mi.checked)) dialog.showMessageBox({ message: '设置开机自启失败，请检查系统权限。', buttons: ['好'] });
          rebuild();
        }
      },
      { label: '退出', click: () => { app.isQuitting = true; app.quit(); } }
    ]));
  };
  rebuild();
  tray.on('click', () => {
    userHidden = false;
    if (barWin && !barWin.isDestroyed()) {
      if (barWin.isVisible()) { hidePanel(); barWin.hide(); userHidden = true; }
      else { barWin.showInactive(); fitBar(); applyBarLayer(); }
    }
  });
}

/* ------------------------------------------------------------------ 生命周期 */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    userHidden = false;
    if (!barWin || barWin.isDestroyed()) return;
    if (barWin.isMinimized()) barWin.restore();
    barWin.showInactive();
    fitBar();
    if (config.bar.alwaysOnTop) { applyBarLayer(); return; }
    // 桌面层模式下它是沉在其他窗口底下的，重复启动时临时浮起来一会儿
    // 让用户确认“它其实在跑”，之后自动沉回去
    try { barWin.setAlwaysOnTop(true, 'floating'); } catch (_) {}
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashTimer = null;
      if (barWin && !barWin.isDestroyed()) {
        barWin.setAlwaysOnTop(false);
        sinkBar();
      }
    }, 2200);
  });

  app.whenReady().then(async () => {
    mark('ready');
    app.setAppUserModelId('com.zheng.desktopdock');
    ensureDataDir();
    loadConfig();
    mark('config');
    if (importMissingDesktopShortcuts()) saveConfig();
    if (SHOT_MODE) console.log('TEST favoritesAfterLoad', config.bar.favorites.length, JSON.stringify(config.bar.favorites));
    loadLinkCache();
    loadIconCache();
    mark('linkCache');
    // 自检要等图标齐了再截图；正常启动先出窗口，快捷方式解析放后台，别让开机时磁盘慢拖住显示
    if (SHOT_MODE) {
      try { await refreshLinkCacheIfNeeded(); } catch (_) {}
      mark('refreshLink');
    }
    createBar();
    mark('createBar');
    if (!SHOT_MODE) {
      createTray();
      mark('tray');
      watchDesktopShortcuts();
      // 桌面层自愈：全屏应用退出 / 分辨率切换 / Win+D / 锁屏恢复后，
      // 保证横框还在桌面最底层，不会被系统藏掉或留在旧坐标
      barGuardTimer = setInterval(guardBar, 800);
      powerMonitor.on('resume', () => { setTimeout(reviveBar, 300); setTimeout(reviveBar, 1500); });
      powerMonitor.on('unlock-screen', () => { setTimeout(reviveBar, 300); setTimeout(reviveBar, 1500); });
      // 先设置任务栏，等 Explorer 处理完外观变更再隐藏桌面图标。
      desktopAppearanceUpdate = applyTaskbarTransparencyAsync().then(() => {
        desktopAppearanceUpdate = null;
        mark('taskbar');
        ensureDesktopIconsHidden();
      });
    }
    // 分辨率 / 缩放 / 任务栏高度变化后重新摆正，保证始终是屏幕正中。
    // 显示模式切换会连续来几个事件，补两次延迟重排（退出全屏时 workArea 往往晚一点才恢复）
    const relayoutBar = () => {
      if (!barWin || barWin.isDestroyed()) return;
      fitBar();
      applyBarLayer();
      invalidateBar();
    };
    const onDisplayChanged = () => {
      relayoutBar();
      setTimeout(relayoutBar, 800);
      setTimeout(relayoutBar, 2000);
    };
    screen.on('display-metrics-changed', onDisplayChanged);
    screen.on('display-added', onDisplayChanged);
    screen.on('display-removed', onDisplayChanged);
    pushState();
    mark('pushState');
    if (!SHOT_MODE) {
      // 后台补解析新增 / 过期的快捷方式，好了再推一次状态刷新图标
      refreshLinkCacheIfNeeded()
        .then((changed) => { if (changed) pushState(); })
        .catch(() => {});
    }
    if (SHOT_MODE) runShot();
  });
}

app.on('window-all-closed', () => { /* 常驻托盘，不退出 */ });
app.on('before-quit', (event) => {
  app.isQuitting = true;
  clearTimeout(desktopVisibilityRetryTimer);
  if (desktopAppearanceUpdate) {
    event.preventDefault();
    desktopAppearanceUpdate.then(() => app.quit());
    return;
  }
  clearTimeout(desktopSyncTimer);
  if (barGuardTimer) { clearInterval(barGuardTimer); barGuardTimer = null; }
  for (const watcher of desktopWatchers) watcher.close();
  if (gotLock && config) restoreTaskbarAppearance();
  if (gotLock && config) restoreDesktopIcons();
});

/* ------------------------------------------------------------------ 自检 */

async function runShot() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const shot = async (win, file) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(__dirname, file), img.toPNG());
    return img.getSize();
  };

  await wait(2600);

  try {
    console.log('TEST barAlwaysOnTop', barWin.isAlwaysOnTop(), 'cfg', !!config.bar.alwaysOnTop);
    if (barWin) barWin.setAlwaysOnTop(true, 'screen-saver');
    const barSize = await shot(barWin, 'shot-bar.png');
    const barBounds = barWin.getBounds();
    console.log('TEST barBounds', JSON.stringify(barBounds), 'shot', JSON.stringify(barSize));
    // 居中自检：横框中心 vs 窗口中心；首/末元素的左右留白是否相等
    const cen = await barWin.webContents.executeJavaScript(`(() => {
      const d = document.getElementById('dock');
      const kids = Array.from(d.children).filter((el) => getComputedStyle(el).display !== 'none');
      const r = d.getBoundingClientRect();
      const first = kids[0].getBoundingClientRect();
      const last = kids[kids.length - 1].getBoundingClientRect();
      return JSON.stringify({
        dockW: +r.width.toFixed(2),
        dockCx: +(r.left + r.width / 2).toFixed(2),
        winCx: +(innerWidth / 2).toFixed(2),
        leftPad: +(first.left - r.left).toFixed(2),
        rightPad: +(r.right - last.right).toFixed(2),
        kids: kids.length
      });
    })()`);
    console.log('TEST center', cen);
  } catch (e) { console.log('TEST bar err', e.message); }

  // 单击 = 按下 + 抬起：按下时不应启动，抬起后才启动
  try {
    await barWin.webContents.executeJavaScript(`(() => {
      const cell = document.querySelector('.cell');
      const r = cell.getBoundingClientRect();
      window.__clickCell = cell;
      cell.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 7, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      return 'down';
    })()`);
    await wait(250);
    console.log('TEST afterDown (不应有 launch)');
    await barWin.webContents.executeJavaScript(`(() => {
      const cell = window.__clickCell;
      const r = cell.getBoundingClientRect();
      cell.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 7, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      return 'up';
    })()`);
    await wait(350);
    console.log('TEST afterUp (应有 launch)');
  } catch (e) { console.log('TEST click err', e.message); }

  // 面板：打开 + 多页 + 收纳框
  try {
    await barWin.webContents.executeJavaScript('document.getElementById("allBtn").click(); "ok"');
    await wait(1400);
    const panelSize = await shot(panelWin, 'shot-panel.png');
    console.log('TEST panelBounds', JSON.stringify(panelWin.getBounds()), 'visible', panelWin.isVisible(), 'shot', JSON.stringify(panelSize), 'cfgPanel', JSON.stringify(config.panel));

    const st = await panelWin.webContents.executeJavaScript('JSON.stringify(window.__panelState ? window.__panelState() : {})');
    console.log('TEST panelState', st);

    // 翻页
    const p0 = await panelWin.webContents.executeJavaScript('window.__page ? window.__page() : -1');
    panelWin.webContents.sendInputEvent({ type: 'mouseWheel', x: 400, y: 330, deltaX: 0, deltaY: -120, canScroll: true });
    await wait(600);
    const p1 = await panelWin.webContents.executeJavaScript('window.__page ? window.__page() : -1');
    console.log('TEST wheel', 'before', p0, 'after', p1);
    if (p1 !== p0) await shot(panelWin, 'shot-panel-page2.png');

    // 搜索
    await panelWin.webContents.executeJavaScript('window.__search && window.__search("微信"); "ok"');
    await wait(500);
    await shot(panelWin, 'shot-panel-search.png');
    const sr = await panelWin.webContents.executeJavaScript('window.__search && window.__search(""); "ok"');

    // 建一个 3×3 收纳框并塞 5 个应用，插到第一页开头检查内嵌显示与排版
    await panelWin.webContents.executeJavaScript('window.__demoGroup && window.__demoGroup(3, 5); "ok"');
    await wait(1200);
    await shot(panelWin, 'shot-panel-group.png');
    // 精确落位 + 交换 + 追加
    try {
      const before = JSON.parse(await panelWin.webContents.executeJavaScript('JSON.stringify(window.__layout())'));
      const free = await panelWin.webContents.executeJavaScript('window.__firstFree()');
      console.log('TEST gapFreeCell', JSON.stringify(free), 'tiles', before.length);

      // 1) 把最后一个图标拖到第一个空格：应正好落在那一格，其它格子不动（不自动补位）
      const lastIdx = before.length - 1;
      await panelWin.webContents.executeJavaScript(`window.__dragCell(${lastIdx}, ${free.c}, ${free.r}); "ok"`);
      await wait(700);
      const after1 = JSON.parse(await panelWin.webContents.executeJavaScript('JSON.stringify(window.__layout())'));
      const movedId = before[lastIdx].id;
      const moved = after1.find((x) => x.id === movedId);
      const stayed = before.filter((x) => x.id !== movedId).every((b) => {
        const a = after1.find((x) => x.id === b.id);
        return a && a.c === b.c && a.r === b.r;
      });
      console.log('TEST gap landed', moved ? `${moved.c},${moved.r}` : 'LOST', 'target', `${free.c},${free.r}`, 'othersUnchanged', stayed);

      // 2) 交换：(4,0) 拖到 (5,0)，两边都已占用
      const a0 = after1.find((x) => x.c === 4 && x.r === 0);
      const a1 = after1.find((x) => x.c === 5 && x.r === 0);
      let after2 = after1;
      if (a0 && a1) {
        await panelWin.webContents.executeJavaScript(`window.__dragCell(${after1.indexOf(a0)}, 5, 0); "ok"`);
        await wait(700);
        after2 = JSON.parse(await panelWin.webContents.executeJavaScript('JSON.stringify(window.__layout())'));
        const x0 = after2.find((x) => x.id === a0.id);
        const x1 = after2.find((x) => x.id === a1.id);
        console.log('TEST swap', x0 ? `${x0.c},${x0.r}` : 'LOST', x1 ? `${x1.c},${x1.r}` : 'LOST');
      }

      // 3) 新增应用应追加到末尾，不钻回上面的空洞
      const allBefore = JSON.parse(await panelWin.webContents.executeJavaScript('JSON.stringify(window.__posAll())'));
      await panelWin.webContents.executeJavaScript('window.dock.addPaths(["C:////////Windows////////System32////////notepad.exe"], null)');
      await wait(900);
      const all3 = JSON.parse(await panelWin.webContents.executeJavaScript('JSON.stringify(window.__posAll())'));
      const np = all3.find((x) => x.name === 'notepad');
      const holeKept = all3.filter((x) => x.name !== 'notepad').every((a) => {
        const b = allBefore.find((y) => y.id === a.id);
        return b && b.c === a.c && b.r === a.r && b.p === a.p;
      });
      const maxSlot = Math.max(...after2.map((t) => t.r * 7 + t.c));
      console.log('TEST append newAt', np ? `${np.p}:${np.c},${np.r}` : 'LOST', 'lastSlotBefore', maxSlot, 'othersUnchanged', holeKept);
      await panelWin.webContents.executeJavaScript('window.__removeByName("notepad"); "ok"');
      await wait(500);

      await shot(panelWin, 'shot-panel-drag.png');
      const crossed = await panelWin.webContents.executeJavaScript('window.__dragToNextPage(0)');
      console.log('TEST dragCrossPage page=', crossed, 'now=', await panelWin.webContents.executeJavaScript('window.__page()'));
    } catch (e) { console.log('TEST drag err', e.message); }

    console.log('TEST pageCount', await panelWin.webContents.executeJavaScript('window.__pages ? window.__pages() : -1'));
  } catch (e) { console.log('TEST panel err', e.message); }

  await wait(300);
  app.isQuitting = true;
  app.quit();
}
