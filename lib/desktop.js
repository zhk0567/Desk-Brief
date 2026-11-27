'use strict';

/**
 * Windows 桌面层集成（Win32 via koffi）。
 *
 * 常态：顶层窗口 + SetWindowPos 插到 Progman 正上方（壁纸上、普通窗口下）。
 * Win+D：壳层会锁死顶层 z-order，SetWindowPos 完全无效；此时临时 SetParent 到
 * Progman（WS_CHILD + WS_EX_LAYERED），窗口成为桌面树的一部分，显示桌面时仍可见。
 * 离开显示桌面后再 detach，回到常态 pin。
 */

let koffi = null;
try {
  koffi = require('koffi');
} catch {
  koffi = null;
}

let api = null;
let attempted = false;
let RECT = null;
let EnumProc = null;

/** @type {Map<number, { style: number, exstyle: number }>} */
const savedStyles = new Map();

function load() {
  if (attempted) return api;
  attempted = true;
  if (!koffi) {
    console.warn('[desktop] koffi 不可用，桌面层功能关闭');
    return null;
  }
  try {
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    RECT = koffi.struct('BRIEF_RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
    EnumProc = koffi.proto('bool __stdcall BRIEF_EnumProc(uint64 hwnd, intptr_t lparam)');
    api = {
      user32,
      kernel32,
      GetLastError: kernel32.func('uint32 __stdcall GetLastError()'),
      EnumProc,
      FindWindowW: user32.func('uint64 __stdcall FindWindowW(const char16_t *cls, const char16_t *name)'),
      FindWindowExW: user32.func(
        'uint64 __stdcall FindWindowExW(uint64 parent, uint64 after, const char16_t *cls, const char16_t *name)'
      ),
      SendMessageTimeoutW: user32.func(
        'intptr_t __stdcall SendMessageTimeoutW(uint64 hwnd, uint32 msg, uintptr_t wp, intptr_t lp, uint32 flags, uint32 timeout, _Inout_ uintptr_t *result)'
      ),
      SetParent: user32.func('uint64 __stdcall SetParent(uint64 child, uint64 parent)'),
      GetParent: user32.func('uint64 __stdcall GetParent(uint64 child)'),
      GetAncestor: user32.func('uint64 __stdcall GetAncestor(uint64 hwnd, uint32 flags)'),
      GetWindowRect: user32.func('bool __stdcall GetWindowRect(uint64 hwnd, _Out_ BRIEF_RECT *rect)'),
      SetWindowPos: user32.func(
        'bool __stdcall SetWindowPos(uint64 hwnd, intptr_t after, int x, int y, int cx, int cy, uint32 flags)'
      ),
      GetWindow: user32.func('uint64 __stdcall GetWindow(uint64 hwnd, uint32 cmd)'),
      IsWindow: user32.func('bool __stdcall IsWindow(uint64 hwnd)'),
      IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(uint64 hwnd)'),
      IsChild: user32.func('bool __stdcall IsChild(uint64 parent, uint64 child)'),
      GetWindowLongPtrW: user32.func('intptr_t __stdcall GetWindowLongPtrW(uint64 hwnd, int idx)'),
      SetWindowLongPtrW: user32.func('intptr_t __stdcall SetWindowLongPtrW(uint64 hwnd, int idx, intptr_t val)'),
      GetWindowLongW: user32.func('int32 __stdcall GetWindowLongW(uint64 hwnd, int idx)'),
      SetWindowLongW: user32.func('int32 __stdcall SetWindowLongW(uint64 hwnd, int idx, int32 val)'),
      SetLayeredWindowAttributes: user32.func(
        'bool __stdcall SetLayeredWindowAttributes(uint64 hwnd, uint32 key, uint8 alpha, uint32 flags)'
      ),
      ShowWindow: user32.func('bool __stdcall ShowWindow(uint64 hwnd, int cmd)'),
      EnumWindows: user32.func('bool __stdcall EnumWindows(BRIEF_EnumProc *cb, intptr_t lparam)'),
      GetClassNameW: user32.func('int __stdcall GetClassNameW(uint64 hwnd, _Out_ char16_t *buf, int max)'),
      GetForegroundWindow: user32.func('uint64 __stdcall GetForegroundWindow()'),
    };
  } catch (err) {
    console.warn('[desktop] 载入 user32 失败:', err.message);
    api = null;
  }
  return api;
}

const GA_PARENT = 1;
const GA_ROOT = 2;
const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const WS_CHILD = 0x40000000;
const WS_POPUP = 0x80000000;
const WS_EX_LAYERED = 0x00080000;
const LWA_ALPHA = 0x02;
const SWP_NOSIZE = 0x0001;
const SWP_NOMOVE = 0x0002;
const SWP_NOACTIVATE = 0x0010;
const SWP_SHOWWINDOW = 0x0040;
const SWP_FRAMECHANGED = 0x0020;
const SWP_NOSENDCHANGING = 0x0400;
const WM_SPAWN_WORKERW = 0x052c;
const GW_HWNDPREV = 3;
const GW_HWNDNEXT = 2;
const HWND_BOTTOM = 1;

function hwndOf(win) {
  const buf = win.getNativeWindowHandle();
  if (!buf || buf.length < 4) return 0;
  return buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
}

function classNameOf(A, hwnd) {
  if (!hwnd) return '';
  try {
    const buf = Buffer.alloc(64 * 2);
    const n = A.GetClassNameW(hwnd, buf, 64);
    return n > 0 ? buf.toString('utf16le', 0, n * 2).replace(/\0+$/g, '') : '';
  } catch {
    return '';
  }
}

function findProgman(A) {
  return A.FindWindowW('Progman', null) || 0;
}

/** 找壁纸宿主（旧 embed 路径）；会发 0x052C，禁止在定时 pin 里调用。 */
function findDesktopLayer(A) {
  const progman = findProgman(A);
  if (!progman) return 0;

  try {
    const result = [0];
    A.SendMessageTimeoutW(progman, WM_SPAWN_WORKERW, 0, 0, 0, 1000, result);
  } catch {
    /* ignore */
  }

  let host = 0;
  const cb = koffi.register((hwnd) => {
    if (A.FindWindowExW(hwnd, 0, 'SHELLDLL_DefView', null)) {
      host = hwnd;
      return false;
    }
    return true;
  }, koffi.pointer(A.EnumProc));
  try {
    A.EnumWindows(cb, 0);
  } catch (err) {
    console.warn('[desktop] EnumWindows 失败:', err.message);
  } finally {
    try {
      koffi.unregister(cb);
    } catch {
      /* ignore */
    }
  }

  if (!host) return progman;
  if (host === progman) return progman;
  const sibling = A.FindWindowExW(0, host, 'WorkerW', null);
  if (sibling && isFullScreenVisible(A, sibling)) return sibling;
  return host;
}

function isFullScreenVisible(A, hwnd) {
  try {
    if (!A.IsWindowVisible(hwnd)) return false;
    const rect = { left: 0, top: 0, right: 0, bottom: 0 };
    A.GetWindowRect(hwnd, rect);
    return rect.right - rect.left >= 800 && rect.bottom - rect.top >= 600;
  } catch {
    return false;
  }
}

function dipToParent(dipBounds, display) {
  // Progman 在本机是物理像素客户区；Electron bounds 是 DIP
  const scale = display?.scaleFactor || 1;
  return {
    x: Math.round(dipBounds.x * scale),
    y: Math.round(dipBounds.y * scale),
    width: Math.round(dipBounds.width * scale),
    height: Math.round(dipBounds.height * scale),
  };
}

/**
 * 临时挂到 Progman：专供 Win+D / 显示桌面期间使用。
 * Win11 24H2 上 Progman 子窗口需要 WS_EX_LAYERED 才会绘制。
 */
function attachToProgman(win, dipBounds, display) {
  const A = load();
  if (!A) return { ok: false, reason: 'no-ffi' };
  try {
    const hwnd = hwndOf(win);
    if (!hwnd) return { ok: false, reason: 'no-hwnd' };
    const progman = findProgman(A);
    if (!progman) return { ok: false, reason: 'no-progman' };

    if (A.IsChild(progman, hwnd) || A.GetParent(hwnd) === progman) {
      positionInProgman(A, hwnd, dipBounds, display);
      return { ok: true, already: true, hwnd, layer: progman };
    }

    const style0 = A.GetWindowLongW(hwnd, GWL_STYLE) >>> 0;
    const ex0 = A.GetWindowLongW(hwnd, GWL_EXSTYLE) >>> 0;
    savedStyles.set(hwnd, { style: style0, exstyle: ex0 });

    A.SetWindowLongW(hwnd, GWL_EXSTYLE, ex0 | WS_EX_LAYERED);
    A.SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA);
    A.SetWindowLongW(hwnd, GWL_STYLE, (style0 | WS_CHILD) & ~WS_POPUP);
    A.SetParent(hwnd, progman);

    const parent = A.GetParent(hwnd);
    const isChild = A.IsChild(progman, hwnd);
    if (parent !== progman && !isChild) {
      restoreSavedStyle(A, hwnd);
      A.SetParent(hwnd, 0);
      return { ok: false, reason: 'set-parent-failed', parent: parent.toString(16) };
    }

    positionInProgman(A, hwnd, dipBounds, display);
    A.ShowWindow(hwnd, 5); // SW_SHOW
    return { ok: true, hwnd, layer: progman };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

function positionInProgman(A, hwnd, dipBounds, display) {
  const phys = dipToParent(dipBounds || { x: 0, y: 0, width: 800, height: 600 }, display);
  // 子窗口 z 序顶部（HWND_TOP=0）：盖住面板区域内图标，并保证能点到
  A.SetWindowPos(
    hwnd,
    0,
    phys.x,
    phys.y,
    phys.width,
    phys.height,
    SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED
  );
}

function restoreSavedStyle(A, hwnd) {
  const saved = savedStyles.get(hwnd);
  if (!saved) {
    try {
      const style = A.GetWindowLongW(hwnd, GWL_STYLE) >>> 0;
      A.SetWindowLongW(hwnd, GWL_STYLE, style & ~WS_CHILD);
    } catch {
      /* ignore */
    }
    return;
  }
  try {
    A.SetWindowLongW(hwnd, GWL_STYLE, saved.style);
    A.SetWindowLongW(hwnd, GWL_EXSTYLE, saved.exstyle);
  } catch {
    /* ignore */
  }
  savedStyles.delete(hwnd);
}

/** 旧版长期 embed（保留兼容）；内部转 attachToProgman。 */
function embed(win, dipBounds, display) {
  return attachToProgman(win, dipBounds, display);
}

function detach(win) {
  const A = load();
  if (!A) return false;
  try {
    const hwnd = hwndOf(win);
    if (!hwnd) return false;
    const progman = findProgman(A);
    const wasChild = progman && (A.IsChild(progman, hwnd) || A.GetParent(hwnd) === progman);
    A.SetParent(hwnd, 0);
    restoreSavedStyle(A, hwnd);
    A.SetWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_SHOWWINDOW);
    if (wasChild && progman) {
      A.SetWindowPos(hwnd, progman, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE);
    }
    return true;
  } catch {
    return false;
  }
}

function moveTo(win, dipBounds, display, after = 0) {
  const A = load();
  if (!A) return false;
  try {
    const hwnd = hwndOf(win);
    if (!hwnd) return false;
    const progman = findProgman(A);
    if (progman && (A.IsChild(progman, hwnd) || A.GetParent(hwnd) === progman)) {
      positionInProgman(A, hwnd, dipBounds, display);
      return true;
    }
    const x = Math.round(dipBounds.x);
    const y = Math.round(dipBounds.y);
    const w = Math.round(dipBounds.width);
    const h = Math.round(dipBounds.height);
    return Boolean(A.SetWindowPos(hwnd, after, x, y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW));
  } catch {
    return false;
  }
}

/**
 * 把窗口插到 Progman 正上方（桌面之上、普通窗口之下）。
 * 注意：显示桌面期间此调用会被壳层忽略，需改走 attachToProgman。
 */
function pushToBottom(win) {
  const A = load();
  if (!A) return { ok: false, pinned: false, reason: 'no-ffi' };
  try {
    const hwnd = hwndOf(win);
    if (!hwnd) return { ok: false, pinned: false, reason: 'no-hwnd' };
    const progman = findProgman(A);
    if (!progman) return { ok: false, pinned: false, reason: 'no-progman' };

    // 若正挂在 Progman 下，先不要用顶层 pin
    if (A.IsChild(progman, hwnd) || A.GetParent(hwnd) === progman) {
      return { ok: true, pinned: true, embedded: true, hwnd: '0x' + hwnd.toString(16), progman: '0x' + progman.toString(16) };
    }

    const flags = SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_NOSENDCHANGING;
    let ok = Boolean(A.SetWindowPos(hwnd, progman, 0, 0, 0, 0, flags));
    let pinned = isAboveProgman(A, hwnd, progman);

    if (!pinned) {
      A.SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, flags);
      ok = Boolean(A.SetWindowPos(hwnd, progman, 0, 0, 0, 0, flags)) || ok;
      pinned = isAboveProgman(A, hwnd, progman);
    }

    return {
      ok,
      pinned,
      reason: pinned ? undefined : 'z-order-miss',
      hwnd: '0x' + hwnd.toString(16),
      progman: '0x' + progman.toString(16),
    };
  } catch (err) {
    return { ok: false, pinned: false, reason: err.message };
  }
}

function isPinnedAboveProgman(A, hwnd, progman) {
  try {
    return A.GetWindow(progman, GW_HWNDPREV) === hwnd;
  } catch {
    return false;
  }
}

function isAboveProgman(A, hwnd, progman) {
  try {
    if (A.IsChild(progman, hwnd) || A.GetParent(hwnd) === progman) return true;
    if (isPinnedAboveProgman(A, hwnd, progman)) return true;
    let cur = progman;
    for (let i = 0; i < 8; i++) {
      const prev = A.GetWindow(cur, GW_HWNDPREV);
      if (!prev) break;
      if (prev === hwnd) return true;
      cur = prev;
    }
    cur = hwnd;
    for (let i = 0; i < 8; i++) {
      const next = A.GetWindow(cur, GW_HWNDNEXT);
      if (!next) return false;
      if (next === progman) return true;
      cur = next;
    }
    return false;
  } catch {
    return false;
  }
}

function isPinned(win) {
  const A = load();
  if (!A) return false;
  try {
    const hwnd = hwndOf(win);
    const progman = findProgman(A);
    if (!hwnd || !progman) return false;
    return isAboveProgman(A, hwnd, progman);
  } catch {
    return false;
  }
}

function desktopActive() {
  const A = load();
  if (!A) return false;
  try {
    const fg = A.GetForegroundWindow();
    if (!fg) return false;
    const root = A.GetAncestor(fg, GA_ROOT) || fg;
    const progman = findProgman(A);
    if (progman && (root === progman || fg === progman)) return true;
    const cls = classNameOf(A, root);
    if (cls === 'WorkerW' || cls === 'Progman' || cls === 'SHELLDLL_DefView') return true;
    const fgCls = classNameOf(A, fg);
    return fgCls === 'WorkerW' || fgCls === 'Progman' || fgCls === 'SHELLDLL_DefView';
  } catch {
    return false;
  }
}

function isAlive(win) {
  const A = load();
  if (!A) return true;
  try {
    const hwnd = hwndOf(win);
    return Boolean(hwnd && A.IsWindow(hwnd));
  } catch {
    return false;
  }
}

function isEmbedded(win) {
  const A = load();
  if (!A) return false;
  try {
    const hwnd = hwndOf(win);
    if (!hwnd) return false;
    const progman = findProgman(A);
    if (!progman) return false;
    return Boolean(A.IsChild(progman, hwnd)) || A.GetParent(hwnd) === progman;
  } catch {
    return false;
  }
}

module.exports = {
  available: Boolean(koffi),
  embed,
  attachToProgman,
  detach,
  moveTo,
  pushToBottom,
  isAlive,
  isEmbedded,
  isPinned,
  desktopActive,
};
