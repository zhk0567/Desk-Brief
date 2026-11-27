'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { app, shell } = require('electron');

/**
 * 快速启动：桌面快捷方式 + 开机自启（Startup 文件夹 .lnk）+ 新开时接管旧进程。
 *
 * 不直接挂相对路径 `.` 给 WScript.Shell.Run：本机实测会静默失败。
 * VBS 一律传项目绝对路径；并 Remove ELECTRON_RUN_AS_NODE（不要赋空串）。
 */

const SHORTCUT_NAME = '桌面简报.lnk';
const VBS_NAME = '启动桌面简报.vbs';
const PID_NAME = 'app.pid';

const VBS_SOURCE = [
  'Option Explicit',
  'Dim sh, fso, wmi, procs, p, cmd, base, exe, marker',
  'Set sh = CreateObject("WScript.Shell")',
  'Set fso = CreateObject("Scripting.FileSystemObject")',
  'base = fso.GetParentFolderName(WScript.ScriptFullName)',
  'exe = base & "\\node_modules\\electron\\dist\\electron.exe"',
  'If Not fso.FileExists(exe) Then',
  '  MsgBox "Electron runtime missing. Run npm install in: " & base, 48, "Desk Brief"',
  '  WScript.Quit 1',
  'End If',
  'On Error Resume Next',
  'sh.Environment("PROCESS").Remove("ELECTRON_RUN_AS_NODE")',
  'On Error GoTo 0',
  'marker = LCase(base)',
  'Set wmi = GetObject("winmgmts:\\\\.\\root\\cimv2")',
  'Set procs = wmi.ExecQuery("SELECT ProcessId,CommandLine FROM Win32_Process WHERE Name=\'electron.exe\'")',
  'For Each p In procs',
  '  cmd = LCase("" & p.CommandLine)',
  '  If InStr(cmd, marker) > 0 And InStr(cmd, "--type=") = 0 Then',
  '    sh.Run "taskkill /PID " & p.ProcessId & " /T /F", 0, True',
  '  End If',
  'Next',
  'WScript.Sleep 350',
  'sh.CurrentDirectory = base',
  'sh.Run """" & exe & """ """ & base & """", 1, False',
  '',
].join('\r\n');

function vbsPath(root) {
  return path.join(root, VBS_NAME);
}

function pidPath(root) {
  return path.join(root, 'data', PID_NAME);
}

function iconPath(root) {
  const ico = path.join(root, 'assets', 'icon.ico');
  if (fs.existsSync(ico)) return ico;
  const png = path.join(root, 'assets', 'icon.png');
  return fs.existsSync(png) ? png : undefined;
}

function wscriptPath() {
  const root = process.env.SystemRoot || 'C:\\Windows';
  return path.join(root, 'System32', 'wscript.exe');
}

/** 开机启动目录。Electron 个别版本 getPath('startup') 会抛错，这里兜底拼路径。 */
function startupDir() {
  try {
    return app.getPath('startup');
  } catch {
    return path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  }
}

/** 确保项目根目录有可用的 VBS 启动器（ASCII，任意代码页都能跑）。 */
function ensureVbs(root) {
  const file = vbsPath(root);
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== VBS_SOURCE) {
    fs.writeFileSync(file, VBS_SOURCE, 'ascii');
  }
  return file;
}

function shortcutOptions(root) {
  const vbs = ensureVbs(root);
  const opts = {
    target: wscriptPath(),
    args: `"${vbs}"`,
    cwd: root,
    description: '桌面简报 · 一键启动',
    appUserModelId: 'com.deskbrief.app',
  };
  const icon = iconPath(root);
  if (icon) {
    opts.icon = icon;
    opts.iconIndex = 0;
  }
  return opts;
}

function writeLink(linkPath, root) {
  const opts = shortcutOptions(root);
  const existed = fs.existsSync(linkPath);
  const ok = shell.writeShortcutLink(linkPath, existed ? 'replace' : 'create', opts);
  if (!ok) throw new Error(`writeShortcutLink failed: ${linkPath}`);
  return linkPath;
}

/** 在用户桌面创建 / 刷新「桌面简报」快捷方式。 */
function createDesktopShortcut(root) {
  if (process.platform !== 'win32') {
    return { ok: false, error: '仅支持 Windows' };
  }
  try {
    const link = path.join(app.getPath('desktop'), SHORTCUT_NAME);
    writeLink(link, root);
    return { ok: true, path: link };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

/** 开机自启：往 Startup 文件夹写 / 删 .lnk（比 setLoginItemSettings 更稳，且走 VBS）。 */
function applyAutostart(root, enabled) {
  if (process.platform !== 'win32') return { ok: true };
  const link = path.join(startupDir(), SHORTCUT_NAME);
  try {
    if (enabled) {
      fs.mkdirSync(path.dirname(link), { recursive: true });
      writeLink(link, root);
      try {
        app.setLoginItemSettings({ openAtLogin: false, path: process.execPath });
      } catch {
        /* ignore */
      }
    } else if (fs.existsSync(link)) {
      fs.unlinkSync(link);
    }
    return { ok: true, path: link, enabled: Boolean(enabled) };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

function isAutostartEnabled() {
  if (process.platform !== 'win32') return false;
  try {
    return fs.existsSync(path.join(startupDir(), SHORTCUT_NAME));
  } catch {
    return false;
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* spin */
    }
  }
}

/** 列出本项目其它主进程 PID（不含当前进程、不含 GPU/renderer 子进程）。 */
function listForeignMainPids(root) {
  if (process.platform !== 'win32') return [];
  const rootLower = path.resolve(root).toLowerCase();
  const myPid = process.pid;
  const script = [
    `$root = ${JSON.stringify(rootLower)}`,
    'Get-CimInstance Win32_Process -Filter "Name=\'electron.exe\'" | ForEach-Object {',
    '  $cmd = [string]$_.CommandLine',
    '  if (-not $cmd) { return }',
    '  if ($cmd.ToLower().IndexOf($root) -lt 0) { return }',
    '  if ($cmd -match "--type=") { return }',
    '  $_.ProcessId',
    '}',
  ].join('; ');
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 }
    );
    return out
      .split(/\r?\n/)
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0 && n !== myPid);
  } catch {
    return [];
  }
}

/**
 * 新开实例接管：杀掉本项目其它 electron 主进程树，再由调用方去抢单实例锁。
 * 同时清掉陈旧 pid 文件里记录的进程。
 */
function takeover(root) {
  if (process.platform !== 'win32' || process.env.BRIEF_DEMO === '1') {
    return { killed: [] };
  }
  const killed = new Set();
  const file = pidPath(root);
  try {
    if (fs.existsSync(file)) {
      const old = Number.parseInt(fs.readFileSync(file, 'utf8'), 10);
      if (Number.isFinite(old) && old > 0 && old !== process.pid) {
        try {
          execFileSync('taskkill.exe', ['/PID', String(old), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 5000,
          });
          killed.add(old);
        } catch {
          /* already gone */
        }
      }
    }
  } catch {
    /* ignore */
  }

  for (const pid of listForeignMainPids(root)) {
    try {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
      killed.add(pid);
    } catch {
      /* ignore */
    }
  }

  if (killed.size) sleepSync(400);
  return { killed: [...killed] };
}

function writePid(root) {
  try {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    fs.writeFileSync(pidPath(root), String(process.pid), 'utf8');
  } catch {
    /* ignore */
  }
}

function clearPid(root) {
  try {
    const file = pidPath(root);
    if (!fs.existsSync(file)) return;
    const old = Number.parseInt(fs.readFileSync(file, 'utf8'), 10);
    if (old === process.pid) fs.unlinkSync(file);
  } catch {
    /* ignore */
  }
}

module.exports = {
  SHORTCUT_NAME,
  ensureVbs,
  createDesktopShortcut,
  applyAutostart,
  isAutostartEnabled,
  takeover,
  writePid,
  clearPid,
};
