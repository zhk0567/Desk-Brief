'use strict';

/**
 * 桌面简报 · 主进程
 *
 * 职责：
 *   1. 一个无边框透明窗口，默认贴 Windows 桌面层（Progman 之上），像壁纸一样常驻；
 *   2. 定时抓取关注点（RSS / 官网列表）与行情（新浪），把结果推给渲染进程。
 *   3. 托盘、全局快捷键、快速启动（桌面快捷方式 / 开机自启）、设置持久化。
 *
 * 渲染进程不直接联网：所有请求都在这里发出，避免 CORS，也方便统一缓存与降级。
 */

const { app, BrowserWindow, ipcMain, Tray, Menu, shell, screen, nativeImage, globalShortcut } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const { createStore } = require('./lib/store');
const sources = require('./lib/sources');
const desktop = require('./lib/desktop');
const launcher = require('./lib/launcher');
const { createTranslator } = require('./lib/translate');
const { discoverSourcesForTopicName } = require('./lib/discoverSources');
const { suggestSourcesForTopicName } = require('./lib/suggestSources');
const weather = require('./lib/weather');

const ROOT = __dirname;
const VERSION = require('./package.json').version;
// Chromium 会用「原生窗口遮挡检测」判断窗口是否被人盖住；贴桌面时窗口本来就在
// 所有普通窗口之下，一旦被判定为完全被遮挡，合成器就停止出帧，窗口变成一片空白。
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
const isDemo = process.argv.includes('--demo') || process.env.BRIEF_DEMO === '1';

const store = createStore(ROOT);
const cfg = () => store.getConfig();
const translator = createTranslator(ROOT);

let win = null;
let tray = null;
let quitting = false;
let embedded = false;
let showDesktopWatched = false;
let hiddenByUser = false;
let desktopWasActive = false;
let reassertingPaint = false;
let refreshing = false;
/** 刷新进行中时若配置又变了，结束后立刻再跑一轮，避免新建关注点勾源后被静默丢掉 */
let pendingRefreshReason = null;
let lastPayload = null;
let refreshTimer = null;
let quoteTimer = null;
let weatherTimer = null;
let lastWeather = null;
let weatherRefreshing = false;
let bottomTimer = null;
let bottomPollMs = 0;
let pinBurstTimers = [];
let watchdog = null;
let dragState = null;

/** 内存友好：写入缓存 / lastPayload 前去掉多余字段。 */
function slimItems(list) {
  if (!Array.isArray(list)) return [];
  return list.map((it) => {
    if (!it || typeof it !== 'object') return it;
    const row = {
      id: it.id,
      title: it.title || '',
      url: it.url || '',
      summary: String(it.summary || '').slice(0, 360),
      ts: it.ts || 0,
      sourceId: it.sourceId,
      sourceName: it.sourceName,
      accent: it.accent,
      topics: Array.isArray(it.topics) ? it.topics : [],
      isNew: Boolean(it.isNew),
      dateless: Boolean(it.dateless) || !it.ts,
      translated: Boolean(it.translated),
    };
    if (it.translated) {
      if (it.titleZh) row.titleZh = it.titleZh;
      if (it.summaryZh) row.summaryZh = it.summaryZh;
      if (it.titleOrig) row.titleOrig = it.titleOrig;
      if (it.summaryOrig != null && it.summaryOrig !== '') row.summaryOrig = it.summaryOrig;
      if (it.translateEngine) row.translateEngine = it.translateEngine;
    }
    return row;
  });
}

const ICON = path.join(ROOT, 'assets', 'icon.png');
const TRAY_ICON = path.join(ROOT, 'assets', 'tray.png');

/** 桌面层调试日志（只记关键几行，便于排查贴桌面失败）。 */
const LAYER_LOG = path.join(ROOT, 'data', 'layer.log');
const LAYER_LOG_MAX = 180 * 1024;
function trace(...parts) {
  try {
    try {
      const st = fs.statSync(LAYER_LOG);
      if (st.size > LAYER_LOG_MAX) {
        const raw = fs.readFileSync(LAYER_LOG, 'utf8');
        fs.writeFileSync(LAYER_LOG, raw.slice(-Math.floor(LAYER_LOG_MAX * 0.55)), 'utf8');
      }
    } catch {
      /* 文件尚不存在 */
    }
    fs.appendFileSync(LAYER_LOG, `${new Date().toISOString()} ${parts.join(' ')}\n`);
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ */
/* 单实例：新开则杀掉旧进程再接管                                        */
/* ------------------------------------------------------------------ */

if (!isDemo) {
  // 先干掉本项目其它实例，再抢锁；避免旧进程占着锁导致「点了没反应」
  try {
    launcher.takeover(ROOT);
  } catch (err) {
    console.warn('[main] takeover failed:', err.message);
  }
}

const gotLock = isDemo || app.requestSingleInstanceLock();
if (!gotLock) {
  // 极少见的竞态：仍没抢到锁就退出（VBS 侧也会先 taskkill）
  app.quit();
} else if (!isDemo) {
  app.on('second-instance', () => {
    // 若仍有第二实例挤进来：显示已有窗口（正常路径不会走到，因为新开会先 kill）
    if (!win) return;
    showWindow();
  });
}

app.setAppUserModelId('com.deskbrief.app');

/* ------------------------------------------------------------------ */
/* 窗口                                                                */
/* ------------------------------------------------------------------ */

function clamp(v, min, max) {
  return Math.min(Math.max(v, min), max);
}

function initialBounds() {
  const c = cfg();
  const wa = screen.getPrimaryDisplay().workArea;
  const width = clamp(Number(c.window?.width) || 1120, 760, Math.max(760, wa.width - 40));
  const height = clamp(Number(c.window?.height) || 740, 520, Math.max(520, wa.height - 40));
  const x = Number.isFinite(c.window?.x) ? c.window.x : wa.x + wa.width - width - 28;
  const y = Number.isFinite(c.window?.y) ? c.window.y : wa.y + 56;
  return { x, y, width, height };
}

function createWindow() {
  const b = initialBounds();

  win = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    minWidth: 760,
    minHeight: 520,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: true,
    maximizable: false,
    fullscreenable: false,
    show: false,
    skipTaskbar: true,
    title: '桌面简报',
    icon: fs.existsSync(ICON) ? ICON : undefined,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  win.setMenu(null);
  const opacity = clamp(Number(cfg().opacity) || 1, 0.45, 1);
  if (opacity < 1) win.setOpacity(opacity);

  win.loadFile(path.join(ROOT, 'renderer', 'index.html'), {
    query: isDemo ? { demo: '1' } : {},
  });

  win.once('ready-to-show', () => {
    win.showInactive();
    // 启动时 HWND 刚就绪，showInactive 还会再改一次 z-order；applyLayer 内已有 pinBurst
    applyLayer(cfg().layer, { quiet: true });
    trace('ready-to-show', 'layer', cfg().layer, 'ffi', String(desktop.available));
    if (!isDemo) {
      refreshAll({ reason: 'startup' });
      primeQuotes();
    }
  });

  const persistBounds = debounce(() => {
    if (!win || win.isDestroyed() || embedded) return;
    const bounds = win.getBounds();
    store.saveConfig({ window: bounds });
  }, 500);
  win.on('moved', persistBounds);
  win.on('resized', persistBounds);

  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
  });

  win.on('closed', () => {
    win = null;
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file:')) {
      e.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  win.webContents.on('render-process-gone', () => {
    console.warn('[main] 渲染进程退出，尝试重建窗口');
    setTimeout(recreateWindow, 800);
  });
}

function recreateWindow() {
  try {
    if (win && !win.isDestroyed()) win.destroy();
  } catch {
    /* ignore */
  }
  embedded = false;
  showDesktopWatched = false;
  scheduleBottomPoll(0);
  clearPinBursts();
  createWindow();
}

function debounce(fn, ms) {
  let t = null;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
  wrapped.cancel = () => clearTimeout(t);
  return wrapped;
}

/* ------------------------------------------------------------------ */
/* 层级：桌面层 / 置底 / 置顶                                             */
/* ------------------------------------------------------------------ */

function layerLabel(layer) {
  return { desktop: '贴在桌面', bottom: '置底', float: '置顶' }[layer] || layer;
}

function restoreTopLevel() {
  if (!win || win.isDestroyed()) return;
  if (embedded) {
    desktop.detach(win);
    embedded = false;
    const b = initialBounds();
    win.setBounds(b);
  }
}

function clearPinBursts() {
  for (const t of pinBurstTimers) clearTimeout(t);
  pinBurstTimers = [];
}

/** 立刻钉回 Progman 上方；失败或非例行保层时写 layer.log。 */
function pinToDesktop(reason = 'pin') {
  if (!win || win.isDestroyed()) return { ok: false, pinned: false, reason: 'no-win' };
  const result = desktop.pushToBottom(win);
  const pinned = Boolean(result && result.pinned);
  const quiet = pinned && (reason === 'tick' || reason === 'desktop-hold' || reason === 'focus');
  if (!quiet) {
    trace(
      'pin',
      reason,
      pinned ? 'pinned' : 'MISS',
      result?.reason || '',
      result?.hwnd || '',
      result?.progman || ''
    );
  }
  return result;
}

/**
 * 显示后连续多拍钉层：showInactive / Win+D 会把 z-order 打乱，
 * 单次 SetWindowPos 经常被壳层马上覆盖。
 */
function pinBurst(reason = 'burst') {
  clearPinBursts();
  const delays = [0, 50, 150, 350, 800, 1600];
  for (const ms of delays) {
    const t = setTimeout(() => {
      if (!win || win.isDestroyed() || quitting || hiddenByUser) return;
      const layer = cfg().layer;
      if (layer !== 'desktop' && layer !== 'bottom') return;
      pinToDesktop(`${reason}+${ms}`);
    }, ms);
    pinBurstTimers.push(t);
  }
}

/** 显示桌面期间：顶层 SetWindowPos 会被壳层忽略，必须临时挂到 Progman。 */
function attachForShowDesktop() {
  if (!win || win.isDestroyed() || quitting || hiddenByUser) return false;
  if (cfg().layer !== 'desktop') return false;
  if (desktop.isEmbedded(win)) {
    embedded = true;
    return true;
  }
  const bounds = win.getBounds();
  const display = screen.getDisplayMatching(bounds);
  const result = desktop.attachToProgman(win, bounds, display);
  embedded = Boolean(result && result.ok);
  trace(
    'attach',
    embedded ? 'ok' : 'FAIL',
    result?.reason || '',
    result?.already ? 'already' : ''
  );
  if (embedded && !win.isDestroyed()) {
    win.webContents.send('brief:layer', { layer: 'desktop', embedded: true });
  }
  return embedded;
}

/** 离开显示桌面：卸下 Progman 子窗口，回到顶层 pin。 */
function detachFromShowDesktop() {
  if (!win || win.isDestroyed()) return;
  if (!embedded && !desktop.isEmbedded(win)) return;
  desktop.detach(win);
  embedded = false;
  try {
    const b = win.getBounds();
    win.setBounds(b);
  } catch {
    /* ignore */
  }
  pinBurst('detach-showdesktop');
  if (!win.isDestroyed()) {
    win.webContents.send('brief:layer', { layer: cfg().layer, embedded: false });
  }
  trace('detach', 'showdesktop');
}

/**
 * Win+D 进入显示桌面：顶层 z-order 锁死，改挂 Progman。
 * 离开后 detach + pinBurst 恢复常态。
 */
function reassertDesktopPaint() {
  if (!win || win.isDestroyed() || quitting || hiddenByUser) return;
  if (cfg().layer !== 'desktop') return;
  if (reassertingPaint) {
    attachForShowDesktop();
    return;
  }
  reassertingPaint = true;
  try {
    const ok = attachForShowDesktop();
    if (!ok) {
      // 挂载失败时仍尝试顶层 pin（离开显示桌面后才有效）
      pinBurst('reassert-fallback');
    }
  } finally {
    setTimeout(() => {
      reassertingPaint = false;
    }, 300);
  }
}

/** Win+D / 显示桌面会把普通窗口最小化；贴桌面模式要把它悄悄叫回来 */
function watchShowDesktop() {
  if (!win || win.isDestroyed() || showDesktopWatched) return;
  showDesktopWatched = true;
  const revive = (why) => {
    if (reassertingPaint) return;
    setTimeout(() => {
      if (!win || win.isDestroyed() || quitting || hiddenByUser || reassertingPaint) return;
      const current = cfg().layer;
      if (current !== 'desktop' && current !== 'bottom') return;
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.showInactive();
      pinBurst(`revive-${why}`);
    }, 120);
  };
  win.on('minimize', () => revive('minimize'));
  win.on('hide', () => {
    if (hiddenByUser || reassertingPaint) return;
    revive('hide');
  });
  // 点击/激活也会抬 z-order，桌面模式下跟手压回去
  win.on('focus', () => {
    const current = cfg().layer;
    if (current !== 'desktop' && current !== 'bottom') return;
    pinToDesktop('focus');
  });
}

/**
 * 贴桌面轮询：显示桌面 / 漂移时 400ms；已钉稳则 1400ms；用户隐藏时 4s。
 * 行为与原先一致，只是稳态少做 FFI / SetWindowPos。
 */
function desiredBottomPollMs(layer, deskActive, pinned) {
  if (hiddenByUser) return 4000;
  if (layer === 'desktop' && (deskActive || !pinned)) return 400;
  if (layer === 'desktop') return 1400;
  return 1600;
}

function scheduleBottomPoll(ms) {
  if (bottomTimer && bottomPollMs === ms) return;
  clearInterval(bottomTimer);
  bottomTimer = null;
  bottomPollMs = ms;
  if (!ms) return;
  bottomTimer = setInterval(bottomTick, ms);
}

function bottomTick() {
  if (!win || win.isDestroyed()) return;
  const current = cfg().layer;
  if (current !== 'bottom' && current !== 'desktop') {
    scheduleBottomPoll(0);
    return;
  }

  const desk = current === 'desktop' && desktop.desktopActive();
  const pinned = desktop.isPinned(win);

  if (current === 'desktop' && !hiddenByUser) {
    if (!win.isVisible() && !desk) {
      win.showInactive();
      pinBurst('visible-restore');
    } else if (desk && !desktopWasActive) {
      trace('desktop-active', 'enter', pinned ? 'pinned' : 'unpinned');
      reassertDesktopPaint();
    } else if (desk) {
      if (!desktop.isEmbedded(win)) attachForShowDesktop();
    } else if (desktopWasActive && !desk) {
      trace('desktop-active', 'leave');
      detachFromShowDesktop();
    } else if (!pinned) {
      pinToDesktop('drift');
    }
    // 已钉稳：不再每拍无意义 SetWindowPos
  } else if (!hiddenByUser && !pinned) {
    pinToDesktop('bottom-drift');
  }

  desktopWasActive = Boolean(desk);
  scheduleBottomPoll(desiredBottomPollMs(current, desk, pinned));
}

function applyLayer(layer, { quiet = false } = {}) {
  const next = ['desktop', 'bottom', 'float'].includes(layer) ? layer : 'bottom';
  const c = store.saveConfig({ layer: next });

  scheduleBottomPoll(0);
  clearPinBursts();
  desktopWasActive = false;
  reassertingPaint = false;

  if (!win || win.isDestroyed()) return;

  // 切换层级前先卸下可能存在的 Progman 挂载
  if (embedded || desktop.isEmbedded(win)) {
    desktop.detach(win);
    embedded = false;
  }
  restoreTopLevel();

  if (next === 'float') {
    win.setAlwaysOnTop(true, 'floating');
    win.showInactive();
    trace('layer', 'float');
  } else {
    // 贴桌面 / 置底：都是「压在所有普通窗口下面」的常驻层，
    // 区别只在贴桌面会监听 Win+D 并更快地自愈。
    win.setAlwaysOnTop(false);
    win.showInactive();
    pinBurst(`apply-${next}`);
    const startMs = next === 'desktop' ? 400 : 1600;
    scheduleBottomPoll(startMs);
    if (next === 'desktop') watchShowDesktop();
    trace('layer', next, 'interval', String(startMs), 'adaptive');
  }

  if (!quiet) win.webContents.send('brief:layer', { layer: next, embedded: false });
  return c.layer;
}

/* ------------------------------------------------------------------ */
/* 数据                                                                */
/* ------------------------------------------------------------------ */

function sendStatus(patch) {
  if (win && !win.isDestroyed()) win.webContents.send('brief:status', patch);
}

function sendUpdate(payload) {
  lastPayload = payload;
  if (win && !win.isDestroyed()) win.webContents.send('brief:update', payload);
}

function customQuotes() {
  return Array.isArray(cfg().customQuotes) ? cfg().customQuotes : [];
}

function primaryQuoteKey() {
  const key = cfg().primaryQuote || sources.PRIMARY_GOLD_KEY;
  if (sources.resolveQuoteMeta(key, customQuotes())) return key;
  const list = Array.isArray(cfg().quotes) ? cfg().quotes : [];
  if (list.includes(sources.PRIMARY_GOLD_KEY)) return sources.PRIMARY_GOLD_KEY;
  return list[0] || sources.PRIMARY_GOLD_KEY;
}

function primaryGoldChart() {
  return sources.resolveQuoteChart(primaryQuoteKey(), customQuotes());
}

/**
 * 拉取当前主品种日 K。强制与实时价同量级，避免沪金主价配上纽约金盎司区间。
 */
async function maybeSeries(force = false) {
  const cache = store.getCache();
  const chart = primaryGoldChart();
  const key = primaryQuoteKey();
  if (!chart) {
    return { series: [], at: Date.now(), symbol: null, key, noChart: true };
  }
  const { symbol, market } = chart;
  const quoteHint =
    (Array.isArray(cache.quotes) && cache.quotes.find((q) => q && q.key === key)) ||
    (Array.isArray(lastPayload?.quotes) && lastPayload.quotes.find((q) => q && q.key === key)) ||
    null;
  const same =
    cache.seriesSymbol === symbol &&
    cache.seriesKey === key &&
    sources.seriesMatchesQuote(cache.series, quoteHint || { last: cache.series?.[cache.series.length - 1]?.close });
  const fresh =
    same && cache.series?.length && cache.seriesAt && Date.now() - cache.seriesAt < 20 * 60 * 1000;
  if (fresh && !force) return { series: cache.series, at: cache.seriesAt, symbol, key };
  try {
    const series = await sources.fetchGoldSeries(symbol, market, sources.GOLD_SERIES_LIMIT);
    if (quoteHint && series.length && !sources.seriesMatchesQuote(series, quoteHint)) {
      return { series: [], at: 0, symbol, key, error: '日 K 与实时价量级不匹配' };
    }
    return { series, at: Date.now(), symbol, key };
  } catch (err) {
    // 品种切换或量级错配后旧缓存不可复用
    if (!same) return { series: [], at: 0, symbol, key, error: err.message };
    return { series: cache.series || [], at: cache.seriesAt || 0, symbol, key, error: err.message };
  }
}

/** 按品种 key 拉日 K，并写入主缓存（切换小行情主品种时用）。 */
async function fetchSeriesForKey(quoteKey, { force = true } = {}) {
  const resolved = sources.resolveQuoteMeta(quoteKey, customQuotes());
  const key = resolved?.key || sources.PRIMARY_GOLD_KEY;
  const chart = sources.resolveQuoteChart(key, customQuotes());
  if (!chart) {
    return { series: [], at: Date.now(), symbol: null, key, noChart: true };
  }
  const cache = store.getCache();
  const quoteHint =
    (Array.isArray(cache.quotes) && cache.quotes.find((q) => q && q.key === key)) ||
    (Array.isArray(lastPayload?.quotes) && lastPayload.quotes.find((q) => q && q.key === key)) ||
    null;
  const same =
    !force &&
    cache.seriesSymbol === chart.symbol &&
    cache.seriesKey === key &&
    sources.seriesMatchesQuote(cache.series, quoteHint || { last: cache.series?.[cache.series.length - 1]?.close });
  if (
    same &&
    cache.series?.length &&
    cache.seriesAt &&
    Date.now() - cache.seriesAt < 20 * 60 * 1000
  ) {
    return { series: cache.series, at: cache.seriesAt, symbol: chart.symbol, key };
  }
  try {
    const series = await sources.fetchGoldSeries(chart.symbol, chart.market, sources.GOLD_SERIES_LIMIT);
    if (quoteHint && series.length && !sources.seriesMatchesQuote(series, quoteHint)) {
      return { series: [], at: 0, symbol: chart.symbol, key, error: '日 K 与实时价量级不匹配' };
    }
    return { series, at: Date.now(), symbol: chart.symbol, key };
  } catch (err) {
    if (cache.seriesKey === key && cache.seriesSymbol === chart.symbol) {
      return { series: cache.series || [], at: cache.seriesAt || 0, symbol: chart.symbol, key, error: err.message };
    }
    return { series: [], at: 0, symbol: chart.symbol, key, error: err.message };
  }
}

/** 配置变更后先按当前源→关注点映射重打缓存 topics，界面立刻有数，再后台全量刷新。 */
function applyTopicMapToCache() {
  const c = cfg();
  const cache = store.getCache();
  if (!cache.items?.length) return null;
  let items = sources.assignTopics(cache.items, c);
  if (c.autoTranslate !== false) items = translator.applyCached(items).items;
  items = slimItems(items);
  store.saveCache({ ...cache, items });
  if (lastPayload && lastPayload.kind === 'full') {
    sendUpdate({ ...lastPayload, items, updatedAt: Date.now(), reason: 'retag' });
  }
  return items;
}

function requestRefresh(reason = 'auto') {
  if (isDemo) return lastPayload;
  if (refreshing) {
    pendingRefreshReason = reason;
    return lastPayload;
  }
  return refreshAll({ reason });
}

function todayKey(ts = Date.now()) {
  const d = new Date(ts);
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
}

/**
 * 每日文案：当天取过就直接用缓存，避免每次刷新都换一句。
 * 抓不到时沿用上一次的句子，绝不用新闻标题顶替。
 */
async function ensureDaily(cache, { force = false } = {}) {
  const prev = cache && cache.daily;
  const today = todayKey();
  if (!force && prev && prev.date === today && prev.text) return prev;
  try {
    const next = await sources.fetchDailyQuote();
    if (next && next.text) return next;
  } catch (err) {
    console.warn('[main] 每日文案获取失败:', err.message);
  }
  return prev || null;
}

async function refreshDailyNow() {
  const cache = store.getCache();
  const prev = cache && cache.daily;
  const next = await (async () => {
    for (let i = 0; i < 4; i += 1) {
      const q = await sources.fetchDailyQuote().catch(() => null);
      // 主动换一句时，尽量别和上一句相同
      if (q && q.text && (!prev || q.text !== prev.text)) return q;
    }
    return null;
  })();
  if (!next) return prev || null;
  store.saveCache({ ...store.getCache(), daily: next });
  if (lastPayload && lastPayload.kind === 'full') lastPayload.daily = next;
  sendUpdate({ kind: 'daily', daily: next });
  return next;
}

async function refreshAll({ reason = 'auto' } = {}) {
  if (isDemo) return lastPayload;
  if (refreshing) {
    pendingRefreshReason = reason;
    return lastPayload;
  }
  refreshing = true;
  pendingRefreshReason = null;
  sendStatus({ refreshing: true, reason });

  const started = Date.now();
  let payload = null;
  try {
    const c = cfg();
    const [news, quotes, series] = await Promise.all([
      sources.collect(c).catch((err) => ({ items: [], health: [{ id: 'all', name: '全部', ok: false, error: err.message, count: 0, ms: 0 }] })),
      sources.fetchQuotes(c.quotes, { customQuotes: c.customQuotes || [] }).catch((err) => ({ failed: err })),
      maybeSeries(),
    ]);

    const cache = store.getCache();
    const prevIds = new Set((cache.items || []).map((i) => i.id));
    const firstRun = !cache.savedAt;
    const cutoff = Date.now() - 45 * 60 * 1000;

    // 每个来源先保留最新若干条再按时间排序：否则高频源（wired/nature 一次 40 条）
    // 会把 220 条上限占满，低产出的校园 / 论文类源直接掉出榜单、关注点显示 0 条。
    // 分两档：有真实时间的按「每源 24 条 → 时间倒序 600」；无时间的（期刊栏目页、
    // 公众号镜像、题库列表）按「每源 12 条、总计 240」单独限额，否则一个 150 条的无日期
    // 源会把整组挤爆，或反过来被 30 条总上限一刀切光。
    const PER_SOURCE = 24;
    const PER_SOURCE_UNDATED = 12;
    const bySource = new Map();
    const bySourceUndated = new Map();
    for (const it of news.items) {
      const bucket = it.ts && it.ts > 0 ? bySource : bySourceUndated;
      const cap = bucket === bySource ? PER_SOURCE : PER_SOURCE_UNDATED;
      const arr = bucket.get(it.sourceId) || [];
      if (arr.length < cap) arr.push(it);
      bucket.set(it.sourceId, arr);
    }
    const dated = [...bySource.values()].flat().sort((x, y) => (y.ts || 0) - (x.ts || 0)).slice(0, 600);
    const undated = [...bySourceUndated.values()].flat().slice(0, 240);
    let items = [...dated, ...undated]
      .map((it) => ({
        ...it,
        isNew: firstRun ? it.ts >= cutoff : !prevIds.has(it.id),
      }));

    const health = news.health || [];

    // 某个源这轮抓挂了（RSSHub 镜像偶尔超时）就沿用上一轮的旧条目，避免整栏忽然空掉
    const failed = new Set(health.filter((h) => !h.ok).map((h) => h.id));
    if (failed.size) {
      const freshIds = new Set(items.map((i) => i.id));
      const kept = (cache.items || []).filter((i) => failed.has(i.sourceId) && !freshIds.has(i.id));
      if (kept.length) {
        // 回填时按最新配置重打 topics，否则新建关注点勾了源却看不到旧缓存
        const retagged = sources.assignTopics(kept, c).map((i) => ({ ...i, isNew: false }));
        items.push(...retagged);
        items.sort((a, b) => b.ts - a.ts);
        items = items.slice(0, 600);
      }
    }

    // 先套翻译缓存，界面立刻能显示中文；未命中的后台补译后再推一版
    if (c.autoTranslate !== false) {
      items = translator.applyCached(items).items;
    }
    items = slimItems(items);

    const daily = await ensureDaily(cache);
    const quoteList = Array.isArray(quotes) ? quotes : cache.quotes || [];

    // 再按实时价校验一次：主品种沪金时绝不留下纽约金盎司日 K
    let seriesList = series.series || [];
    const primaryQ = quoteList.find((q) => q && q.key === (series.key || primaryQuoteKey()));
    if (seriesList.length && primaryQ && !sources.seriesMatchesQuote(seriesList, primaryQ)) {
      seriesList = [];
    }

    payload = {
      kind: 'full',
      items,
      health,
      quotes: quoteList,
      series: seriesList,
      seriesAt: series.at || 0,
      seriesSymbol: series.symbol || null,
      seriesKey: series.key || primaryQuoteKey(),
      daily,
      updatedAt: Date.now(),
      reason,
      offline: health.length > 0 && health.every((h) => !h.ok),
    };

    store.saveCache({
      items,
      quotes: quoteList,
      series: seriesList,
      seriesAt: series.at || Date.now(),
      seriesSymbol: series.symbol || null,
      seriesKey: series.key || primaryQuoteKey(),
      health,
      daily,
    });

    sendUpdate(payload);
    sendStatus({
      refreshing: false,
      ms: Date.now() - started,
      ok: health.filter((h) => h.ok).length,
      total: health.length,
      error: null,
    });

    if (c.autoTranslate !== false) {
      scheduleTranslate(items);
    }
  } catch (err) {
    console.error('[main] 刷新失败', err);
    sendStatus({ refreshing: false, error: err.message });
  } finally {
    refreshing = false;
    if (pendingRefreshReason) {
      const again = pendingRefreshReason;
      pendingRefreshReason = null;
      setImmediate(() => refreshAll({ reason: again }));
    }
  }
  return payload;
}

let translateTimer = null;
let translateRunning = false;
let translateQueuedItems = null;

function scheduleTranslate(seedItems) {
  clearTimeout(translateTimer);
  translateTimer = setTimeout(() => {
    runTranslate(seedItems).catch((err) => console.warn('[main] translate:', err.message));
  }, 80);
}

function pushTranslatedItems(items, { reason = 'translate' } = {}) {
  const slim = slimItems(items);
  const cache = store.getCache();
  store.saveCache({ ...cache, items: slim });
  if (lastPayload && lastPayload.kind === 'full') {
    const payload = {
      ...lastPayload,
      items: slim,
      updatedAt: Date.now(),
      translatedAt: Date.now(),
      reason,
    };
    sendUpdate(payload);
  }
  return slim;
}

async function runTranslate(seedItems) {
  if (isDemo || cfg().autoTranslate === false) return;
  if (translateRunning) {
    // 刷新打断时不丢任务：记下最新条目，本轮结束后再跑
    translateQueuedItems = Array.isArray(seedItems) ? seedItems : null;
    return;
  }
  translateRunning = true;
  try {
    const base = Array.isArray(seedItems) ? seedItems : lastPayload?.items || store.getCache().items || [];
    let lastFlush = 0;
    const result = await translator.enrich(base, {
      onProgress: ({ done, total }) => {
        if (done === 1 || done === total || done % 3 === 0) {
          sendStatus({ translating: true, translateDone: done, translateTotal: total });
        }
      },
      onItem: ({ items, done, total }) => {
        // 每译出 2 条就推一次，避免上百条英文干等数分钟
        if (done === 1 || done === total || done - lastFlush >= 2) {
          lastFlush = done;
          pushTranslatedItems(items, { reason: 'translate-partial' });
          sendStatus({ translating: true, translateDone: done, translateTotal: total });
        }
      },
    });

    if (result.skipped && result.queued) {
      sendStatus({ translating: true });
      return;
    }

    if (!result.translated && !result.items.some((it) => it.translated)) {
      sendStatus({ translating: false });
      return;
    }

    pushTranslatedItems(result.items);
    sendStatus({ translating: false, translateDone: result.translated, translateTotal: result.pending });
  } finally {
    translateRunning = false;
    if (translateQueuedItems) {
      const next = translateQueuedItems;
      translateQueuedItems = null;
      setImmediate(() => {
        runTranslate(next).catch((err) => console.warn('[main] translate queued:', err.message));
      });
    }
  }
}

async function primeQuotes() {
  try {
    const quotes = await sources.fetchQuotes(cfg().quotes, { customQuotes: customQuotes() });
    if (!quotes.length) return;
    const cache = store.getCache();
    store.saveCache({ ...cache, quotes });
    // 只推行情补丁，不能覆盖 lastPayload（否则渲染层重载后会拿到一份没有新闻的旧 payload）
    if (lastPayload && lastPayload.kind === 'full') lastPayload = { ...lastPayload, quotes };
    if (win && !win.isDestroyed()) win.webContents.send('brief:update', { kind: 'quotes', quotes, updatedAt: Date.now() });
  } catch {
    /* 静默：行情失败时界面继续显示上一帧。 */
  }
}

function weatherOptsFromConfig(c = cfg()) {
  return {
    city: c.weatherCity || weather.DEFAULT_CITY,
    province: c.weatherProvince || '',
    lat: c.weatherLat,
    lon: c.weatherLon,
    qweatherKey: c.qweatherKey || '',
  };
}

function pushWeather(payload) {
  lastWeather = payload;
  if (win && !win.isDestroyed()) {
    win.webContents.send('brief:update', { kind: 'weather', weather: payload, updatedAt: Date.now() });
  }
}

async function refreshWeather({ force = false } = {}) {
  if (isDemo) {
    const demo = {
      provider: 'demo',
      city: cfg().weatherCity || weather.DEFAULT_CITY,
      temp: 9,
      text: '霾',
      updatedAt: Date.now(),
    };
    pushWeather(demo);
    return demo;
  }
  if (weatherRefreshing && !force) return lastWeather;
  weatherRefreshing = true;
  try {
    const result = await weather.fetchWeather(weatherOptsFromConfig());
    pushWeather(result);
    return result;
  } catch (err) {
    const degraded = {
      provider: null,
      city: cfg().weatherCity || weather.DEFAULT_CITY,
      temp: null,
      text: '暂无天气',
      error: err.message,
      degraded: true,
      updatedAt: Date.now(),
    };
    pushWeather(degraded);
    return degraded;
  } finally {
    weatherRefreshing = false;
  }
}

function schedule() {
  clearInterval(refreshTimer);
  clearInterval(quoteTimer);
  clearInterval(weatherTimer);
  const c = cfg();
  const minutes = clamp(Number(c.refreshMinutes) || 5, 1, 120);
  refreshTimer = setInterval(() => {
    if (win && !win.isDestroyed() && win.isVisible()) refreshAll({ reason: 'auto' });
  }, minutes * 60 * 1000);

  const seconds = clamp(Number(c.quoteSeconds) || 60, 30, 600);
  quoteTimer = setInterval(() => {
    if (win && !win.isDestroyed() && win.isVisible()) primeQuotes();
  }, seconds * 1000);

  // 天气 30–60 分钟一刷，勿跟行情 60s 同频
  const weatherMin = weather.clampMinutes(c.weatherMinutes);
  weatherTimer = setInterval(() => {
    if (win && !win.isDestroyed() && win.isVisible()) refreshWeather();
  }, weatherMin * 60 * 1000);
}

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

function catalogPublic() {
  const out = {};
  for (const [id, s] of Object.entries(sources.CATALOG)) {
    out[id] = { id, name: s.name, note: s.note, accent: s.accent, disabled: Boolean(s.disabled) };
  }
  return out;
}

ipcMain.handle('brief:init', async () => {
  const cache = store.getCache();
  if (!lastPayload || lastPayload.kind !== 'full') {
    // 渲染层重载时以本地缓存为准重建完整 payload（新闻 + 行情 + 日 K + 源健康度）
    // 先按当前 config 重打 topics，避免旧归属继续串台
    let items = sources.assignTopics(cache.items || lastPayload?.items || [], cfg());
    if (cfg().autoTranslate !== false) items = translator.applyCached(items).items;
    items = slimItems(items);
    if (cache.items?.length) store.saveCache({ ...cache, items });
    lastPayload = {
      ...(lastPayload || {}),
      kind: 'full',
      items,
      health: cache.health || lastPayload?.health || [],
      quotes: cache.quotes || lastPayload?.quotes || [],
      series: cache.series || lastPayload?.series || [],
      seriesAt: cache.seriesAt || lastPayload?.seriesAt || 0,
      seriesSymbol: cache.seriesSymbol || lastPayload?.seriesSymbol || null,
      seriesKey: cache.seriesKey || lastPayload?.seriesKey || primaryQuoteKey(),
      daily: cache.daily || lastPayload?.daily || null,
      updatedAt: cache.savedAt || lastPayload?.updatedAt || 0,
      offline: false,
      cached: true,
    };
    // 启动时若缓存日 K 与主品种量级不符（典型：沪金价 + 纽约金区间），先清空再等 refresh 重拉
    const bootQuotes = lastPayload.quotes || [];
    const bootPrimary = bootQuotes.find((q) => q && q.key === primaryQuoteKey());
    if (lastPayload.series?.length && bootPrimary && !sources.seriesMatchesQuote(lastPayload.series, bootPrimary)) {
      lastPayload.series = [];
      lastPayload.seriesSymbol = null;
    }
  }
  if (!isDemo && cfg().autoTranslate !== false) {
    scheduleTranslate(lastPayload.items || []);
  }
  // 启动时异步刷天气，不挡 init；先带回缓存/空壳
  if (!lastWeather) {
    setImmediate(() => {
      refreshWeather().catch(() => {});
    });
  }
  return {
    config: cfg(),
    catalog: catalogPublic(),
    quotesMeta: sources.buildQuotesMeta(cfg().customQuotes || []),
    payload: lastPayload,
    weather: lastWeather,
    meta: {
      version: VERSION,
      platform: process.platform,
      layer: cfg().layer,
      embedded,
      demo: isDemo,
      dataDir: store.dataDir,
      desktopAvailable: desktop.available,
      startedAt: Date.now(),
      quotes: cfg().quotes,
      autoFilledTopics: store.autoFilledTopicNames || [],
      clearedFakeTopics: store.clearedFakeTopicNames || [],
    },
  };
});

ipcMain.handle('brief:weather', async () => {
  const w = await refreshWeather({ force: true });
  return w;
});

ipcMain.handle('brief:weather-search', async (_e, query) => {
  try {
    const matches = await weather.searchCities(query);
    return { ok: true, matches };
  } catch (err) {
    return { ok: false, matches: [], error: err.message };
  }
});

ipcMain.handle('brief:weather-set-city', async (_e, query) => {
  try {
    const resolved = await weather.resolveCity(query);
    const patch = {
      weatherCity: resolved.weatherCity,
      weatherProvince: resolved.weatherProvince || '',
    };
    if (resolved.weatherLat != null) patch.weatherLat = resolved.weatherLat;
    if (resolved.weatherLon != null) patch.weatherLon = resolved.weatherLon;
    // 非默认城清除旧坐标，避免仍按旧经纬度走 Open-Meteo
    if (resolved.weatherCity !== weather.DEFAULT_CITY) {
      if (resolved.weatherLat == null) patch.weatherLat = null;
      if (resolved.weatherLon == null) patch.weatherLon = null;
    }
    const next = store.saveConfig(patch);
    const w = await refreshWeather({ force: true });
    return { ok: true, config: next, weather: w, matches: resolved.matches || [] };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('brief:refresh', async () => {
  if (isDemo) return { ok: false, error: '演示模式' };
  const p = await refreshAll({ reason: 'manual' });
  return { ok: Boolean(p), payload: p };
});

ipcMain.handle('brief:daily-next', async () => refreshDailyNow());

ipcMain.handle('brief:save-config', async (_e, patch) => {
  const before = cfg();
  const next = store.saveConfig(patch || {});

  if (
    next.refreshMinutes !== before.refreshMinutes ||
    next.quoteSeconds !== before.quoteSeconds ||
    next.weatherMinutes !== before.weatherMinutes
  ) {
    schedule();
  }
  const weatherChanged =
    next.weatherCity !== before.weatherCity ||
    next.weatherProvince !== before.weatherProvince ||
    next.weatherLat !== before.weatherLat ||
    next.weatherLon !== before.weatherLon ||
    next.qweatherKey !== before.qweatherKey;
  if (weatherChanged) {
    refreshWeather({ force: true }).catch(() => {});
  }
  if (next.opacity !== before.opacity && win) {
    win.setOpacity(clamp(Number(next.opacity) || 1, 0.45, 1));
  }
  if (next.openAtLogin !== before.openAtLogin) {
    applyAutostart(Boolean(next.openAtLogin));
  }
  if (next.autoTranslate !== before.autoTranslate && next.autoTranslate !== false && !isDemo) {
    scheduleTranslate(lastPayload?.items || store.getCache().items || []);
  }
  const topicsChanged = JSON.stringify(next.topics) !== JSON.stringify(before.topics) ||
    JSON.stringify(next.customFeeds) !== JSON.stringify(before.customFeeds);
  const quotesChanged =
    JSON.stringify(next.quotes) !== JSON.stringify(before.quotes) ||
    JSON.stringify(next.customQuotes || []) !== JSON.stringify(before.customQuotes || []);
  if ((topicsChanged || quotesChanged) && !isDemo) {
    // 先把已有缓存按新映射挂到对应关注点，再排队全量抓取（含刷新中的二次请求）
    if (topicsChanged) applyTopicMapToCache();
    requestRefresh('config');
  }
  // 自定义行情变更时同步 quotesMeta 给渲染层（下次 boot 也会带；这里即时推）
  if (quotesChanged && win && !win.isDestroyed()) {
    win.webContents.send('brief:update', {
      kind: 'quotesMeta',
      quotesMeta: sources.buildQuotesMeta(next.customQuotes || []),
      updatedAt: Date.now(),
    });
  }
  // 金价卡切换主品种：立刻换日 K，不必等整轮新闻刷新
  if (next.primaryQuote !== before.primaryQuote && !isDemo) {
    fetchSeriesForKey(next.primaryQuote, { force: true })
      .then((result) => {
        const cache = store.getCache();
        store.saveCache({
          ...cache,
          series: result.series || [],
          seriesAt: result.at || Date.now(),
          seriesSymbol: result.symbol || null,
          seriesKey: result.key || next.primaryQuote,
        });
        if (lastPayload && lastPayload.kind === 'full') {
          lastPayload = {
            ...lastPayload,
            series: result.series || [],
            seriesAt: result.at || Date.now(),
            seriesSymbol: result.symbol || null,
            seriesKey: result.key || next.primaryQuote,
            updatedAt: Date.now(),
          };
        }
        if (win && !win.isDestroyed()) {
          win.webContents.send('brief:update', {
            kind: 'series',
            series: result.series || [],
            seriesAt: result.at || Date.now(),
            seriesSymbol: result.symbol || null,
            seriesKey: result.key || next.primaryQuote,
            noChart: Boolean(result.noChart),
            updatedAt: Date.now(),
          });
        }
      })
      .catch((err) => console.warn('[main] primary series:', err.message));
  }
  if (next.layer !== before.layer) {
    applyLayer(next.layer);
  }
  return next;
});

ipcMain.handle('brief:gold-series', async (_e, quoteKey) => {
  if (isDemo) return { ok: false, error: '演示模式', series: [] };
  const result = await fetchSeriesForKey(quoteKey || primaryQuoteKey(), { force: true });
  const cache = store.getCache();
  store.saveCache({
    ...cache,
    series: result.series || [],
    seriesAt: result.at || Date.now(),
    seriesSymbol: result.symbol || null,
    seriesKey: result.key || quoteKey,
  });
  if (lastPayload && lastPayload.kind === 'full') {
    lastPayload = {
      ...lastPayload,
      series: result.series || [],
      seriesAt: result.at || Date.now(),
      seriesSymbol: result.symbol || null,
      seriesKey: result.key || quoteKey,
    };
  }
  return {
    ok: true,
    series: result.series || [],
    seriesAt: result.at || Date.now(),
    seriesSymbol: result.symbol || null,
    seriesKey: result.key || quoteKey,
    noChart: Boolean(result.noChart),
    error: result.error || null,
  };
});

/** 当日分时：不写入日 K 缓存，避免污染 7/30/90 */
ipcMain.handle('brief:gold-intraday', async (_e, quoteKey) => {
  if (isDemo) return { ok: false, error: '演示模式', series: [] };
  const resolved = sources.resolveQuoteMeta(quoteKey || primaryQuoteKey(), customQuotes());
  const key = resolved?.key || sources.PRIMARY_GOLD_KEY;
  const chart = sources.resolveQuoteChart(key, customQuotes());
  if (!chart) {
    return { ok: true, series: [], seriesKey: key, seriesSymbol: null, noChart: true };
  }
  try {
    const series = await sources.fetchIntradaySeries(chart.symbol, chart.market);
    const quoteHint =
      (Array.isArray(lastPayload?.quotes) && lastPayload.quotes.find((q) => q && q.key === key)) ||
      (Array.isArray(store.getCache().quotes) && store.getCache().quotes.find((q) => q && q.key === key)) ||
      null;
    if (quoteHint && series.length && !sources.seriesMatchesQuote(series, quoteHint)) {
      return {
        ok: true,
        series: [],
        seriesKey: key,
        seriesSymbol: chart.symbol,
        noChart: false,
        error: '分时与实时价量级不匹配',
      };
    }
    return {
      ok: true,
      series,
      seriesAt: Date.now(),
      seriesKey: key,
      seriesSymbol: chart.symbol,
      noChart: false,
    };
  } catch (err) {
    return {
      ok: false,
      series: [],
      seriesKey: key,
      seriesSymbol: chart.symbol,
      error: err?.message || String(err),
    };
  }
});

ipcMain.handle('brief:set-layer', (_e, layer) => {
  applyLayer(layer);
  return cfg().layer;
});

ipcMain.handle('brief:save-window', (_e, bounds) => {
  store.saveConfig({ window: bounds });
  return true;
});

ipcMain.handle('brief:preset-size', (_e, width, height) => {
  if (!win || win.isDestroyed()) return false;
  const b = win.getBounds();
  const display = screen.getDisplayMatching(b);
  const wa = display.workArea;
  const w = clamp(Number(width) || 1120, 760, wa.width);
  const h = clamp(Number(height) || 740, 520, wa.height);
  const next = {
    x: clamp(b.x, wa.x, wa.x + wa.width - w),
    y: clamp(b.y, wa.y, wa.y + wa.height - h),
    width: w,
    height: h,
  };
  if (embedded) desktop.moveTo(win, next, display);
  else win.setBounds(next);
  store.saveConfig({ window: next });
  return true;
});

ipcMain.handle('brief:reset-position', () => {
  if (!win || win.isDestroyed()) return false;
  const display = screen.getPrimaryDisplay();
  const wa = display.workArea;
  const b = win.getBounds();
  const next = { x: wa.x + wa.width - b.width - 28, y: wa.y + 56, width: b.width, height: b.height };
  if (embedded) desktop.moveTo(win, next, display);
  else win.setBounds(next);
  store.saveConfig({ window: next });
  return true;
});

ipcMain.handle('brief:hide', () => {
  hiddenByUser = true;
  if (cfg().layer === 'desktop' || cfg().layer === 'bottom') scheduleBottomPoll(4000);
  if (win) win.hide();
  return true;
});

ipcMain.handle('brief:quit', () => {
  quitting = true;
  app.quit();
});

ipcMain.handle('brief:open', (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
  return true;
});

ipcMain.handle('brief:open-data', () => shell.openPath(store.dataDir));

ipcMain.handle('brief:desktop-shortcut', () => createDesktopShortcut());

/**
 * 按关注点名称发现相关源（主题包探测 + 豆瓣检索 + 可选 Ollama）。
 * apply=true 时写入 customFeeds 并挂到指定 topicId（或按名称匹配）。
 */
ipcMain.handle('brief:discover-sources', async (_e, payload = {}) => {
  const name = String(payload.name || '').trim();
  const topicId = payload.topicId || null;
  const apply = payload.apply !== false;
  if (!name) return { ok: false, error: '缺少名称', sourceIds: [], customFeeds: [], mode: 'empty' };

  const catalogIds = Object.keys(sources.CATALOG).filter((id) => !sources.CATALOG[id].disabled);
  const builtin = suggestSourcesForTopicName(name, catalogIds);
  if (builtin.length) {
    return {
      ok: true,
      mode: 'builtin',
      sourceIds: builtin,
      customFeeds: [],
      theme: null,
      reason: '命中内置高置信规则',
      probed: [],
      names: builtin.map((id) => sources.CATALOG[id]?.name || id),
    };
  }

  let discovery;
  try {
    discovery = await discoverSourcesForTopicName(name, {
      catalogIds,
      useOllama: payload.useOllama !== false,
    });
  } catch (err) {
    return { ok: false, error: err.message || String(err), sourceIds: [], customFeeds: [], mode: 'empty' };
  }

  const sourceIds = discovery.sourceIds || [];
  const newFeeds = discovery.customFeeds || [];
  const names = sourceIds.map((id) => {
    const hit = newFeeds.find((f) => f.id === id);
    if (hit) return hit.name;
    return sources.CATALOG[id]?.name || id;
  });

  if (!apply || !sourceIds.length) {
    return {
      ok: true,
      mode: discovery.mode,
      sourceIds,
      customFeeds: newFeeds,
      theme: discovery.theme,
      reason: discovery.reason,
      probed: discovery.probed,
      names,
      applied: false,
    };
  }

  const before = cfg();
  let topics = before.topics || [];
  let targetId = topicId;
  if (!targetId || !topics.some((t) => t.id === targetId)) {
    const byName = topics.find((t) => t && String(t.name || '').trim() === name);
    targetId = byName?.id || null;
  }
  if (!targetId) {
    return {
      ok: true,
      mode: discovery.mode,
      sourceIds,
      customFeeds: newFeeds,
      theme: discovery.theme,
      reason: discovery.reason,
      probed: discovery.probed,
      names,
      applied: false,
      error: '未找到对应关注点，仅返回发现结果',
    };
  }

  const customFeeds = [...(before.customFeeds || []), ...newFeeds];
  topics = topics.map((t) => {
    if (t.id !== targetId) return t;
    return {
      ...t,
      sources: [...new Set(sourceIds)],
      autoSources: true,
      discoverMeta: {
        theme: discovery.theme || 'other',
        reason: discovery.reason || '',
        at: Date.now(),
        names,
      },
    };
  });
  store.saveConfig({ customFeeds, topics });
  applyTopicMapToCache();
  requestRefresh('discover');

  return {
    ok: true,
    mode: discovery.mode,
    sourceIds,
    customFeeds: newFeeds,
    theme: discovery.theme,
    reason: discovery.reason,
    probed: discovery.probed,
    names,
    applied: true,
    topicId: targetId,
    config: cfg(),
  };
});

ipcMain.on('brief:drag-start', () => {
  if (!win || win.isDestroyed()) return;
  dragState = { start: screen.getCursorScreenPoint(), bounds: win.getBounds() };
});

ipcMain.on('brief:drag-move', () => {
  if (!win || win.isDestroyed() || !dragState) return;
  const cur = screen.getCursorScreenPoint();
  const display = screen.getDisplayMatching(dragState.bounds);
  const wa = display.bounds;
  const BW = dragState.bounds.width;
  const BH = dragState.bounds.height;
  const x = clamp(dragState.bounds.x + (cur.x - dragState.start.x), wa.x - BW + 120, wa.x + wa.width - 120);
  const y = clamp(dragState.bounds.y + (cur.y - dragState.start.y), wa.y, wa.y + wa.height - 80);
  const bounds = { ...dragState.bounds, x, y, width: BW, height: BH };
  if (embedded) desktop.moveTo(win, bounds, display);
  else win.setBounds(bounds);
});

ipcMain.on('brief:drag-end', () => {
  if (win && !win.isDestroyed() && !embedded) store.saveConfig({ window: win.getBounds() });
  dragState = null;
});

/* ------------------------------------------------------------------ */
/* 托盘 / 快捷键 / 快速启动                                              */
/* ------------------------------------------------------------------ */

function applyAutostart(enabled) {
  const result = launcher.applyAutostart(ROOT, Boolean(enabled));
  if (!result.ok) {
    console.warn('[main] 开机自启设置失败:', result.error);
  }
  return result;
}

function createDesktopShortcut() {
  return launcher.createDesktopShortcut(ROOT);
}

function buildTray() {
  if (!fs.existsSync(TRAY_ICON)) return;
  const icon = nativeImage.createFromPath(TRAY_ICON);
  tray = new Tray(icon.isEmpty() ? nativeImage.createFromPath(ICON) : icon);
  tray.setToolTip('桌面简报 · 实时关注');
  refreshTrayMenu();
  tray.on('click', () => toggleWindow());
}

function refreshTrayMenu() {
  if (!tray) return;
  const c = cfg();
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示 / 隐藏', click: toggleWindow },
      { label: '立即刷新', click: () => refreshAll({ reason: 'manual' }) },
      { type: 'separator' },
      {
        label: '窗口层级',
        submenu: [
          { label: '贴在桌面（推荐）', type: 'radio', checked: c.layer === 'desktop', click: () => applyLayer('desktop') },
          { label: '置底', type: 'radio', checked: c.layer === 'bottom', click: () => applyLayer('bottom') },
          { label: '置顶', type: 'radio', checked: c.layer === 'float', click: () => applyLayer('float') },
        ],
      },
      { label: '打开设置', click: () => { showWindow(); win?.webContents.send('brief:command', 'settings'); } },
      { label: '打开数据目录', click: () => shell.openPath(store.dataDir) },
      {
        label: '开机自启',
        type: 'checkbox',
        checked: Boolean(c.openAtLogin),
        click: (item) => {
          store.saveConfig({ openAtLogin: item.checked });
          applyAutostart(item.checked);
          refreshTrayMenu();
        },
      },
      {
        label: '创建桌面快捷方式',
        click: () => {
          const result = createDesktopShortcut();
          const msg = result.ok ? '桌面快捷方式已创建' : `快捷方式失败：${result.error || '未知错误'}`;
          if (win && !win.isDestroyed()) {
            showWindow();
            win.webContents.send('brief:command', { type: 'toast', message: msg });
          }
        },
      },
      { type: 'separator' },
      { label: '退出', click: () => { quitting = true; app.quit(); } },
    ])
  );
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  hiddenByUser = false;
  win.show();
  if (cfg().layer === 'float') {
    win.setAlwaysOnTop(true, 'floating');
  } else {
    // 从托盘 / 快捷键重新叫回来时，顺手把层级重新压回桌面之上。
    win.setAlwaysOnTop(false);
    pinBurst('tray-show');
    scheduleBottomPoll(cfg().layer === 'desktop' ? 400 : 1600);
  }
}

function toggleWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isVisible()) {
    hiddenByUser = true;
    if (cfg().layer === 'desktop' || cfg().layer === 'bottom') scheduleBottomPoll(4000);
    win.hide();
  } else {
    showWindow();
  }
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

app.whenReady().then(() => {
  store.ensureFiles();
  launcher.ensureVbs(ROOT);
  launcher.writePid(ROOT);
  // 按配置同步开机自启（Startup .lnk），避免配置与系统状态脱节
  applyAutostart(Boolean(cfg().openAtLogin));
  // 桌面上已有快捷方式则刷新到最新 VBS（用户删掉的不会强行再建）
  try {
    const deskLink = path.join(app.getPath('desktop'), launcher.SHORTCUT_NAME);
    if (fs.existsSync(deskLink)) launcher.createDesktopShortcut(ROOT);
  } catch {
    /* ignore */
  }
  createWindow();
  buildTray();
  schedule();
  // 首轮天气独立于新闻/行情节奏
  setTimeout(() => {
    refreshWeather().catch(() => {});
  }, 1200);

  globalShortcut.register('Control+Alt+B', toggleWindow);
  globalShortcut.register('Control+Alt+R', () => refreshAll({ reason: 'hotkey' }));

  screen.on('display-metrics-changed', () => {
    if (embedded && win && !win.isDestroyed()) {
      const b = initialBounds();
      desktop.moveTo(win, b, screen.getPrimaryDisplay());
    }
  });

  // Explorer 重启会把 WorkerW 一起销毁；窗口没了就重建；
  watchdog = setInterval(() => {
    if (!win || win.isDestroyed()) return;
    if (cfg().layer === 'desktop' && embedded && !desktop.isAlive(win)) {
      console.warn('[main] 桌面层窗口丢失，重建');
      recreateWindow();
    }
  }, 15000);

  app.on('activate', () => {
    if (!win) createWindow();
    else showWindow();
  });
});

app.on('before-quit', () => {
  quitting = true;
  if (embedded && win && !win.isDestroyed()) desktop.detach(win);
});

app.on('will-quit', () => {
  launcher.clearPid(ROOT);
  globalShortcut.unregisterAll();
  clearTimeout(translateTimer);
  clearInterval(refreshTimer);
  clearInterval(quoteTimer);
  clearInterval(weatherTimer);
  scheduleBottomPoll(0);
  clearPinBursts();
  clearInterval(watchdog);
});

app.on('window-all-closed', () => {
  app.quit();
});

