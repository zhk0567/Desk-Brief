'use strict';

/**
 * 桌面简报 · 渲染进程
 * 纯原生 JS，无框架。收到主进程推送的数据后直接重绘（条目量在几百以内，整树重绘足够快）。
 */

const api = window.brief || null;

const READ_KEY = 'deskbrief.read.v1';
/** 每日一句：按本地自然日锁定，跨日自动换新 */
const DAILY_LINE_KEY = 'deskbrief.dailyLine.v1';

const state = {
  config: null,
  catalog: {},
  quotesMeta: {},
  payload: { items: [], quotes: [], series: [], health: [], updatedAt: 0, offline: false },
  filter: 'all',
  read: loadRead(),
  embedded: false,
  layer: 'desktop',
  demo: false,
  meta: {},
  refreshing: false,
  /** 正在按名称检索数据源的关注点 { topicId, name } | null */
  discovering: null,
  settingsOpen: false,
  quotesOpen: false,
  theme: 'dark',
  lastGold: null,
  /** 金价卡 UI：周期 / scrub / 无日 K 提示（主品种记在 config.primaryQuote）；rangeDays=1 为当日分时 */
  gold: {
    rangeDays: 30,
    scrubIndex: null,
    scrubbing: false,
    noChart: false,
    intraday: [],
    intradayKey: null,
    intradayAt: 0,
  },
  /** 本地天气（主进程推送，30–60 分钟刷新） */
  weather: null,
};

/** 右栏自选网格：默认展示全部勾选品种（两列密铺）；过多时仍全显并由 CSS 压紧，禁止右栏内滚 */
const MINI_QUOTE_ROWS = 24;

/** 折线绘制缓存：几何信息供 scrub 十字线复用 */
const sparkView = {
  series: [],
  points: [],
  min: 0,
  max: 0,
  w: 0,
  h: 0,
  padT: 7,
  padB: 5,
  padR: 8,
  upTrend: true,
  decimals: 2,
};

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function prefersReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** 大段位移动画（列表入场、筛选闪白）在系统减弱动效时跳过；短状态反馈仍走 CSS。 */
function prefersMinimalTravel() {
  return prefersReducedMotion();
}

function esc(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const pad2 = (n) => String(n).padStart(2, '0');

function loadRead() {
  try {
    const arr = JSON.parse(localStorage.getItem(READ_KEY) || '[]');
    return new Set(Array.isArray(arr) ? arr.slice(-800) : []);
  } catch {
    return new Set();
  }
}

function saveRead() {
  try {
    localStorage.setItem(READ_KEY, JSON.stringify([...state.read].slice(-800)));
  } catch {
    /* 忽略配额错误 */
  }
}

function relTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 45 * 1000) return '刚刚';
  if (diff < 60 * 60 * 1000) return `${Math.max(1, Math.round(diff / 60000))} 分钟前`;
  // 今天内：不足 6 小时用「小时+分钟」，其余仍用整点小时
  if (diff < 6 * 3600 * 1000) {
    const h = Math.floor(diff / 3600000);
    const m = Math.floor((diff % 3600000) / 60000);
    if (h <= 0) return `${Math.max(1, m)} 分钟前`;
    if (m <= 0) return `${h} 小时前`;
    return `${h} 小时 ${m} 分前`;
  }
  if (diff < 24 * 3600 * 1000) return `${Math.round(diff / 3600000)} 小时前`;
  if (diff < 48 * 3600 * 1000) return '昨天';
  const d = new Date(ts);
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
  }
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

function startOfDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function dayKey(ts) {
  return startOfDay(ts);
}

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function dayLabel(ts) {
  const today = startOfDay(Date.now());
  const day = startOfDay(ts);
  const d = new Date(ts);
  const sub = `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 · ${WEEK[d.getDay()]}`;
  if (day === today) return { label: '今天', sub };
  if (day === today - 86400000) return { label: '昨天', sub };
  return { label: `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`, sub: WEEK[d.getDay()] };
}

/** HH:mm:ss（等宽数字友好） */
function fmtHms(ts) {
  const d = new Date(ts || Date.now());
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 完整绝对时间：YYYY-MM-DD HH:mm:ss，供 title / 状态悬停 */
function fmtAbs(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${fmtHms(d)}`;
}

/**
 * 「更新于」可见文案：今天只写时分秒；同年跨日带月日；跨年带完整日期。
 */
function fmtUpdated(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '—';
  const time = fmtHms(d);
  const today = startOfDay(Date.now());
  const day = startOfDay(ts);
  if (day === today) return time;
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${time}`;
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${time}`;
}

function fmtNum(n, decimals = 2) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  const fixed = Number(n).toFixed(decimals);
  const [int, dec] = fixed.split('.');
  const withSep = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return dec ? `${withSep}.${dec}` : withSep;
}

function pct(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
}

function toast(message, ms = 2400) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => {
    el.hidden = true;
  }, ms);
}

function deepMergeLocal(base, patch) {
  if (!base || typeof base !== 'object' || Array.isArray(base)) return patch;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])
      ? deepMergeLocal(base[k], v)
      : v;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 演示数据（浏览器里直接打开 index.html 时使用，也用于截图核对）        */
/* ------------------------------------------------------------------ */

function demoBootstrap() {
  const now = Date.now();
  const M = 60 * 1000;
  const H = 60 * M;
  const clockAt = (offsetSec) => {
    const d = new Date(now - offsetSec * 1000);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  };
  const todayStr = (() => {
    const d = new Date(now);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  })();

  const SRC = {
    qbitai: { name: '量子位', accent: '#7aa2ff' },
    hackernews: { name: 'Hacker News', accent: '#ff8a5c' },
    weibo: { name: '微博热搜', accent: '#ff7a90' },
    jin10: { name: '金十快讯', accent: '#e0b25f' },
    kr36: { name: '36氪', accent: '#5ad1b0' },
    sspai: { name: '少数派', accent: '#f0c46a' },
  };

  const rows = [
    ['qbitai', ['ai'], 6 * M, '阿里发布 Qwen4 系列：首个原生多模态 Agent 模型登顶开源榜', '新模型在 SWE-bench Verified 与 OSWorld 两项基准上同时超过闭源旗舰，权重已开源，支持 256K 上下文。'],
    ['qbitai', ['ai'], 38 * M, '开源推理引擎发布新版：单卡 128K 上下文', '官方称通过稀疏注意力与 KV 量化把显存占用降了一半以上，代码以宽松协议开放。'],
    ['jin10', ['gold'], 12 * M, '现货黄金短线走低 12 美元，现报 3645.21 美元/盎司', '美元指数同步走高至 107.8，市场等待美联储 12 月议息会议纪要。'],
    ['hackernews', ['ai'], 41 * M, 'Show HN: A local-first RSS reader that syncs over Tailscale', 'No cloud, no account. SQLite on every device, CRDT merge over a private tailnet.'],
    ['qbitai', ['ai'], 1.4 * H, 'OpenAI 推出 GPT-5.5 Turbo，长时记忆成为默认能力', '新版本把上下文窗口扩到 1M，并允许用户查看与删除模型持有的长期记忆条目。'],
    ['weibo', ['ai'], 1.6 * H, '多地气温断崖式下降', '中央气象台发布寒潮蓝色预警，北方多地单日降温超过 12℃。'],
    ['jin10', ['gold'], 1.8 * H, '美国 11 月 Markit 制造业 PMI 初值 51.8，好于预期', '数据公布后金价短线回落，市场对 12 月降息的押注降至 42%。'],
    ['qbitai', ['ai'], 2.5 * H, '谷歌 Gemini 3.5 接入 Android 系统层，可跨应用执行任务', '用户可用自然语言让手机完成订票、改签与截图整理，谷歌称所有操作都在端侧沙箱中确认。'],
    ['hackernews', ['ai'], 3.2 * H, 'The hidden cost of vector databases at scale', 'Recall drops faster than the bill rises. We benchmarked 6 engines at 50M vectors on the same hardware.'],
    ['jin10', ['gold'], 3.6 * H, '美联储 12 月降息预期降温至 42%，美元指数走高', 'CME FedWatch 显示，按兵不动概率升至 58%，金价承压但 ETF 持仓保持稳定。'],
    ['weibo', ['ai'], 4 * H, 'iPhone 18 首批体验', '影像与续航被讨论最多，“沙漠钛”配色登上热搜第二。'],
    ['hackernews', ['ai'], 5.4 * H, 'Why we moved our inference stack from Kubernetes to bare metal', 'We cut p99 latency by 41% and the monthly bill by half. Here is the migration playbook.'],
    ['jin10', ['gold'], 6.1 * H, '上海黄金交易所：黄金 T+D 夜盘小幅收跌 0.07%', '成交量较前一交易日减少 11%，白银 T+D 收于 8,742 元/千克。'],
    ['qbitai', ['ai'], 6.8 * H, '国产 GPU 厂商发布训推一体芯片，FP8 算力对标 H100', '配套编译器已适配主流框架，首批样片将在下季度交付超算中心。'],
    ['hackernews', ['ai'], 8.2 * H, 'SQLite is all you need for 90% of side projects', 'A practical look at when a single file beats a managed Postgres instance.'],
    ['jin10', ['gold'], 9 * H, '全球最大黄金 ETF SPDR 持仓减少 2.87 吨', '持仓降至 1,024.6 吨，为近三个月低位，显示机构避险需求温和回落。'],
    ['kr36', ['ai'], 10.4 * H, '具身智能公司「行远机器人」完成 6 亿元 B 轮融资', '本轮由产业基金领投，资金将用于双臂人形机器人的量产线与数据采集工厂。'],
    ['sspai', ['ai'], 12.8 * H, '一份写给普通人的本地大模型入门清单', '从显存估算到量化格式，把常见坑一次讲清楚。'],
    ['weibo', ['ai'], 13.5 * H, '国产大模型集体降价', '多家厂商宣布推理 API 价格下调，部分模型价格已降至去年的十分之一。'],
    ['qbitai', ['ai'], 27.2 * H, 'AI 编程助手进入“代理”阶段：从补全到接管整个任务', '多家厂商展示能在终端中自主完成需求、编码、测试与提交的代理工作流。'],
    ['jin10', ['gold'], 28.6 * H, '金价本周累计上涨 1.2%，连续第三周收阳', '地缘风险与央行购金需求构成支撑，技术面关注 3,680 美元阻力位。'],
  ];

  const TOPIC_NAMES = {
    ai: 'AI 前沿',
    gold: '金价',
    hot: '全网热榜',
  };

  rows.push(
    ['weibo', ['hot'], 18 * M, '冷空气今夜抵达，多地气温创新低', '中央气象台继续发布寒潮蓝色预警。'],
    ['weibo', ['hot'], 46 * M, '2026 年度十大科技突破揭晓', '基因编辑与固态电池入选，AI 相关成果占据三席。'],
    ['weibo', ['hot'], 1.1 * H, '春运车票预售进入高峰', '12306 提示热门线路排队较长，建议错峰购票。'],
    ['weibo', ['hot'], 1.9 * H, '国产游戏破纪录登顶畅销榜', '首发三日流水刷新平台纪录，制作组凌晨发感谢信。'],
    ['weibo', ['hot'], 3.3 * H, '多家航司宣布燃油附加费调整', '国内航线成人旅客征收标准下调，12 月起执行。'],
    ['weibo', ['hot'], 5.7 * H, '全国多地开启冰雪季文旅活动', '滑雪场与温泉景区预订量同比上升。'],
    ['weibo', ['hot'], 8.4 * H, '短剧出海收入再创新高', '海外平台分成模式成为从业者讨论焦点。'],
    ['weibo', ['hot'], 12 * H, '新能源汽车月度销量公布', '插混车型增速继续快于纯电，出口占比提升。']
  );

  const items = rows.map(([sid, topics, ago, title, summary], i) => ({
    id: `demo-${i}`,
    title,
    url: 'https://example.com/',
    summary,
    ts: now - ago,
    sourceId: sid,
    sourceName: SRC[sid].name,
    accent: SRC[sid].accent,
    topics,
    isNew: ago < 45 * M,
  }));

  const series = [];
  const seeded = (n) => {
    const x = Math.sin(n * 12.9898) * 43758.5453;
    return x - Math.floor(x);
  };
  const baseAu = 768;
  for (let i = 0; i < 90; i += 1) {
    const drift = i * 0.22;
    const wave = Math.sin(i / 3.1) * 6.2 + (seeded(i) - 0.5) * 8.4;
    const close = baseAu + drift + wave;
    const d = new Date(now - (89 - i) * 86400000);
    series.push({
      date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
      close: Number(close.toFixed(2)),
      high: Number((close + 3.2 + seeded(i + 7) * 2.4).toFixed(2)),
      low: Number((close - 3.2 - seeded(i + 3) * 2.4).toFixed(2)),
    });
  }
  series[series.length - 1].close = 757.4;

  const quotes = [
    {
      key: 'nf_AU0', name: '沪金主力', unit: '元/克', decimals: 2, chart: 'AU0', chartMarket: 'inner', accent: '#d9a94e',
      pageUrl: 'https://finance.sina.com.cn/futures/quotes/AU0.shtml',
      last: 757.4, prevClose: 787.24, open: 784.6, high: 785.0, low: 756.56,
      time: clockAt(0), date: todayStr, change: -29.84, changePct: -3.79,
    },
    {
      key: 'hf_GC', name: '纽约金', unit: 'USD/oz', decimals: 2, chart: 'GC', chartMarket: 'global', accent: '#e0b25f',
      pageUrl: 'https://finance.sina.com.cn/futures/quotes/GC.shtml',
      last: 3645.21, prevClose: 3681.7, open: 3679.4, high: 3683.2, low: 3639.5,
      time: clockAt(0), date: todayStr, change: -36.49, changePct: -0.99,
    },
    {
      key: 'hf_XAU', name: '伦敦金', unit: 'USD/oz', decimals: 2, chart: 'XAU', chartMarket: 'global', accent: '#e6c07a',
      pageUrl: 'https://finance.sina.com.cn/futures/quotes/XAU.shtml',
      last: 3632.4, prevClose: 3668.1, open: 3665.0, high: 3670.4, low: 3627.9,
      time: clockAt(0), date: todayStr, change: -35.7, changePct: -0.97,
    },
    {
      key: 'gds_AUTD', name: '黄金 T+D', unit: '元/克', decimals: 2, accent: '#d8a94f',
      pageUrl: 'https://finance.sina.com.cn/futures/quotes/AUTD.shtml',
      last: 756.8, prevClose: 777.21, open: 780.85, high: 783.0, low: 754.59,
      time: clockAt(6), date: todayStr, change: -20.41, changePct: -2.63,
    },
    {
      key: 'hf_SI', name: '纽约银', unit: 'USD/oz', decimals: 3, chart: 'SI', chartMarket: 'global', accent: '#a9b4c6',
      pageUrl: 'https://finance.sina.com.cn/futures/quotes/SI.shtml',
      last: 42.375, prevClose: 43.71, open: 43.6, high: 43.72, low: 42.19,
      time: clockAt(2), date: todayStr, change: -1.335, changePct: -3.05,
    },
    {
      key: 'gds_AGTD', name: '白银 T+D', unit: '元/千克', decimals: 0, accent: '#93a0b4',
      pageUrl: 'https://finance.sina.com.cn/futures/quotes/AGTD.shtml',
      last: 9573, prevClose: 9678, open: 9660, high: 9682, low: 9540,
      time: clockAt(6), date: todayStr, change: -105, changePct: -1.08,
    },
    {
      key: 'gb_nvda', name: '英伟达', unit: 'USD', decimals: 2, accent: '#76b900', layout: 'gb',
      pageUrl: 'https://stock.finance.sina.com.cn/usstock/quotes/NVDA.html',
      last: 155.38, prevClose: 165.05, open: 159.1, high: 159.92, low: 150.5,
      time: clockAt(0), date: todayStr, change: -9.67, changePct: -5.86,
    },
    {
      key: 'gb_aapl', name: '苹果', unit: 'USD', decimals: 2, accent: '#9aa3ad', layout: 'gb',
      pageUrl: 'https://stock.finance.sina.com.cn/usstock/quotes/AAPL.html',
      last: 354.07, prevClose: 349.08, open: 348.06, high: 354.4, low: 345.88,
      time: clockAt(0), date: todayStr, change: 4.99, changePct: 1.43,
    },
    {
      key: 'gb_tsla', name: '特斯拉', unit: 'USD', decimals: 2, accent: '#e82127', layout: 'gb',
      pageUrl: 'https://stock.finance.sina.com.cn/usstock/quotes/TSLA.html',
      last: 384.68, prevClose: 385.46, open: 383.77, high: 390.09, low: 375.5,
      time: clockAt(0), date: todayStr, change: -0.78, changePct: -0.2,
    },
    {
      key: 'sh000300', name: '沪深300', unit: '点', decimals: 2, accent: '#f0a060', layout: 'cn',
      chart: 'sh000300', chartMarket: 'cn',
      pageUrl: 'https://finance.sina.com.cn/realstock/company/sh000300/nc.shtml',
      last: 3898.24, prevClose: 3963.82, open: 3929.84, high: 3937.33, low: 3886.92,
      time: '15:35:39', date: todayStr, change: -65.59, changePct: -1.65,
    },
    {
      key: 'hf_BTC', name: '比特币', unit: 'USD', decimals: 1, accent: '#f2a900',
      chart: 'BTC', chartMarket: 'global',
      pageUrl: 'https://finance.sina.com.cn/futures/quotes/BTC.shtml',
      last: 58729.2, prevClose: 59855, open: 60175, high: 60175, low: 58520,
      time: clockAt(0), date: todayStr, change: -1125.9, changePct: -1.88,
    },
  ];

  const health = [
    { id: 'qbitai', name: '量子位', ok: true, ms: 118, count: 10, error: null },
    { id: 'hackernews', name: 'Hacker News', ok: true, ms: 1902, count: 19, error: null },
    { id: 'weibo', name: '微博热搜', ok: true, ms: 2711, count: 51, error: null },
    { id: 'jin10', name: '金十快讯', ok: true, ms: 2402, count: 16, error: null },
  ];

  const config = {
    topics: [
      { id: 'ai', name: TOPIC_NAMES.ai, accent: '#7aa2ff', sources: ['qbitai', 'hackernews'], enabled: true },
      { id: 'piano', name: TOPIC_NAMES.piano, accent: '#a78bfa', sources: ['arxivPiano'], enabled: true },
      { id: 'gold', name: TOPIC_NAMES.gold, accent: '#e0b25f', sources: ['jin10'], enabled: true },
      { id: 'shtech', name: TOPIC_NAMES.shtech, accent: '#6fd3c0', sources: ['shtech'], enabled: true },
      { id: 'ysu', name: TOPIC_NAMES.ysu, accent: '#6fa8ff', sources: ['ysu'], enabled: true },
      { id: 'buaa', name: TOPIC_NAMES.buaa, accent: '#8fb4ff', sources: ['buaa'], enabled: true },
      { id: 'lit', name: TOPIC_NAMES.lit, accent: '#7fd1a8', sources: ['lit'], enabled: true },
      { id: 'startup', name: TOPIC_NAMES.startup, accent: '#ffb15c', sources: ['kr36flash', 'cyzone', 'ifanr'], enabled: true },
      { id: 'hot', name: TOPIC_NAMES.hot, accent: '#ff7a90', sources: ['weibo'], enabled: true },
    ],
    customFeeds: [],
    quotes: [
      'nf_AU0',
      'hf_GC',
      'hf_XAU',
      'gds_AUTD',
      'hf_SI',
      'gds_AGTD',
      'gb_nvda',
      'gb_aapl',
      'gb_tsla',
      'sh000300',
      'hf_BTC',
    ],
    customQuotes: [],
    primaryQuote: 'nf_AU0',
    moverPctThreshold: 3,
    theme: 'dark',
    refreshMinutes: 5,
    quoteSeconds: 60,
    layer: 'desktop',
    opacity: 1,
    autoTranslate: true,
    showOriginal: false,
    weatherCity: '北京',
    weatherProvince: '河南',
    weatherLat: 34.67,
    weatherLon: 112.45,
    weatherMinutes: 45,
    qweatherKey: '',
    window: { width: 1120, height: 740 },
  };

  const catalog = {
    qbitai: { id: 'qbitai', name: '量子位', accent: '#7aa2ff', note: '中文 AI 媒体' },
    jiqizhixin: { id: 'jiqizhixin', name: '机器之心', accent: '#7aa2ff', note: '中文 AI 媒体', disabled: true },
    hackernews: { id: 'hackernews', name: 'Hacker News', accent: '#ff8a5c', note: '海外技术社区' },
    hnAI: { id: 'hnAI', name: 'HN · AI', accent: '#ff6600', note: 'Hacker News AI / LLM' },
    verge: { id: 'verge', name: 'The Verge', accent: '#8b5cf6', note: '海外科技' },
    techcrunch: { id: 'techcrunch', name: 'TechCrunch', accent: '#0a9b4a', note: '海外创业科技' },
    wired: { id: 'wired', name: 'WIRED', accent: '#111111', note: '科技文化' },
    arstechnica: { id: 'arstechnica', name: 'Ars Technica', accent: '#ff4e00', note: '科技硬核' },
    mittr: { id: 'mittr', name: 'MIT Technology Review', accent: '#e31c25', note: '前沿科技' },
    bbcWorld: { id: 'bbcWorld', name: 'BBC · World', accent: '#bb1919', note: '国际要闻' },
    reutersWorld: { id: 'reutersWorld', name: 'Reuters · World', accent: '#ff8000', note: '国际要闻' },
    nature: { id: 'nature', name: 'Nature', accent: '#000000', note: '《自然》期刊' },
    kr36: { id: 'kr36', name: '36氪', accent: '#5ad1b0', note: '商业科技' },
    sspai: { id: 'sspai', name: '少数派', accent: '#f0c46a', note: '数字生活' },
    weibo: { id: 'weibo', name: '微博热搜', accent: '#ff7a90', note: '全网热度' },
    jin10: { id: 'jin10', name: '金十快讯', accent: '#e0b25f', note: '宏观与贵金属快讯' },
    kr36flash: { id: 'kr36flash', name: '36氪快讯', accent: '#5ad1b0', note: '商业与融资快讯' },
    cyzone: { id: 'cyzone', name: '创业邦', accent: '#ffb15c', note: '创业投资媒体' },
    ifanr: { id: 'ifanr', name: '爱范儿', accent: '#69c9ff', note: '科技产品与创业' },
  };

  const quotesMeta = Object.fromEntries(quotes.map((q) => [q.key, { ...q }]));
  return {
    config,
    catalog,
    quotesMeta,
    weather: { provider: 'demo', city: '示例城市', temp: 9, text: '霾', updatedAt: now },
    payload: {
      kind: 'full',
      items,
      quotes,
      series,
      seriesKey: 'nf_AU0',
      seriesSymbol: 'AU0',
      health,
      updatedAt: now,
      offline: false,
    },
    meta: { version: '0.1.0', platform: 'win32', layer: 'desktop', embedded: false, demo: true, dataDir: 'F:\\commercial\\News\\data', desktopAvailable: true },
  };
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

async function boot() {
  // 时钟先跑：init / 首屏渲染失败也不要停在 --:--:--
  startTimers();

  let data;
  try {
    if (api) data = await api.init();
    else data = demoBootstrap();
  } catch (err) {
    console.error('[renderer] init 失败，切换到演示数据', err);
    data = demoBootstrap();
    toast('连接主进程失败，已进入演示模式');
  }

  try {
    state.config = data.config;
    state.catalog = data.catalog || {};
    state.quotesMeta = data.quotesMeta || {};
    state.meta = data.meta || {};
    state.demo = Boolean(state.meta.demo) || !api;
    state.layer = state.meta.layer || state.config.layer || 'desktop';
    state.embedded = Boolean(state.meta.embedded);
    if (data.weather) state.weather = data.weather;
    applyPayload(data.payload || {});

    document.body.classList.toggle('embedded', state.embedded);
    document.body.classList.toggle('demo', state.demo);
    applyTheme(state.config.theme);

    renderAll();
    try {
      renderWeather();
    } catch (weatherErr) {
      console.warn('[renderer] 天气首屏渲染失败，已跳过', weatherErr);
    }
    $('#dailyRefresh')?.addEventListener('click', async () => {
    const btn = $('#dailyRefresh');
    if (!btn || btn.classList.contains('spinning')) return;
    if (!api) {
      toast('演示模式：此处会换一句新文案');
      return;
    }
    btn.classList.add('spinning');
    try {
      await api.nextDaily();
    } catch (err) {
      toast('换一句失败，稍后再试', 2200);
    } finally {
      window.setTimeout(() => btn.classList.remove('spinning'), 600);
    }
  });

  if (api) wireBridge();
    else if (state.weather) {
      try {
        renderWeather();
      } catch {
        /* ignore */
      }
    }

    const vt = $('#versionBtn');
    if (vt) vt.textContent = `v${state.meta.version || '0.1.0'}`;

    if (state.demo) {
      setTimeout(() => toast('演示模式：数据为示例内容，真实数据请用 npm start 启动'), 500);
    }

    // 启动时：空源先走高置信内置补源，再对仍空的关注点异步检索相关 RSS
    setTimeout(async () => {
      const migrated = state.meta?.autoFilledTopics || [];
      const cleared = state.meta?.clearedFakeTopics || [];
      if (cleared.length) {
        toast(
          `已清除 ${cleared.map((n) => `「${n}」`).join('、')} 的无关推荐源。请添加与关注点相关的自定义 RSS`
        );
      }
      if (migrated.length) {
        toast(`已按名称为 ${migrated.map((n) => `「${n}」`).join('、')} 自动勾选匹配数据源，可在设置里改`);
      }
      await ensureBareTopicsFilled({ toastNames: migrated.length || cleared.length ? null : 'auto', silentIfNone: true });
      await discoverBareTopics({ silentIfNone: true });
    }, 400);
  } catch (err) {
    console.error('[renderer] 首屏渲染失败', err);
    toast('界面初始化异常，请查看控制台');
  }
}

function applyPayload(payload) {
  if (!payload) return;
  const hasSeries = Object.prototype.hasOwnProperty.call(payload, 'series');
  state.payload = {
    ...state.payload,
    ...payload,
    items: payload.items || state.payload.items || [],
    quotes: payload.quotes && payload.quotes.length ? payload.quotes : state.payload.quotes || [],
    // 允许显式空数组（切到无日 K 品种 / 量级错配清空），不要被旧系列粘住
    series: hasSeries ? payload.series || [] : state.payload.series || [],
    health: payload.health && payload.health.length ? payload.health : state.payload.health || [],
    updatedAt: payload.updatedAt || state.payload.updatedAt,
  };
  if (Object.prototype.hasOwnProperty.call(payload, 'seriesKey')) {
    state.payload.seriesKey = payload.seriesKey;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'seriesSymbol')) {
    state.payload.seriesSymbol = payload.seriesSymbol;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'noChart')) {
    state.gold.noChart = Boolean(payload.noChart);
  }
}

function wireBridge() {
  api.onUpdate((payload) => {
    if (!payload) return;
    if (payload.kind === 'weather') {
      state.weather = payload.weather || state.weather;
      renderWeather();
      if (state.settingsOpen) {
        const statusNote = $('#weatherStatusNote');
        if (statusNote) statusNote.textContent = weatherStatusHint(state.weather);
        const nowNote = $('#weatherNowNote');
        if (nowNote) nowNote.textContent = weatherLineText(state.weather);
      }
      return;
    }
    if (payload.kind === 'daily') {
      state.payload.daily = payload.daily || state.payload.daily;
      renderDailyLine();
      return;
    }
    if (payload.kind === 'quotes') {
      state.payload.quotes = payload.quotes || state.payload.quotes;
      state.payload.updatedAt = payload.updatedAt || Date.now();
      renderGold();
      if (state.quotesOpen) renderQuoteModal();
      renderStatus();
      return;
    }
    if (payload.kind === 'quotesMeta') {
      state.quotesMeta = payload.quotesMeta || state.quotesMeta;
      if (state.settingsOpen) renderDrawer();
      return;
    }
    if (payload.kind === 'series') {
      applyPayload(payload);
      state.gold.scrubIndex = null;
      renderGold();
      if (state.quotesOpen) renderQuoteModal();
      return;
    }
    const keep = $('#stream').scrollTop;
    applyPayload(payload);
    renderAll();
    $('#stream').scrollTop = keep;
  });

  api.onStatus((status) => {
    if (!status) return;
    const wasRefreshing = state.refreshing;
    state.refreshing = Boolean(status.refreshing);
    const icon = $('[data-act="refresh"]');
    if (icon) icon.classList.toggle('spinning', state.refreshing || status.translating);
    if (status.error) toast(`刷新失败：${status.error}`, 3600);
    if (status.translating && status.translateDone === 1) toast('正在翻译英文条目…', 1800);
    if (!status.translating && status.translateDone > 0) {
      toast(`已翻译 ${status.translateDone} 条`, 2000);
    }
    renderStatus();
    // 刷新结束后重算一次顶栏计数：新条目可能带来新关注点的内容，
    // 只靠 initial render 会停在启动时那份缓存的旧计数上（曾出现关注点显示 0 条）。
    if (wasRefreshing && !state.refreshing) renderTopics({ movePill: false });
    if (wasRefreshing !== state.refreshing) {
      const view = resolveStreamView();
      updateStreamBanner(view);
      updateEmptyState(view);
      if (view.fallback || !view.items.length) renderStream({ animate: false });
    }
    if (!status.refreshing && typeof status.ok === 'number') {
      const bad = status.total - status.ok;
      if (status.total && bad > 0) toast(`${status.ok}/${status.total} 个数据源正常${bad ? `，${bad} 个失败` : ''}`, 2600);
    }
  });

  api.onLayer((info) => {
    if (!info) return;
    state.layer = info.layer || state.layer;
    state.embedded = Boolean(info.embedded);
    document.body.classList.toggle('embedded', state.embedded);
    renderStatus();
    if (info.layer === 'desktop' && info.embedded === false && info.reason) {
      toast(`无法贴进桌面层（${info.reason}），已退回置底模式`, 4200);
    }
  });

  api.onCommand((cmd) => {
    if (!cmd) return;
    if (cmd === 'settings' || cmd.type === 'settings') openDrawer();
    if (cmd === 'refresh' || cmd.type === 'refresh') triggerRefresh();
    if (cmd.type === 'toast' && cmd.message) toast(String(cmd.message), 2600);
  });
}

/* ------------------------------------------------------------------ */
/* 定时器                                                              */
/* ------------------------------------------------------------------ */

function startTimers() {
  updateClock();
  scheduleDailyLineRollover();
  // 可见时 1s 刷新时钟；隐藏时降到 30s，减轻后台 wake
  let clockTimer = setInterval(updateClock, 1000);
  document.addEventListener('visibilitychange', () => {
    clearInterval(clockTimer);
    clockTimer = setInterval(updateClock, document.hidden ? 30000 : 1000);
    if (!document.hidden) {
      updateClock();
      maybeRefreshDailyLineForNewDay();
      scheduleDailyLineRollover();
    }
  });
  setInterval(refreshRelativeTimes, 30000);
  setInterval(() => {
    // 「NEW」标记过久后自动褪去，避免整晚都亮着
    if (document.hidden) return;
    if (state.payload.items.some((it) => it.isNew && Date.now() - it.ts > 2 * 3600 * 1000)) renderStream({ animate: false });
  }, 120000);
}

function updateClock() {
  const now = new Date();
  const timeEl = $('#clockTime');
  const dateEl = $('#clockDate');
  const lunarEl = $('#clockLunar');
  if (timeEl) timeEl.textContent = fmtHms(now);
  if (dateEl) {
    dateEl.textContent = `${now.getFullYear()} 年 ${now.getMonth() + 1} 月 ${now.getDate()} 日 · ${WEEK[now.getDay()]}`;
  }
  maybeRefreshDailyLineForNewDay();
  if (!lunarEl) return;
  try {
    const lunarApi = globalThis.DeskBriefLunar;
    if (lunarApi?.formatLunarLine) {
      const line = lunarApi.formatLunarLine(now) || {};
      lunarEl.textContent = line.text || '';
      lunarEl.title = line.text || '农历与节气';
    } else {
      lunarEl.textContent = '';
    }
  } catch (err) {
    lunarEl.textContent = '';
    if (!updateClock._lunarWarned) {
      updateClock._lunarWarned = true;
      console.warn('[renderer] 农历推算失败，已跳过', err);
    }
  }
}

function weatherLineText(w) {
  if (!w) return '天气 —';
  const city = w.city || state.config?.weatherCity || '北京';
  if (w.temp == null || w.degraded) return `${city} · ${w.text || '暂无天气'}`;
  return `${city} ${Math.round(w.temp)}° ${w.text || ''}`.trim();
}

function weatherStatusHint(w) {
  if (!w) return '尚未拉取';
  const when = w.updatedAt ? relTime(w.updatedAt) : '';
  const src = w.provider ? `来源 ${w.provider}` : '降级';
  if (w.error) return `${src} · ${w.error}${when ? ` · ${when}` : ''}`;
  return `${src}${when ? ` · 更新于 ${when}` : ''}`;
}

function renderWeather() {
  const chip = $('#weatherChip');
  const text = $('#weatherText');
  if (!text) return;
  const line = weatherLineText(state.weather);
  text.textContent = line;
  if (chip) {
    chip.classList.toggle('is-degraded', Boolean(state.weather?.degraded || state.weather?.temp == null));
    chip.title = state.weather?.error
      ? `${line}（${state.weather.error}）· 点击打开设置改城市`
      : `${line} · 点击打开设置改城市`;
  }
}

function renderWeatherSuggest(matches) {
  const box = $('#weatherSuggest');
  if (!box) return;
  if (!matches?.length) {
    box.innerHTML = '';
    return;
  }
  box.innerHTML = matches
    .map(
      (m) =>
        `<button type="button" class="chip on" data-type="weather-pick" data-city="${esc(m.city)}" data-province="${esc(m.province || '')}">${esc(m.label || m.city)}</button>`
    )
    .join('');
}

async function searchWeatherCitiesFromForm() {
  const q = $('#weatherCityInput')?.value.trim();
  if (!q) return toast('先输入城市名');
  if (!api?.searchWeatherCities) {
    renderWeatherSuggest([{ city: q, province: '', label: q }]);
    return toast('演示模式：点「应用」即可写入本地配置');
  }
  try {
    const res = await api.searchWeatherCities(q);
    if (!res?.ok) return toast(res?.error || '搜索失败');
    if (!res.matches?.length) return toast('没有匹配城市，可直接点「应用」按名称拉取');
    renderWeatherSuggest(res.matches);
  } catch (err) {
    toast(`搜索失败：${err.message}`);
  }
}

async function applyWeatherCityFromForm() {
  const q = $('#weatherCityInput')?.value.trim();
  if (!q) return toast('先输入城市名');
  await applyWeatherCity(q);
}

async function applyWeatherCity(query, province) {
  if (!query) return;
  // 带省名时交给解析，避免重名城市落错
  const lookup = province ? `${province}${query}` : query;
  if (!api?.setWeatherCity) {
    const isDefaultCity = /北京/.test(query) && (!province || province === '北京');
    state.config = deepMergeLocal(state.config, {
      weatherCity: isDefaultCity ? '北京' : query,
      weatherProvince: isLuoyang ? '河南' : province || state.config.weatherProvince || '',
      weatherLat: isLuoyang ? 34.67 : null,
      weatherLon: isLuoyang ? 112.45 : null,
    });
    state.weather = {
      provider: 'demo',
      city: state.config.weatherCity,
      temp: 9,
      text: '多云',
      updatedAt: Date.now(),
    };
    renderWeather();
    if (state.settingsOpen) renderDrawer();
    toast(`演示模式：已切换到「${state.config.weatherCity}」`);
    return;
  }
  try {
    const res = await api.setWeatherCity(lookup);
    if (!res?.ok) return toast(res?.error || '设置城市失败');
    if (res.config) state.config = res.config;
    if (province && res.config?.weatherProvince !== province) {
      state.config = await api.saveConfig({ weatherProvince: province });
    }
    if (res.weather) state.weather = res.weather;
    renderWeather();
    renderWeatherSuggest(res.matches || []);
    if (state.settingsOpen) renderDrawer();
    toast(`天气城市已设为「${state.config.weatherCity || query}」`);
  } catch (err) {
    toast(`设置失败：${err.message}`);
  }
}

async function refreshWeatherNow() {
  if (!api?.fetchWeather) {
    renderWeather();
    return toast('演示模式：示例天气已显示');
  }
  try {
    const w = await api.fetchWeather();
    if (w) state.weather = w;
    renderWeather();
    const note = $('#weatherStatusNote');
    if (note) note.textContent = weatherStatusHint(state.weather);
    toast(state.weather?.degraded ? '天气暂不可用' : `已更新 ${weatherLineText(state.weather)}`);
  } catch (err) {
    toast(`天气刷新失败：${err.message}`);
  }
}

function refreshRelativeTimes() {
  $$('.item').forEach((el) => {
    const ts = Number(el.dataset.ts);
    const span = el.querySelector('.meta-time');
    if (span && ts) {
      span.textContent = relTime(ts);
      span.title = fmtAbs(ts);
    }
  });
  renderStatus();
}

/* ------------------------------------------------------------------ */
/* 渲染：关注点 & 列表                                                  */
/* ------------------------------------------------------------------ */

function topicsForTabs() {
  const tabs = [{ id: 'all', name: '关注流', accent: '#d9b26a' }];
  for (const t of state.config?.topics || []) {
    if (t.enabled === false) continue;
    tabs.push({ id: t.id, name: t.name, accent: t.accent || '#7aa2ff' });
  }
  return tabs;
}

/**
 * 「关注流」节奏控制：每个来源最多占 7 个位置（金十快讯这类线报一次能刷十几条，
 * 不限流首屏就只剩它；完整条目仍在各自的关注点标签页里）。
 * 保留下来的条目继续按时间倒序，不插排、不跳时间。
 */
function composeStream(items, perSource = 7) {
  const sorted = items.slice().sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const used = new Map();
  const keep = [];
  for (const it of sorted) {
    const key = it.sourceId || 'other';
    const n = used.get(key) || 0;
    if (n >= perSource) continue;
    used.set(key, n + 1);
    keep.push(it);
  }
  return keep;
}

/** 关注点是否「有源且可参与聚合」（空源 / 未启用不进关注流） */
function topicIsFeedable(topic) {
  return Boolean(topic && topic.enabled !== false && (topic.sources || []).length);
}

function topicAllowsFeedItem(topic, item) {
  if (!topic || !item) return false;
  if (typeof globalThis.DeskBriefSuggest?.topicAllowsItem === 'function') {
    return globalThis.DeskBriefSuggest.topicAllowsItem(topic, item);
  }
  if (
    typeof globalThis.DeskBriefSuggest?.isExamTopicName === 'function' &&
    globalThis.DeskBriefSuggest.isExamTopicName(topic.name) &&
    typeof globalThis.DeskBriefSuggest?.examTopicAllowsItem === 'function'
  ) {
    return globalThis.DeskBriefSuggest.examTopicAllowsItem(item);
  }
  return true;
}

function itemsOf(topicId) {
  const items = state.payload.items || [];
  const allTopics = state.config?.topics || [];
  // 「关注流」只聚合有源且语义有效的关注点；热榜单独一栏
  if (topicId === 'all') {
    const feedable = new Map(
      allTopics.filter((t) => topicIsFeedable(t) && t.id !== 'hot').map((t) => [t.id, t])
    );
    return composeStream(
      items.filter((it) => {
        // 无发布时间的内容（书目 / 无 pubDate 的镜像）不进时间流
        if (!it.ts || it.dateless) return false;
        if (it.sourceId === 'weibo') return false;
        const topics = it.topics || [];
        if (topics.includes('hot')) return false;
        return topics.some((tid) => {
          const topic = feedable.get(tid);
          if (!topic) return false;
          if (topic.sources?.length && it.sourceId && !topic.sources.includes(it.sourceId)) return false;
          return topicAllowsFeedItem(topic, it);
        });
      })
    );
  }
  const topic = allTopics.find((t) => t.id === topicId);
  const allowed = new Set(topic?.sources || []);
  return items.filter((it) => {
    if (!(it.topics || []).includes(topicId)) return false;
    // 防御：条目须同时属于该关注点已勾选的源，避免错配源/脏缓存串台
    if (allowed.size && it.sourceId && !allowed.has(it.sourceId)) return false;
    // 非专用源：标题/摘要须命中关注点关键词（考试类 / 自定义名等）
    if (topic && !topicAllowsFeedItem(topic, it)) return false;
    return true;
  });
}

function isFresh(it) {
  // 没有真实发布时间的条目永远不算「新」（豆瓣书目、无 pubDate 的镜像）
  if (!it || !it.ts || it.dateless) return false;
  return it.isNew && !state.read.has(it.id);
}

function renderTopics({ movePill = true } = {}) {
  const tabs = topicsForTabs();
  if (!tabs.some((t) => t.id === state.filter)) state.filter = 'all';
  const nav = $('#topics');
  const prevPill = nav.querySelector('.tab-pill');
  const prevLeft = prevPill ? prevPill.style.transform : '';
  const prevWidth = prevPill ? prevPill.style.width : '';

  nav.innerHTML = tabs
    .map((t) => {
      const count = itemsOf(t.id).length;
      const on = state.filter === t.id;
      return `<button type="button" class="topic-tab${on ? ' active' : ''}" data-topic="${t.id}" style="--c:${t.accent}" aria-pressed="${on ? 'true' : 'false'}">
        <span class="tab-dot"></span><span>${esc(t.name)}</span><span class="tab-count">${count}</span>
      </button>`;
    })
    .join('');

  // 关注点较多时顶栏可横向滚动，保证当前选中的那个始终可见
  const activeTab = nav.querySelector('.topic-tab.active');
  if (activeTab?.scrollIntoView) {
    activeTab.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
      behavior: movePill && !prefersReducedMotion() ? 'smooth' : 'auto',
    });
  }

  // 重建后先瞬移胶囊到旧位，再过渡到新位；多等一帧确保 scrollIntoView 布局已稳定
  const pillOpts = {
    instant: !movePill || !prevLeft,
    from: movePill && prevLeft && prevWidth ? { transform: prevLeft, width: prevWidth } : null,
  };
  syncTabPill(pillOpts);
  requestAnimationFrame(() => {
    syncTabPill({ instant: !movePill, from: null });
    updateTopicsScrollHints();
  });
}

function syncTabPill({ instant = false, from = null } = {}) {
  const nav = $('#topics');
  if (!nav) return;
  let pill = nav.querySelector('.tab-pill');
  if (!pill) {
    pill = document.createElement('span');
    pill.className = 'tab-pill';
    pill.setAttribute('aria-hidden', 'true');
    nav.insertBefore(pill, nav.firstChild);
  }
  // 以 state.filter 为准，避免 DOM 与状态短暂不一致时胶囊贴错
  const active =
    nav.querySelector(`.topic-tab[data-topic="${cssEscape(state.filter)}"]`) ||
    nav.querySelector('.topic-tab.active');
  if (!active) {
    pill.style.opacity = '0';
    return;
  }
  // 校正 active class，保证视觉与 filter 一致
  nav.querySelectorAll('.topic-tab.active').forEach((el) => {
    if (el !== active) {
      el.classList.remove('active');
      el.setAttribute('aria-pressed', 'false');
    }
  });
  if (!active.classList.contains('active')) {
    active.classList.add('active');
    active.setAttribute('aria-pressed', 'true');
  }

  if (from) {
    pill.classList.add('instant');
    pill.style.width = from.width;
    pill.style.transform = from.transform;
    pill.style.opacity = '1';
    void pill.offsetWidth;
    pill.classList.remove('instant');
  } else if (instant) {
    pill.classList.add('instant');
  }
  pill.style.width = `${active.offsetWidth}px`;
  pill.style.transform = `translate3d(${active.offsetLeft}px, 0, 0)`;
  pill.style.opacity = '1';
  if (instant && !from) {
    requestAnimationFrame(() => pill.classList.remove('instant'));
  }
}

function cssEscape(value) {
  const s = String(value ?? '');
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
  return s.replace(/["\\]/g, '\\$&');
}

function revealStreamFilter() {
  const inner = $('#streamInner');
  if (!inner || prefersMinimalTravel()) return;
  inner.classList.remove('filter-reveal');
  void inner.offsetWidth;
  inner.classList.add('filter-reveal');
}

function displayTitle(it) {
  const on = state.config?.autoTranslate !== false;
  if (on && it.titleZh) return it.titleZh;
  return it.titleOrig || it.title || '';
}

function displaySummary(it) {
  const on = state.config?.autoTranslate !== false;
  if (on && (it.titleZh || it.summaryZh)) return it.summaryZh || '';
  return it.summaryOrig != null ? it.summaryOrig : it.summary || '';
}

function itemHTML(it, index, opts = {}) {
  const read = state.read.has(it.id);
  const fresh = isFresh(it);
  const topicNames = (it.topics || [])
    .map((id) => (state.config?.topics || []).find((t) => t.id === id))
    .filter(Boolean);
  // 关注流或无源回退展示时标出来源关注点，方便辨认
  // 关注流里每行都挂同一个关注点标签 = 纯噪声；只在关注点回退到关注流时显示
  const showTopicTag = Boolean(opts.showTopicTag);
  const tag = topicNames[0] && showTopicTag ? `<span class="topic-tag">${esc(topicNames[0].name)}</span>` : '';
  const noDate = Boolean(it.dateless) || !it.ts;
  const timeText = noDate ? '无日期' : relTime(it.ts);
  const timeTitle = noDate ? '该来源不提供发布时间，仅供查阅' : fmtAbs(it.ts);
  const translated = state.config?.autoTranslate !== false && Boolean(it.titleZh);
  const title = displayTitle(it);
  const summary = displaySummary(it);
  const showOrig = translated && state.config?.showOriginal === true && (it.titleOrig || it.title);
  const origBlock = showOrig
    ? `<p class="item-original">${esc(it.titleOrig || it.title)}${it.summaryOrig || it.summary ? ` · ${esc(it.summaryOrig || it.summary)}` : ''}</p>`
    : '';
  return `<article class="item${read ? ' is-read' : ''}${fresh ? ' is-new' : ''}"
      style="--accent:${it.accent || '#d9b26a'};--i:${Math.min(index, 14)}"
      data-id="${esc(it.id)}" data-url="${esc(it.url || '')}" data-ts="${it.ts || 0}">
    <div class="item-body">
      <div class="item-meta">
        <span class="src" style="--c:${it.accent || '#7aa2ff'}">${esc(it.sourceName || '来源')}</span>
        ${tag}
        <span class="item-meta-right">
          ${translated ? '<span class="tr-badge">译</span>' : ''}
          ${fresh ? '<span class="new-badge">NEW</span>' : ''}
          <span class="meta-time${noDate ? ' is-dateless' : ''}" title="${esc(timeTitle)}">${timeText}</span>
        </span>
      </div>
      <h3 class="item-title">${esc(title)}</h3>
      ${summary ? `<p class="item-summary" title="点击展开/收起摘要">${esc(summary)}</p>` : '<p class="item-summary"></p>'}
      ${origBlock}
    </div>
  </article>`;
}

function currentTopic() {
  if (state.filter === 'all') return null;
  return (state.config?.topics || []).find((t) => t.id === state.filter) || null;
}

/**
 * 内容区实际展示：无源 / 当前 tab 无条目时回退「关注流」，顶栏 tab 仍停在原关注点。
 * 不灌假相关源——只换展示内容，配置里的 sources 保持为空。
 */
function resolveStreamView() {
  const topic = currentTopic();
  const own = itemsOf(state.filter);
  if (state.filter === 'all') {
    return { items: own, ownCount: own.length, fallback: false, fallbackKind: null, topic: null };
  }
  const noSources = Boolean(topic && !(topic.sources || []).length);
  if (noSources) {
    return {
      items: itemsOf('all'),
      ownCount: 0,
      fallback: true,
      fallbackKind: 'no-sources',
      topic,
    };
  }
  if (!own.length && !state.refreshing) {
    const all = itemsOf('all');
    if (all.length) {
      return {
        items: all,
        ownCount: 0,
        fallback: true,
        fallbackKind: 'empty-topic',
        topic,
      };
    }
  }
  return { items: own, ownCount: own.length, fallback: false, fallbackKind: null, topic };
}

function updateStreamBanner(view) {
  const banner = $('#streamBanner');
  const text = $('#streamBannerText');
  const btn = $('#streamBannerBtn');
  if (!banner || !text) return;
  // 仅在「回退且下方确有关注流」时用紧凑条；两边都空则走整页 empty
  if (!view.fallback || !view.topic || !(view.items || []).length) {
    banner.hidden = true;
    text.textContent = '';
    return;
  }
  const name = view.topic.name || '此关注点';
  const examTopic =
    typeof globalThis.DeskBriefSuggest?.isExamTopicName === 'function' &&
    globalThis.DeskBriefSuggest.isExamTopicName(name);
  if (view.fallbackKind === 'no-sources') {
    const discovering =
      state.discovering &&
      (state.discovering.topicId === view.topic.id || state.discovering.name === name);
    text.textContent = discovering
      ? `正在为「${name}」查找数据源… · 下方暂显关注流`
      : examTopic
        ? `「${name}」未配置源 · 下方暂显关注流。已尝试检索；请添加考试 / 招生类 RSS，勿挂通识源充数。`
        : `「${name}」未配置源 · 下方暂显关注流。已尝试检索；请添加相关 RSS，系统不会用通识源充数。`;
  } else {
    text.textContent = examTopic
      ? `「${name}」暂无匹配条目 · 下方暂显关注流。可检查关键词过滤，或补充相关 RSS。`
      : `「${name}」暂无相关条目 · 下方暂显关注流。可添加相关 RSS 或稍后再看。`;
  }
  if (btn) btn.textContent = '打开设置';
  banner.hidden = false;
}

function updateEmptyState(view) {
  const empty = $('#empty');
  const wrap = $('#stream');
  const title = $('#emptyTitle');
  const desc = $('#emptyDesc');
  const btn = $('#emptyRefresh');
  if (!empty) return;
  const items = view?.items || [];
  // 有可展示内容（含回退关注流）时不占满主栏
  empty.hidden = items.length > 0;
  if (wrap) wrap.style.display = items.length ? '' : 'none';
  if (items.length) return;

  const topic = view?.topic || currentTopic();
  const noSources = topic && !(topic.sources || []).length;
  const examTopic =
    topic &&
    typeof globalThis.DeskBriefSuggest?.isExamTopicName === 'function' &&
    globalThis.DeskBriefSuggest.isExamTopicName(topic.name);
  const discoveringThis =
    state.discovering &&
    topic &&
    (state.discovering.topicId === topic.id || state.discovering.name === topic.name);
  if (discoveringThis) {
    if (title) title.textContent = `正在为「${topic.name}」查找数据源…`;
    if (desc) desc.textContent = '会检索文学/书评主题包、公开订阅，以及本机模型建议的 RSS；只保留可用且与名称相关的源。';
    if (btn) btn.textContent = '查找中';
    btn && (btn.dataset.mode = 'refresh');
  } else if (noSources) {
    if (title) title.textContent = `未找到与「${topic.name}」匹配的数据源`;
    if (desc) {
      desc.textContent = examTopic
        ? '已尝试检索。请添加考试 / 招生类 RSS，或在设置里按名称检索可用源；空着比灌不相关内容更好。'
        : '已尝试按名称检索相关 RSS/列表源，暂无可用结果。请添加与关注点相关的自定义 RSS；系统不会用少数派/热搜等通识源充数。';
    }
    if (btn) btn.textContent = '打开设置';
    btn && (btn.dataset.mode = 'settings');
  } else if (state.refreshing) {
    if (title) title.textContent = topic ? `正在为「${topic.name}」抓取…` : '正在抓取最新内容…';
    if (desc) desc.textContent = '刚勾选的源会先挂上已有缓存，完整刷新通常几秒内完成。';
    if (btn) btn.textContent = '刷新中';
    btn && (btn.dataset.mode = 'refresh');
  } else if (examTopic && !items.length) {
    if (title) title.textContent = `「${topic.name}」暂无匹配条目`;
    if (desc) {
      desc.textContent =
        '已启用关键词过滤（复试 / 调剂等）。若列表为空，请添加考试 / 招生类自定义 RSS 后刷新。';
    }
    if (btn) btn.textContent = '打开设置';
    btn && (btn.dataset.mode = 'settings');
  } else if (topic && !items.length) {
    if (title) title.textContent = `「${topic.name}」暂无相关条目`;
    if (desc) {
      desc.textContent =
        '非专用源会按标题关键词过滤。若一直为空，请添加与关注点真正相关的自定义 RSS，勿挂通识源充数。';
    }
    if (btn) btn.textContent = '打开设置';
    btn && (btn.dataset.mode = 'settings');
  } else {
    if (title) title.textContent = '暂时没有新的内容';
    if (desc) {
      desc.textContent = topic
        ? `「${topic.name}」已勾选 ${(topic.sources || []).length} 个源，可手动刷新或换一组源试试。`
        : '数据源正在回来的路上，稍等一下，或手动刷新试试。';
    }
    if (btn) btn.textContent = '立即刷新';
    btn && (btn.dataset.mode = 'refresh');
  }
}

function renderStream({ animate = true } = {}) {
  const view = resolveStreamView();
  const items = view.items;
  const countEl = $('#streamCount');
  if (countEl) {
    countEl.textContent = items.length;
    countEl.title = view.fallback
      ? `当前 tab 无专属条目，展示关注流 ${items.length} 条`
      : `当前流 ${items.length} 条`;
  }

  updateStreamBanner(view);
  updateEmptyState(view);

  const inner = $('#streamInner');
  if (!items.length) {
    inner.innerHTML = '';
    updateStreamSub(view);
    return;
  }

  // DOM 上限：数据仍全量在 state，只限制节点数，避免大列表抬高渲染进程内存
  const DOM_CAP = 56;
  const visible = items.slice(0, DOM_CAP);
  const hiddenCount = items.length - visible.length;

  const groups = new Map();
  for (const it of visible) {
    const k = it.ts ? dayKey(it.ts) : 'undated';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  // 无发布时间的内容固定排在最后
  if (groups.has('undated')) {
    const undated = groups.get('undated');
    groups.delete('undated');
    groups.set('undated', undated);
  }

  let index = 0;
  let html = '';
  for (const list of groups.values()) {
    const undated = !list[0].ts;
    const label = undated
      ? { label: '无发布时间', sub: '来源未提供时间，排在最后' }
      : dayLabel(list[0].ts);
    html += `<section class="day-group">
      <div class="day-head">
        <span class="day-label">${label.label}</span>
        <span class="day-sub">${label.sub}</span>
        <span class="day-line"></span>
        <span class="day-sub">${list.length} 条</span>
      </div>`;
    for (const it of list) html += itemHTML(it, animate ? index++ : 0, { showTopicTag: view.fallback });
    html += '</section>';
  }
  if (hiddenCount > 0) {
    html += `<p class="stream-more" style="padding:10px 8px 4px;font-size:11px;color:var(--dim);letter-spacing:.04em">还有 ${hiddenCount} 条较早内容未展开</p>`;
  }
  inner.innerHTML = html;
  updateStreamSub(view);
}

function updateStreamSub(viewOrItems) {
  const view = Array.isArray(viewOrItems) ? { items: viewOrItems, fallback: false } : viewOrItems || resolveStreamView();
  const items = view.items || [];
  const fresh = items.filter(isFresh).length;
  const topicName =
    state.filter === 'all'
      ? '全部关注'
      : (state.config?.topics || []).find((t) => t.id === state.filter)?.name || '';
  const updated = state.payload.updatedAt ? fmtUpdated(state.payload.updatedAt) : '—';
  const parts = [];
  if (view.fallback) {
    parts.push(topicName);
    parts.push('暂显关注流');
  } else {
    parts.push(topicName);
  }
  if (fresh > 0) parts.push(`${fresh} 条新`);
  parts.push(`更新于 ${updated}`);
  if (state.payload.offline) parts.push('离线');
  const sub = $('#streamSub');
  sub.textContent = parts.join(' · ');
  sub.title = state.payload.updatedAt ? `最近同步 ${fmtAbs(state.payload.updatedAt)}` : '';
  renderStreamPulse(view);
}

/* ------------------------------------------------------------------ */
/* 渲染：金价                                                          */
/* ------------------------------------------------------------------ */

function primaryQuoteKey() {
  const key = state.config?.primaryQuote || 'nf_AU0';
  const list = state.payload.quotes || [];
  if (list.some((q) => q.key === key)) return key;
  // 与主进程 PRIMARY_GOLD_KEY 对齐；缺席时回落黄金 T+D，绝不默认纽约金
  if (list.some((q) => q.key === 'nf_AU0')) return 'nf_AU0';
  if (list.some((q) => q.key === 'gds_AUTD')) return 'gds_AUTD';
  return list[0]?.key || 'nf_AU0';
}

function primaryQuote() {
  const list = state.payload.quotes || [];
  const key = primaryQuoteKey();
  return list.find((q) => q.key === key) || list.find((q) => q.key === 'nf_AU0') || list[0] || null;
}

function quoteMetaOf(key) {
  return state.quotesMeta?.[key] || (state.payload.quotes || []).find((q) => q.key === key) || null;
}

function quoteHasChart(key) {
  const meta = quoteMetaOf(key);
  return Boolean(meta && meta.chart);
}

function sliceSeriesForRange(series, rangeDays) {
  const list = Array.isArray(series) ? series : [];
  const days = Number(rangeDays) || 30;
  if (days === 1) return list;
  const n = Math.max(7, Math.min(90, days));
  return list.slice(-n);
}

function seriesLooksCompatible(series, quote) {
  if (!Array.isArray(series) || !series.length) return false;
  if (!quote || quote.last == null || !Number.isFinite(Number(quote.last))) return true;
  const lastClose = Number(series[series.length - 1]?.close);
  if (!Number.isFinite(lastClose)) return false;
  const live = Number(quote.last);
  if (!(live > 0)) return true;
  const ratio = lastClose / live;
  return ratio > 0.72 && ratio < 1.4;
}

function isIntradayRange(rangeDays = state.gold.rangeDays) {
  return Number(rangeDays) === 1;
}

function intradayIsFresh(key) {
  return (
    state.gold.intradayKey === key &&
    Array.isArray(state.gold.intraday) &&
    state.gold.intraday.length > 1 &&
    state.gold.intradayAt &&
    Date.now() - state.gold.intradayAt < 90 * 1000
  );
}

function buildDemoIntraday(quote) {
  const last = Number(quote?.last);
  const base = Number.isFinite(last) ? last : 770;
  const now = new Date();
  const out = [];
  // 模拟夜盘 21:00 起至当前的分钟点（抽稀到约每 5 分钟）
  const start = new Date(now);
  start.setHours(21, 0, 0, 0);
  if (start > now) start.setDate(start.getDate() - 1);
  for (let t = start.getTime(), i = 0; t <= now.getTime(); t += 5 * 60 * 1000, i += 1) {
    const d = new Date(t);
    const wave = Math.sin(i / 7.2) * 4.8 + Math.sin(i / 2.4) * 1.6;
    const close = Number((base - 12 + wave + i * 0.02).toFixed(2));
    const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    out.push({
      date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${time}`,
      time,
      close,
      high: close,
      low: close,
    });
  }
  if (out.length) out[out.length - 1].close = Number.isFinite(last) ? last : out[out.length - 1].close;
  return out;
}

let intradayFetchTask = null;

async function ensureIntradaySeries({ force = false } = {}) {
  const key = primaryQuoteKey();
  if (!quoteHasChart(key)) {
    state.gold.intraday = [];
    state.gold.intradayKey = key;
    state.gold.intradayAt = Date.now();
    return { ok: true, series: [], noChart: true };
  }
  if (!force && intradayIsFresh(key)) {
    return { ok: true, series: state.gold.intraday };
  }
  if (intradayFetchTask) return intradayFetchTask;

  intradayFetchTask = (async () => {
    try {
      if (state.demo || !api?.fetchGoldIntraday) {
        const series = buildDemoIntraday(primaryQuote());
        state.gold.intraday = series;
        state.gold.intradayKey = key;
        state.gold.intradayAt = Date.now();
        return { ok: true, series };
      }
      const res = await api.fetchGoldIntraday(key);
      if (res?.ok) {
        state.gold.intraday = res.series || [];
        state.gold.intradayKey = res.seriesKey || key;
        state.gold.intradayAt = res.seriesAt || Date.now();
        if (!(res.series || []).length && res.error) toast(res.error, 1800);
        return res;
      }
      toast(`分时拉取失败：${res?.error || '未知错误'}`, 1800);
      return res || { ok: false, series: [] };
    } catch (err) {
      toast(`分时拉取失败：${err.message}`);
      return { ok: false, series: [], error: err.message };
    } finally {
      intradayFetchTask = null;
    }
  })();

  return intradayFetchTask;
}

function activeSparkSeries(quote) {
  const key = quote?.key || primaryQuoteKey();
  if (isIntradayRange()) {
    if (state.gold.intradayKey && state.gold.intradayKey !== key) return [];
    const raw = state.gold.intraday || [];
    if (raw.length && quote && !seriesLooksCompatible(raw, quote)) return [];
    return raw;
  }
  const raw = state.payload.series || [];
  const seriesKey = state.payload.seriesKey;
  if (seriesKey && seriesKey !== key) return [];
  if (raw.length && quote && !seriesLooksCompatible(raw, quote)) return [];
  return sliceSeriesForRange(raw, state.gold.rangeDays);
}

function syncSparkRangeTabs() {
  const days = state.gold.rangeDays;
  $$('#sparkRange [data-range]').forEach((btn) => {
    const on = Number(btn.dataset.range) === days;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-selected', String(on));
  });
}

function renderGold() {
  const q = primaryQuote();
  const priceEl = $('#goldPrice');
  const deltaEl = $('#goldDelta');
  const unitEl = $('#goldUnit');
  const kicker = $('#goldKicker');
  const live = $('#goldLive');
  const minis = $('#miniQuotes');

  syncSparkRangeTabs();

  if (!q) {
    priceEl.textContent = '—';
    deltaEl.className = 'delta flat';
    deltaEl.textContent = '等待行情';
    unitEl.textContent = '—';
    kicker.textContent = '自选行情';
    minis.innerHTML = '';
    hideSparkTip();
    drawSpark([], { decimals: 2, emptyHint: '' });
    renderMoverCaps();
    return;
  }

  if (isIntradayRange() && quoteHasChart(q.key) && !intradayIsFresh(q.key) && !intradayFetchTask) {
    ensureIntradaySeries().then(() => {
      if (isIntradayRange()) {
        renderGold();
        if (state.quotesOpen) renderQuoteModal();
      }
    });
  }

  const decimals = q.decimals ?? 2;
  const priceText = fmtNum(q.last, decimals);
  if (state.lastGold && state.lastGold.key === q.key && Math.abs(state.lastGold.last - q.last) > 1e-9) {
    priceEl.classList.remove('flash-up', 'flash-down', 'flash-copy');
    void priceEl.offsetWidth;
    priceEl.classList.add(q.last > state.lastGold.last ? 'flash-up' : 'flash-down');
    setTimeout(() => priceEl.classList.remove('flash-up', 'flash-down'), 750);
  }
  state.lastGold = { key: q.key, last: q.last };

  priceEl.textContent = priceText;
  priceEl.title = `点击复制 ${priceText} ${q.unit || ''}`.trim();
  unitEl.textContent = q.unit || '';
  // 标题固定「自选」；当前主品种写在 title，避免挤占网格高度
  kicker.textContent = '自选行情';
  const pageUrl = q.pageUrl || quoteMetaOf(q.key)?.pageUrl || '';
  kicker.title = pageUrl ? `在浏览器打开「${q.name}」行情页` : `当前主品种：${q.name}`;
  kicker.dataset.url = pageUrl;

  const up = (q.changePct ?? 0) > 0.0001;
  const down = (q.changePct ?? 0) < -0.0001;
  deltaEl.className = `delta ${up ? 'up' : down ? 'down' : 'flat'}`;
  deltaEl.innerHTML = `${up ? '▲' : down ? '▼' : '—'} ${pct(q.changePct)}${
    q.change != null ? ` <span style="opacity:.62">${q.change > 0 ? '+' : ''}${fmtNum(q.change, decimals)}</span>` : ''
  }`;

  const stale = q.time && isQuoteStale(q);
  const quoteStamp = [q.date, q.time].filter(Boolean).join(' ').trim();
  const quoteTime = (q.time || '').trim();
  live.classList.toggle('stale', Boolean(stale));
  live.innerHTML = `<i></i><span class="live-label">${stale ? 'DELAYED' : 'LIVE'}</span>${
    quoteTime ? `<span class="live-time">${esc(quoteTime)}</span>` : ''
  }`;
  live.title = quoteStamp ? `行情时间 ${quoteStamp}` : '';

  // 主角：全部自选密铺（含主品种高亮）；超出上限的走「放大」全表
  const all = state.payload.quotes || [];
  const shown = all.slice(0, MINI_QUOTE_ROWS);
  const hidden = Math.max(0, all.length - shown.length);
  const n = shown.length;
  minis.classList.remove('mini-table');
  minis.classList.add('mini-dense');
  minis.classList.toggle('mini-many', n >= 10);
  minis.classList.toggle('mini-packed', n >= 14);
  minis.innerHTML = shown.length
    ? `${shown
        .map((m) => {
          const cls = (m.changePct ?? 0) > 0.0001 ? 'up' : (m.changePct ?? 0) < -0.0001 ? 'down' : '';
          const dec = m.decimals ?? 2;
          const active = m.key === q.key ? ' is-active' : '';
          const unit = m.unit ? ` ${m.unit}` : '';
          return `<button type="button" class="mini mini-tile${active}" data-quote-key="${esc(m.key)}" title="${esc(m.name)}${esc(unit)} · 切换为主品种" role="listitem">
            <span class="k">${esc(m.name)}</span>
            <span class="p">${fmtNum(m.last, dec)}</span>
            <span class="c ${cls}">${pct(m.changePct)}</span>
          </button>`;
        })
        .join('')}`
    : '';

  const series = activeSparkSeries(q);
  const noChart = state.gold.noChart || (!quoteHasChart(q.key) && series.length < 2);
  const emptyHint = noChart ? (isIntradayRange() ? '暂无分时' : '暂无日 K') : '';
  if (state.gold.scrubIndex != null && state.gold.scrubIndex >= series.length) {
    state.gold.scrubIndex = null;
  }
  drawSpark(series, { decimals, emptyHint, rangeDays: state.gold.rangeDays });
  if (state.gold.scrubIndex != null) paintSparkScrub(state.gold.scrubIndex);
  else hideSparkTip();
  renderMoverCaps();
  fitMiniQuotes(shown.length);
  if (state.quotesOpen) renderQuoteModal();
}

/** 异动阈值（%）：缺省 3；设置里可改 */
function moverPctThreshold() {
  const n = Number(state.config?.moverPctThreshold);
  return Number.isFinite(n) && n > 0 ? n : 3;
}

/** 自选 |涨跌幅|≥阈值 → 行情网格上方红/绿胶囊；无异动隐藏 */
/**
 * 自选密铺按剩余高度取整：行高交给 CSS 的 1fr 铺满，多余的格子直接隐藏，
 * 因此永远不会出现半行 / 被裁一半的格子；隐藏数量由底部「放大全表」按钮说明。
 */
function fitMiniQuotes(total = 0) {
  const el = $('#miniQuotes');
  if (!el) return;
  const more = $('#goldMore');
  const cs = getComputedStyle(el);
  const gap = Number.parseFloat(cs.rowGap || '6') || 6;
  const h = el.clientHeight;
  const rowMin = 36;
  const rows = h > 0 ? Math.max(2, Math.floor((h + gap) / (rowMin + gap))) : 3;
  const cap = rows * 2;
  [...el.children].forEach((child, i) => {
    child.style.display = i < cap ? '' : 'none';
  });
  const rest = Math.max(0, (total || el.children.length) - cap);
  if (more) {
    more.hidden = !el.children.length;
    more.textContent = rest > 0 ? `放大全表 · 另 ${rest} 个` : '放大全表 · 折线与全表';
  }
}

function renderMoverCaps() {
  const box = $('#moverCaps');
  if (!box) return;
  const thr = moverPctThreshold();
  const primary = primaryQuoteKey();
  const movers = (state.payload.quotes || [])
    .filter((q) => Math.abs(Number(q.changePct) || 0) >= thr)
    .sort((a, b) => Math.abs(Number(b.changePct) || 0) - Math.abs(Number(a.changePct) || 0))
    .slice(0, 6);
  if (!movers.length) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.hidden = false;
  box.innerHTML = movers
    .map((m) => {
      const chg = Number(m.changePct) || 0;
      const dir = chg > 0.0001 ? 'up' : chg < -0.0001 ? 'down' : 'up';
      const active = m.key === primary ? ' is-active' : '';
      return `<button type="button" class="mover-cap ${dir}${active}" data-quote-key="${esc(m.key)}" role="listitem" title="${esc(m.name)} ${pct(m.changePct)} · 切换为主品种">
        <span class="mc-name">${esc(m.name)}</span>
        <span class="mc-pct">${pct(m.changePct)}</span>
      </button>`;
    })
    .join('');
}

/* ------------------------------------------------------------------ */
/* 每日一句                                                            */
/* ------------------------------------------------------------------ */

/** 克制短句池：无今日资讯短要点时按本地日期稳定轮换 */
const DAILY_LINE_POOL = [
  '少看一点热闹，多看一眼数字。',
  '涨跌是噪声，仓位是选择。',
  '先把今天看清，再谈以后。',
  '重要的事，往往不在头条。',
  '留一点空白，也是一种安排。',
  '信息很多，判断很少。',
  '慢半拍，有时更稳。',
  '把注意力留给真正相关的事。',
  '行情会说话，人也要会听。',
  '今天只盯一件要紧的。',
  '不必每条都点开，扫过也算看见。',
  '克制刷新，比多刷一次更有用。',
  '大动静少，小确认多。',
  '先记结论，再追细节。',
  '别被百分比吓到，先看单位。',
  '安静的一天，也值得记一句。',
];

/** 已渲染过的本地日键；跨日时由时钟触发换新 */
let lastDailyDayKey = '';
let dailyLineRolloverTimer = 0;

function localDayKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function dayOrdinalLocal(ts = Date.now()) {
  const d = new Date(ts);
  return Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 86400000);
}

function msUntilNextLocalMidnight(ts = Date.now()) {
  const d = new Date(ts);
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 2, 0);
  return Math.max(1000, next.getTime() - d.getTime());
}

function loadDailyLineCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(DAILY_LINE_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return null;
    if (!raw.day || !raw.text) return null;
    return raw;
  } catch {
    return null;
  }
}

function saveDailyLineCache(entry) {
  try {
    localStorage.setItem(
      DAILY_LINE_KEY,
      JSON.stringify({
        day: entry.day,
        text: entry.text,
        source: entry.source || 'pool',
        id: entry.id || '',
        url: entry.url || '',
        tip: entry.tip || '',
      })
    );
  } catch {
    /* 忽略配额错误 */
  }
}

function pickDailyFromPool(day = localDayKey()) {
  const pool = DAILY_LINE_POOL;
  const idx = ((dayOrdinalLocal() % pool.length) + pool.length) % pool.length;
  return {
    text: pool[idx],
    credit: '文案池',
    source: 'pool',
    day,
  };
}

/**
 * 今日文案：优先用主进程抓来的网易云热评（payload.daily），
 * 抓不到就退回文案池；**绝不用新闻标题冒充文案**。
 */
function resolveDailyLine() {
  const today = localDayKey();
  const live = state.payload && state.payload.daily;
  if (live && live.text) {
    return {
      text: live.text,
      credit: live.credit || '',
      source: 'daily',
      day: live.date || today,
    };
  }
  const cached = loadDailyLineCache();
  if (cached && cached.day === today && cached.text && cached.source !== 'news') {
    return cached;
  }
  const tip = pickDailyFromPool(today);
  saveDailyLineCache(tip);
  return tip;
}

function renderDailyLine() {
  const textEl = $('#dailyLineText');
  const creditEl = $('#dailyLineCredit');
  const root = $('#dailyLine');
  if (!textEl || !root) return;
  const tip = resolveDailyLine();
  lastDailyDayKey = localDayKey();
  textEl.textContent = tip.text || '—';
  textEl.title = tip.text || '';
  if (creditEl) {
    creditEl.textContent = tip.credit ? '— ' + tip.credit : '';
    creditEl.hidden = !tip.credit;
  }
  root.dataset.source = tip.source || 'pool';
  root.title = tip.source === 'daily' ? '来自网易云热评 · 点右上角换一句' : '今日短句 · 点右上角换一句';
}

/** 等到本地午夜后再渲染一次，保证挂机跨日也会自动换句 */
function scheduleDailyLineRollover() {
  window.clearTimeout(dailyLineRolloverTimer);
  dailyLineRolloverTimer = window.setTimeout(() => {
    renderDailyLine();
    scheduleDailyLineRollover();
  }, msUntilNextLocalMidnight());
}

function maybeRefreshDailyLineForNewDay() {
  const key = localDayKey();
  if (!lastDailyDayKey) {
    lastDailyDayKey = key;
    return;
  }
  if (key === lastDailyDayKey) return;
  renderDailyLine();
  scheduleDailyLineRollover();
}

function isQuoteStale(q) {
  // 非交易时段（周末）也会走这个判定，显示 DELAYED 即可
  const d = q.date || '';
  const t = q.time || '';
  const ts = Date.parse(`${d} ${t}`);
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts > 10 * 60 * 1000;
}

function rangeAxisLabel(rangeDays, count) {
  const want = Number(rangeDays) || 30;
  if (want === 1) return count > 0 ? `当日分时 · ${count}` : '当日分时';
  if (count > 0 && count < want) return `${count} 日区间`;
  return `${want} 日区间`;
}

function sparkPointLabel(row) {
  if (!row) return '';
  if (isIntradayRange()) {
    const time = String(row.time || '').trim();
    if (/^\d{2}:\d{2}/.test(time)) return time.slice(0, 5);
    const stamp = String(row.date || '').trim();
    if (stamp.includes(' ')) return stamp.split(/\s+/).pop().slice(0, 5);
    return stamp.replace(/^(\d{4})-/, '');
  }
  return String(row.date || '').replace(/^(\d{4})-/, '');
}

function formatSparkBound(n, decimals) {
  if (!Number.isFinite(n)) return '—';
  const d = Math.abs(n) >= 1000 ? Math.min(decimals, 1) : decimals;
  return fmtNum(n, d);
}

function hideSparkTip() {
  const tip = $('#sparkTip');
  if (tip) tip.hidden = true;
}

function redrawActiveSpark() {
  const q = primaryQuote();
  const series = activeSparkSeries(q);
  const noChart = state.gold.noChart || (q && !quoteHasChart(q.key));
  const emptyHint = noChart ? (isIntradayRange() ? '暂无分时' : '暂无日 K') : '';
  drawSpark(series, {
    decimals: q?.decimals ?? 2,
    emptyHint,
    rangeDays: state.gold.rangeDays,
  });
  if (state.gold.scrubIndex != null) paintSparkScrub(state.gold.scrubIndex);
  else hideSparkTip();
}

function drawSpark(series, opts = {}) {
  const canvas = opts.canvas || $('#spark');
  if (!canvas) return;
  const lowEl = opts.lowEl !== undefined ? opts.lowEl : $('#sparkLow');
  const highEl = opts.highEl !== undefined ? opts.highEl : $('#sparkHigh');
  const updateView = opts.updateView !== false;
  const decimals = opts.decimals ?? 2;
  const rangeDays = opts.rangeDays ?? state.gold.rangeDays;
  const emptyHint = opts.emptyHint || '';

  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 300;
  const h = canvas.clientHeight || 74;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const rows = (series || []).filter((s) => Number.isFinite(Number(s.close)));
  const vals = rows.map((s) => Number(s.close));
  if (updateView) {
    sparkView.series = rows;
    sparkView.points = [];
    sparkView.w = w;
    sparkView.h = h;
    sparkView.decimals = decimals;
  }

  if (vals.length < 2) {
    if (updateView) {
      sparkView.min = 0;
      sparkView.max = 0;
    }
    if (lowEl) lowEl.textContent = emptyHint || '';
    if (highEl) highEl.textContent = '';
    ctx.strokeStyle = state.theme === 'light' ? 'rgba(27,32,41,0.12)' : 'rgba(255,255,255,0.07)';
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(2, h / 2);
    ctx.lineTo(w - 2, h / 2);
    ctx.stroke();
    ctx.setLineDash([]);
    return;
  }

  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || 1;
  const padT = 11;
  const padB = 8;
  const padR = 8;
  const X = (i) => 2 + (i / (vals.length - 1)) * (w - padR - 2);
  const Y = (v) => padT + (1 - (v - min) / span) * (h - padT - padB);

  const upTrend = vals[vals.length - 1] >= vals[0];
  if (updateView) {
    sparkView.min = min;
    sparkView.max = max;
    sparkView.padT = padT;
    sparkView.padB = padB;
    sparkView.padR = padR;
    sparkView.points = vals.map((v, i) => ({ x: X(i), y: Y(v), i }));
    sparkView.upTrend = upTrend;
  }
  const lineFrom = upTrend ? 'rgba(217,178,106,0.55)' : 'rgba(255,122,144,0.5)';
  const lineTo = upTrend ? '#f0d9ab' : '#ffb3c0';

  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, upTrend ? 'rgba(217,178,106,0.24)' : 'rgba(255,122,144,0.18)');
  grad.addColorStop(1, 'rgba(217,178,106,0)');
  ctx.beginPath();
  ctx.moveTo(X(0), Y(vals[0]));
  for (let i = 0; i < vals.length - 1; i += 1) {
    const x0 = X(i);
    const y0 = Y(vals[i]);
    const x1 = X(i + 1);
    const y1 = Y(vals[i + 1]);
    const cx = (x0 + x1) / 2;
    ctx.bezierCurveTo(cx, y0, cx, y1, x1, y1);
  }
  ctx.lineTo(X(vals.length - 1), h);
  ctx.lineTo(X(0), h);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  const stroke = ctx.createLinearGradient(0, 0, w, 0);
  stroke.addColorStop(0, lineFrom);
  stroke.addColorStop(1, lineTo);
  ctx.beginPath();
  ctx.moveTo(X(0), Y(vals[0]));
  for (let i = 0; i < vals.length - 1; i += 1) {
    const x0 = X(i);
    const y0 = Y(vals[i]);
    const x1 = X(i + 1);
    const y1 = Y(vals[i + 1]);
    const cx = (x0 + x1) / 2;
    ctx.bezierCurveTo(cx, y0, cx, y1, x1, y1);
  }
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 1.7;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();

  const lx = X(vals.length - 1);
  const ly = Y(vals[vals.length - 1]);
  ctx.beginPath();
  ctx.arc(lx, ly, 7, 0, Math.PI * 2);
  const halo = ctx.createRadialGradient(lx, ly, 0, lx, ly, 7);
  halo.addColorStop(0, upTrend ? 'rgba(240,217,171,0.45)' : 'rgba(255,179,192,0.4)');
  halo.addColorStop(1, 'rgba(240,217,171,0)');
  ctx.fillStyle = halo;
  ctx.fill();

  ctx.beginPath();
  ctx.arc(lx, ly, 2.4, 0, Math.PI * 2);
  ctx.fillStyle = upTrend ? '#f4e2bd' : '#ffc4cf';
  ctx.fill();

  if (lowEl) lowEl.textContent = rangeAxisLabel(rangeDays, vals.length);
  if (highEl) highEl.textContent = `${formatSparkBound(min, decimals)} – ${formatSparkBound(max, decimals)}`;
}

function nearestSparkIndex(clientX) {
  const canvas = $('#spark');
  if (!canvas || sparkView.points.length < 2) return -1;
  const rect = canvas.getBoundingClientRect();
  const x = clientX - rect.left;
  let best = 0;
  let bestDist = Infinity;
  for (const p of sparkView.points) {
    const d = Math.abs(p.x - x);
    if (d < bestDist) {
      bestDist = d;
      best = p.i;
    }
  }
  return best;
}

function paintSparkScrub(index) {
  const canvas = $('#spark');
  const tip = $('#sparkTip');
  if (!canvas || !sparkView.points.length) return;
  const row = sparkView.series[index];
  const pt = sparkView.points[index];
  if (!row || !pt) {
    hideSparkTip();
    return;
  }

  drawSpark(sparkView.series, {
    decimals: sparkView.decimals,
    rangeDays: state.gold.rangeDays,
  });

  const dpr = window.devicePixelRatio || 1;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const { w, h, upTrend } = sparkView;

  ctx.save();
  ctx.strokeStyle = state.theme === 'light' ? 'rgba(27,32,41,0.22)' : 'rgba(255,255,255,0.22)';
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(pt.x, 2);
  ctx.lineTo(pt.x, h - 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(2, pt.y);
  ctx.lineTo(w - 2, pt.y);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.beginPath();
  ctx.arc(pt.x, pt.y, 3.2, 0, Math.PI * 2);
  ctx.fillStyle = upTrend ? '#f4e2bd' : '#ffc4cf';
  ctx.fill();
  ctx.strokeStyle = state.theme === 'light' ? 'rgba(27,32,41,0.35)' : 'rgba(0,0,0,0.35)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();

  if (tip) {
    tip.innerHTML = `<span>${esc(sparkPointLabel(row))}</span><b>${fmtNum(row.close, sparkView.decimals)}</b>`;
    tip.hidden = false;
    const wrap = $('#sparkWrap');
    const wrapW = wrap?.clientWidth || w;
    // 气泡固定在图表内侧顶部并左右避让：既不会顶到卡片标题行，也不会被右边缘裁掉
    const tipW = tip.offsetWidth || 88;
    const left =
      pt.x < wrapW / 2
        ? Math.min(wrapW - tipW - 6, pt.x + 10)
        : Math.max(6, pt.x - tipW - 10);
    tip.style.transform = 'none';
    tip.style.left = `${left}px`;
    tip.style.top = '4px';
  }
}

function setSparkScrubFromEvent(e) {
  const idx = nearestSparkIndex(e.clientX);
  if (idx < 0) return;
  state.gold.scrubIndex = idx;
  paintSparkScrub(idx);
}

function clearSparkScrub() {
  if (state.gold.scrubbing) return;
  state.gold.scrubIndex = null;
  redrawActiveSpark();
}

async function copyPrimaryPrice() {
  const q = primaryQuote();
  if (!q || q.last == null) return;
  const text = `${fmtNum(q.last, q.decimals ?? 2)} ${q.unit || ''}`.trim();
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    const priceEl = $('#goldPrice');
    if (priceEl) {
      priceEl.classList.remove('flash-copy');
      void priceEl.offsetWidth;
      priceEl.classList.add('flash-copy');
      setTimeout(() => priceEl.classList.remove('flash-copy'), 560);
    }
    toast(`已复制 ${text}`, 1600);
  } catch {
    toast('复制失败');
  }
}

function openPrimaryQuotePage() {
  const q = primaryQuote();
  const url = q?.pageUrl || quoteMetaOf(q?.key)?.pageUrl || $('#goldKicker')?.dataset?.url;
  if (!url) {
    toast('暂无行情页链接');
    return;
  }
  if (api) api.open(url);
  else toast('演示模式：此处会打开行情页');
}

async function setPrimaryQuote(key) {
  if (!key || key === primaryQuoteKey()) return;
  const hit = (state.payload.quotes || []).find((q) => q.key === key);
  if (!hit) return;

  state.gold.scrubIndex = null;
  state.gold.noChart = !quoteHasChart(key);
  state.gold.intraday = [];
  state.gold.intradayKey = null;
  state.gold.intradayAt = 0;
  if (state.config) state.config.primaryQuote = key;
  renderGold();
  toast(`已切换到 ${hit.name}`, 1400);

  if (api?.saveConfig) {
    try {
      state.config = await api.saveConfig({ primaryQuote: key });
    } catch (err) {
      toast(`切换失败：${err.message}`);
      return;
    }
  }

  if (state.demo || !api?.fetchGoldSeries) {
    if (key === 'nf_AU0') {
      state.payload.seriesKey = key;
      state.payload.seriesSymbol = 'AU0';
      state.gold.noChart = false;
    } else {
      state.payload.series = [];
      state.payload.seriesKey = key;
      state.payload.seriesSymbol = null;
      state.gold.noChart = !quoteHasChart(key);
    }
    if (isIntradayRange()) await ensureIntradaySeries({ force: true });
    renderGold();
    return;
  }

  try {
    const res = await api.fetchGoldSeries(key);
    if (res?.ok) {
      state.payload.series = res.series || [];
      state.payload.seriesKey = res.seriesKey || key;
      state.payload.seriesSymbol = res.seriesSymbol || null;
      state.gold.noChart = Boolean(res.noChart) || (!quoteHasChart(key) && !(res.series || []).length);
      if (isIntradayRange()) await ensureIntradaySeries({ force: true });
      renderGold();
      if (res.noChart) toast(`${hit.name} 暂无日 K 走势`, 1800);
    }
  } catch (err) {
    toast(`走势更新失败：${err.message}`);
  }
}

async function setSparkRange(days) {
  const next = [1, 7, 30, 90].includes(Number(days)) ? Number(days) : 30;
  if (next === state.gold.rangeDays) return;
  state.gold.rangeDays = next;
  state.gold.scrubIndex = null;
  if (next === 1) {
    renderGold();
    if (state.quotesOpen) renderQuoteModal();
    await ensureIntradaySeries({ force: true });
    if (state.gold.rangeDays !== 1) return;
    renderGold();
    if (state.quotesOpen) renderQuoteModal();
    return;
  }
  renderGold();
  if (state.quotesOpen) renderQuoteModal();
}

function quoteCatalogEntries() {
  const meta = state.quotesMeta || {};
  const customKeys = new Set((state.config?.customQuotes || []).map((q) => q.key));
  const builtin = Object.values(meta)
    .filter((m) => m && m.key && !m.custom && !customKeys.has(m.key))
    .sort((a, b) => {
      const order = { metal: 0, us: 1, cn: 2, crypto: 3 };
      return (order[a.group] ?? 9) - (order[b.group] ?? 9) || String(a.name).localeCompare(String(b.name), 'zh');
    });
  const custom = (state.config?.customQuotes || []).map((q) => meta[q.key] || q);
  return { builtin, custom };
}

async function toggleQuoteEnabled(key) {
  const list = [...(state.config?.quotes || [])];
  const on = list.includes(key);
  let next;
  if (on) {
    if (list.length <= 1) {
      toast('至少保留一个行情品种');
      return;
    }
    next = list.filter((k) => k !== key);
  } else {
    next = [...list, key];
  }
  const patch = { quotes: next };
  if (on && state.config?.primaryQuote === key) {
    patch.primaryQuote = next.includes('nf_AU0') ? 'nf_AU0' : next[0];
  }
  await patchConfig(patch);
  if (state.quotesMeta && patch.primaryQuote) {
    /* primary 已由主进程处理 */
  }
  renderDrawer();
  renderGold();
}

async function addCustomQuoteFromForm() {
  const keyInput = $('#quoteCodeInput');
  const nameInput = $('#quoteNameInput');
  const rawKey = (keyInput?.value || '').trim();
  const name = (nameInput?.value || '').trim();
  if (!rawKey) {
    toast('请填写新浪代码，例如 gb_amzn / sh600519');
    return;
  }
  const key = rawKey.toLowerCase().replace(/\s+/g, '');
  if (!/^[a-z][a-z0-9_]*$/.test(key)) {
    toast('代码格式不对，仅字母数字下划线');
    return;
  }
  const builtin = state.quotesMeta?.[key] && !state.quotesMeta[key].custom;
  const customQuotes = [...(state.config?.customQuotes || [])];
  if (!builtin && !customQuotes.some((q) => q.key === key)) {
    customQuotes.push({ key, name: name || key });
  }
  const quotes = [...new Set([...(state.config?.quotes || []), key])];
  await patchConfig(builtin ? { quotes } : { customQuotes, quotes });
  if (keyInput) keyInput.value = '';
  if (nameInput) nameInput.value = '';
  toast(builtin ? `已勾选 ${state.quotesMeta[key].name}` : `已添加 ${name || key}`);
  renderDrawer();
}

async function removeCustomQuote(key) {
  const customQuotes = (state.config?.customQuotes || []).filter((q) => q.key !== key);
  let quotes = (state.config?.quotes || []).filter((k) => k !== key);
  if (!quotes.length) quotes = ['nf_AU0'];
  const patch = { customQuotes, quotes };
  if (state.config?.primaryQuote === key) {
    patch.primaryQuote = quotes.includes('nf_AU0') ? 'nf_AU0' : quotes[0];
  }
  await patchConfig(patch);
  toast('已删除自定义行情');
  renderDrawer();
  renderGold();
}

function openQuoteModal() {
  const modal = $('#quoteModal');
  const scrim = $('#quoteModalScrim');
  if (!modal || !scrim) return;
  state.quotesOpen = true;
  modal.hidden = false;
  scrim.hidden = false;
  renderQuoteModal();
}

function closeQuoteModal() {
  const modal = $('#quoteModal');
  const scrim = $('#quoteModalScrim');
  state.quotesOpen = false;
  if (modal) modal.hidden = true;
  if (scrim) scrim.hidden = true;
}

function renderQuoteModal() {
  if (!state.quotesOpen) return;
  const q = primaryQuote();
  const title = $('#quoteModalTitle');
  const sub = $('#quoteModalSub');
  const priceEl = $('#quoteModalPrice');
  const unitEl = $('#quoteModalUnit');
  const deltaEl = $('#quoteModalDelta');
  const tbody = $('#quoteModalTbody');
  if (!q) {
    if (title) title.textContent = '行情';
    if (priceEl) priceEl.textContent = '—';
    if (tbody) tbody.innerHTML = '';
    return;
  }

  const decimals = q.decimals ?? 2;
  if (title) title.textContent = q.name;
  if (sub) sub.textContent = `${q.unit || ''} · 点击表格行可切换主品种`.trim();
  if (priceEl) {
    priceEl.textContent = fmtNum(q.last, decimals);
    priceEl.title = `点击复制 ${fmtNum(q.last, decimals)} ${q.unit || ''}`.trim();
  }
  if (unitEl) unitEl.textContent = q.unit || '';
  const up = (q.changePct ?? 0) > 0.0001;
  const down = (q.changePct ?? 0) < -0.0001;
  if (deltaEl) {
    deltaEl.className = `delta ${up ? 'up' : down ? 'down' : 'flat'}`;
    deltaEl.innerHTML = `${up ? '▲' : down ? '▼' : '—'} ${pct(q.changePct)}`;
  }

  $$('#quoteModalRange [data-range]').forEach((btn) => {
    const on = Number(btn.dataset.range) === state.gold.rangeDays;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-selected', String(on));
  });

  const series = activeSparkSeries(q);
  const noChart = state.gold.noChart || (!quoteHasChart(q.key) && series.length < 2);
  drawSpark(series, {
    canvas: $('#quoteModalSpark'),
    lowEl: $('#quoteModalLow'),
    highEl: $('#quoteModalHigh'),
    updateView: false,
    decimals,
    emptyHint: noChart ? (isIntradayRange() ? '暂无分时' : '暂无日 K') : '',
    rangeDays: state.gold.rangeDays,
  });

  const list = state.payload.quotes || [];
  if (tbody) {
    tbody.innerHTML = list
      .map((m) => {
        const dec = m.decimals ?? 2;
        const cls = (m.changePct ?? 0) > 0.0001 ? 'up' : (m.changePct ?? 0) < -0.0001 ? 'down' : '';
        const active = m.key === q.key ? ' is-active' : '';
        return `<tr class="${active.trim()}" data-quote-key="${esc(m.key)}">
          <td>${esc(m.name)}<div style="font-size:9px;color:var(--faint)">${esc(m.key)}</div></td>
          <td>${fmtNum(m.last, dec)}</td>
          <td class="${cls}">${pct(m.changePct)}</td>
          <td>${m.open != null ? fmtNum(m.open, dec) : '—'}</td>
          <td>${m.high != null ? fmtNum(m.high, dec) : '—'}</td>
          <td>${m.low != null ? fmtNum(m.low, dec) : '—'}</td>
        </tr>`;
      })
      .join('');
  }
}

function bindGoldInteractions() {
  const card = $('#goldCard');
  if (!card || card.dataset.goldBound === '1') return;
  card.dataset.goldBound = '1';

  $('#goldPrice')?.addEventListener('click', (e) => {
    e.preventDefault();
    copyPrimaryPrice();
  });

  $('#goldKicker')?.addEventListener('click', (e) => {
    e.preventDefault();
    openPrimaryQuotePage();
  });

  $('#goldExpand')?.addEventListener('click', (e) => {
    e.preventDefault();
    openPrimaryQuotePage();
  });

  $('#sparkRange')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-range]');
    if (!btn) return;
    setSparkRange(btn.dataset.range);
  });

  $('#goldMore')?.addEventListener('click', (e) => {
    e.preventDefault();
    openQuoteModal();
  });

  $('#miniQuotes')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-expand-quotes]')) {
      openQuoteModal();
      return;
    }
    const row = e.target.closest('[data-quote-key]');
    if (!row) return;
    setPrimaryQuote(row.dataset.quoteKey);
  });

  $('#moverCaps')?.addEventListener('click', (e) => {
    const cap = e.target.closest('[data-quote-key]');
    if (!cap) return;
    setPrimaryQuote(cap.dataset.quoteKey);
  });

  $('#quoteModalClose')?.addEventListener('click', () => closeQuoteModal());
  $('#quoteModalScrim')?.addEventListener('click', () => closeQuoteModal());
  $('#quoteModalRange')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-range]');
    if (!btn) return;
    setSparkRange(btn.dataset.range);
    if (state.quotesOpen) renderQuoteModal();
  });
  $('#quoteModalPrice')?.addEventListener('click', (e) => {
    e.preventDefault();
    copyPrimaryPrice();
  });
  $('#quoteModalTbody')?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-quote-key]');
    if (!row) return;
    setPrimaryQuote(row.dataset.quoteKey);
  });

  const canvas = $('#spark');
  if (!canvas) return;

  canvas.addEventListener('pointerdown', (e) => {
    if (sparkView.points.length < 2) return;
    state.gold.scrubbing = true;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    setSparkScrubFromEvent(e);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (sparkView.points.length < 2) return;
    if (state.gold.scrubbing || e.buttons === 0) setSparkScrubFromEvent(e);
  });
  const endScrub = (e) => {
    if (!state.gold.scrubbing) return;
    state.gold.scrubbing = false;
    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };
  canvas.addEventListener('pointerup', endScrub);
  canvas.addEventListener('pointercancel', endScrub);
  canvas.addEventListener('pointerleave', () => {
    if (!state.gold.scrubbing) clearSparkScrub();
  });
}


/* ------------------------------------------------------------------ */
/* 渲染：右栏高密度面板 / 数据源 / 状态                                  */
/* ------------------------------------------------------------------ */

function hotTopicId() {
  const hit = (state.config?.topics || []).find(
    (t) => t.enabled !== false && (t.id === 'hot' || /热榜|热搜/.test(t.name || ''))
  );
  return hit?.id || null;
}

function selectTopicFilter(id) {
  if (!id) return;
  if (id === state.filter) {
    syncTabPill({ instant: true });
    return;
  }
  state.filter = id;
  renderTopics({ movePill: true });
  renderStream({ animate: false });
  renderDensePanels();
  revealStreamFilter();
  const stream = $('#stream');
  if (stream) stream.scrollTop = 0;
}

/** 流头极简脉冲：今日新 / 未读，替代右栏「今日」大卡 */
function renderStreamPulse(viewOrItems) {
  const el = $('#streamPulse');
  if (!el) return;
  const view = Array.isArray(viewOrItems)
    ? { items: viewOrItems }
    : viewOrItems || resolveStreamView();
  const list = view.items || [];
  const fresh = list.filter(isFresh).length;
  const unread = list.filter((it) => !state.read.has(it.id)).length;
  const bits = [];
  if (fresh > 0) bits.push(`新 <b>${fresh}</b>`);
  if (unread > 0) bits.push(`未读 <b>${unread}</b>`);
  el.innerHTML = bits.join(' · ');
  el.title = bits.length
    ? `${view.fallback ? '暂显关注流' : '当前流'}：今日新 ${fresh} · 未读 ${unread}`
    : '当前流暂无新/未读';
}

function renderHotList() {
  const list = $('#hotList');
  const more = $('#hotMore');
  if (!list) return;
  const tid = hotTopicId();
  if (more) {
    more.hidden = !tid;
    more.dataset.topic = tid || '';
  }
  if (!tid) {
    list.innerHTML = '<li class="hot-empty">未配置热榜关注点</li>';
    return;
  }
  const items = itemsOf(tid)
    .slice()
    .sort((a, b) => (b.ts || 0) - (a.ts || 0))
    .slice(0, 3);
  if (!items.length) {
    list.innerHTML = '<li class="hot-empty">暂无热榜条目</li>';
    return;
  }
  list.innerHTML = items
    .map((it, i) => {
      const title = displayTitle(it);
      const fresh = isFresh(it);
      return `<li class="hot-row${fresh ? ' is-new' : ''}" data-id="${esc(it.id)}" data-url="${esc(it.url || '')}" title="${esc(title)}">
        <span class="hot-rank">${i + 1}</span>
        <span class="hot-title">${esc(title)}</span>
        <span class="hot-meta">${esc(relTime(it.ts))}${fresh ? '<b>新</b>' : ''}</span>
      </li>`;
    })
    .join('');
}

function renderHealthMini() {
  const box = $('#healthMini');
  const note = $('#healthRailNote');
  if (!box) return;
  const list = state.payload.health || [];
  const ok = list.filter((h) => h.ok).length;
  if (note) note.textContent = list.length ? `${ok}/${list.length}` : '—';
  if (!list.length) {
    box.innerHTML = '<button type="button" class="hdot bad" title="尚未抓取" aria-label="尚未抓取"></button>';
    return;
  }
  // 失败优先，再按耗时降序；只画状态点，悬停看详情
  const ordered = list.slice().sort((a, b) => {
    if (Boolean(a.ok) !== Boolean(b.ok)) return a.ok ? 1 : -1;
    return (b.ms || 0) - (a.ms || 0);
  });
  // 一行点阵：过多时裁切，失败优先已排前
  box.innerHTML = ordered
    .slice(0, 14)
    .map((h) => {
      const slow = h.ok && (h.ms || 0) >= 2000;
      const cls = !h.ok ? 'bad' : slow ? 'slow' : 'ok';
      const tip = h.ok
        ? `${h.name || h.id} · ${h.count || 0} 条 · ${h.ms || 0}ms`
        : `${h.name || h.id} · ${h.error || '失败'}`;
      return `<button type="button" class="hdot ${cls}" title="${esc(tip)}" aria-label="${esc(tip)}"></button>`;
    })
    .join('');
}

function renderDensePanels() {
  renderStreamPulse();
  renderDailyLine();
  renderHotList();
  renderHealthMini();
}

function renderHealth() {
  const list = state.payload.health || [];
  const box = $('#healthList');
  const ok = list.filter((h) => h.ok).length;
  const note = `${ok}/${list.length} 在线`;
  const sum = $('#healthSum');
  if (sum) sum.textContent = list.length ? note : '';
  const inlineNote = $('#healthNote');
  if (inlineNote) inlineNote.textContent = list.length ? note : '';
  if (!box) return;
  if (!list.length) {
    box.innerHTML = '<div class="health-row"><span class="health-dot bad"></span><span class="health-name">尚未抓取</span></div>';
    return;
  }
  box.innerHTML = list
    .map(
      (h) => `<div class="health-row${h.ok ? '' : ' bad'}" title="${esc(h.error || '')}">
        <span class="health-dot${h.ok ? '' : ' bad'}"></span>
        <span class="health-name">${esc(h.name || h.id)}</span>
        <span class="health-ms">${h.ok ? `${h.count} 条 · ${h.ms}ms` : '失败'}</span>
      </div>${h.ok ? '' : `<div class="health-err">${esc(h.error || '未知错误')}</div>`}`
    )
    .join('');
}

function renderStatus() {
  const pulse = $('#statusPulse');
  const text = $('#statusText');
  if (!text) return;
  pulse.classList.toggle('busy', state.refreshing);
  pulse.classList.toggle('bad', !state.refreshing && state.payload.offline);

  let next = '';
  let tip = '';
  if (state.refreshing) {
    next = '正在同步数据源…';
  } else {
    const when = state.payload.updatedAt ? relTime(state.payload.updatedAt) : '尚未同步';
    const layerText = { desktop: '贴桌面', bottom: '置底', float: '置顶' }[state.layer] || '';
    const bits = [state.payload.offline ? '离线，显示缓存' : '已同步', when];
    if (layerText) bits.push(layerText);
    if (state.demo) bits.push('演示模式');
    next = bits.join(' · ');
    tip = state.payload.updatedAt ? `最近同步 ${fmtAbs(state.payload.updatedAt)}` : '';
  }
  if (text.textContent === next) {
    text.title = tip;
    return;
  }
  if (!prefersReducedMotion()) {
    text.classList.add('is-updating');
    window.clearTimeout(renderStatus._t);
    renderStatus._t = window.setTimeout(() => {
      text.textContent = next;
      text.title = tip;
      text.classList.remove('is-updating');
    }, 90);
  } else {
    text.textContent = next;
    text.title = tip;
  }
}

function renderAll() {
  renderTopics();
  renderStream();
  renderGold();
  renderDensePanels();
  renderDailyLine();
  renderHealth();
  renderStatus();
  try {
    renderWeather();
  } catch (err) {
    console.warn('[renderer] 天气渲染失败，已跳过', err);
  }
}


/* ------------------------------------------------------------------ */
/* 主题                                                                */
/* ------------------------------------------------------------------ */

function cssVar(name, fallback = '') {
  const v = getComputedStyle(document.body).getPropertyValue(name);
  return v && v.trim() ? v.trim() : fallback;
}

function beginThemeSwitch() {
  // 即使系统 prefers-reduced-motion，也保留短主题色过渡（CSS 会缩短时长）
  document.body.classList.add('theme-switching');
  window.clearTimeout(beginThemeSwitch._t);
  beginThemeSwitch._t = window.setTimeout(() => {
    document.body.classList.remove('theme-switching');
  }, prefersReducedMotion() ? 200 : 360);
}

function applyTheme(theme, { persist = false } = {}) {
  const next = theme === 'light' ? 'light' : 'dark';
  const changed = state.theme !== next;
  if (changed) beginThemeSwitch();
  state.theme = next;
  document.body.dataset.theme = next;
  const btn = $('[data-act="theme"]');
  if (btn) btn.setAttribute('aria-pressed', String(next === 'light'));
  if (persist) patchConfig({ theme: next });
  redrawActiveSpark();
  requestAnimationFrame(() => syncTabPill({ instant: true }));
}

function toggleTheme() {
  const next = state.theme === 'light' ? 'dark' : 'light';
  applyTheme(next, { persist: true });
  if (state.settingsOpen) renderDrawer();
  toast(next === 'light' ? '已切换到浅色主题' : '已切换到深色主题', 1600);
}

/* ------------------------------------------------------------------ */
/* 交互：列表 / 顶栏 / 层级菜单                                          */
/* ------------------------------------------------------------------ */

function markRead(id) {
  if (!id || state.read.has(id)) return;
  state.read.add(id);
  saveRead();
}

function markAllRead() {
  const view = resolveStreamView();
  for (const it of view.items) state.read.add(it.id);
  saveRead();
  renderStream({ animate: false });
  renderDensePanels();
  toast(view.fallback ? '已将暂显关注流标记为已读' : '已全部标记为已读');
}

function bindInteractions() {
  bindTopicsScroller();
  bindGoldInteractions();

  $('#topics').addEventListener('click', (e) => {
    // 拖拽滑动结束后的合成 click 不当作切换
    if (topicsDragSuppressedClick()) return;
    const btn = e.target.closest('.topic-tab[data-topic]');
    if (!btn || btn.disabled) return;
    selectTopicFilter(btn.dataset.topic);
  });

  // 横向滚动时让胶囊跟着当前选中 tab（绝对定位 + 内容滚动时偶发视觉漂移）
  $('#topics').addEventListener(
    'scroll',
    () => {
      syncTabPill({ instant: true });
    },
    { passive: true }
  );

  $('#hotMore')?.addEventListener('click', () => {
    const tid = $('#hotMore')?.dataset.topic || hotTopicId();
    if (tid) selectTopicFilter(tid);
  });

  $('#hotList')?.addEventListener('click', (e) => {
    const row = e.target.closest('.hot-row');
    if (!row) return;
    const id = row.dataset.id;
    markRead(id);
    row.classList.remove('is-new');
    row.querySelector('b')?.remove();
    renderDensePanels();
    const url = row.dataset.url;
    if (url) {
      if (api) api.open(url);
      else toast('演示模式：此处会打开原文链接');
    }
  });

  $('#healthRailCard')?.addEventListener('click', () => openDrawer());

  $('#weatherChip')?.addEventListener('click', () => {
    openDrawer();
    requestAnimationFrame(() => {
      const input = $('#weatherCityInput');
      if (input) {
        input.focus();
        input.select();
      }
    });
  });

  
  $('#streamInner').addEventListener('click', (e) => {
    const summaryEl = e.target.closest('.item-summary');
    if (summaryEl) {
      e.preventDefault();
      e.stopPropagation();
      const row = summaryEl.closest('.item');
      if (row) row.classList.toggle('is-summary-open');
      return;
    }
    const el = e.target.closest('.item');
    if (!el) return;
    const id = el.dataset.id;
    markRead(id);
    el.classList.add('is-read');
    el.classList.remove('is-new');
    el.querySelector('.new-badge')?.remove();
    renderDensePanels();
    const url = el.dataset.url;
    if (url) {
      if (api) api.open(url);
      else toast('演示模式：此处会打开原文链接');
    }
  });

  $('#markRead').addEventListener('click', markAllRead);
  $('#streamBannerBtn')?.addEventListener('click', () => openDrawer());
  $('#emptyRefresh').addEventListener('click', () => {
    const mode = $('#emptyRefresh')?.dataset.mode;
    if (mode === 'settings') openDrawer();
    else triggerRefresh();
  });

  $$('[data-act]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const act = btn.dataset.act;
      if (act === 'refresh') triggerRefresh();
      if (act === 'settings') openDrawer();
      if (act === 'hide') hideWindow();
      if (act === 'layer') toggleLayerMenu();
      if (act === 'theme') toggleTheme();
      if (act === 'openData') openData();
    });
  });

  $('#layerMenu').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-layer]');
    if (!btn) return;
    chooseLayer(btn.dataset.layer);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#layerMenu') && !e.target.closest('[data-act="layer"]')) {
      closeLayerMenu();
    }
  });

  $('#scrim').addEventListener('click', closeDrawer);
  $('#drawer').addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) closeDrawer();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (state.quotesOpen) {
        closeQuoteModal();
        return;
      }
      if (state.settingsOpen) closeDrawer();
      closeLayerMenu();
    }
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
    if (!typing && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      triggerRefresh();
    }
  });

  window.addEventListener('resize', () => {
    redrawActiveSpark();
    fitMiniQuotes((state.payload.quotes || []).length);
    if (state.quotesOpen) renderQuoteModal();
    syncTabPill({ instant: true });
  });

  bindDrag();
}

function toggleLayerMenu() {
  const menu = $('#layerMenu');
  if (!menu.hidden) {
    closeLayerMenu();
    return;
  }
  menu.classList.remove('is-leaving');
  menu.hidden = false;
  $$('#layerMenu [data-layer]').forEach((b) => b.classList.toggle('on', b.dataset.layer === state.layer));
}

function closeLayerMenu() {
  const menu = $('#layerMenu');
  if (!menu || menu.hidden || menu.classList.contains('is-leaving')) return;
  menu.classList.add('is-leaving');
  let done = false;
  const finish = (e) => {
    if (done) return;
    if (e && e.target !== menu) return;
    done = true;
    menu.removeEventListener('animationend', finish);
    window.clearTimeout(finish._t);
    menu.hidden = true;
    menu.classList.remove('is-leaving');
  };
  finish._t = window.setTimeout(finish, prefersReducedMotion() ? 160 : 220);
  menu.addEventListener('animationend', finish);
}

async function chooseLayer(layer) {
  closeLayerMenu();
  if (!api) {
    state.layer = layer;
    renderStatus();
    toast(`演示模式：真实运行时会切换到「${layer === 'desktop' ? '贴在桌面' : layer === 'bottom' ? '置底' : '置顶'}」`);
    return;
  }
  try {
    state.layer = await api.setLayer(layer);
    state.embedded = layer === 'desktop' ? state.embedded : false;
    document.body.classList.toggle('embedded', state.embedded);
    renderStatus();
    toast(
      layer === 'desktop'
        ? '已切到贴桌面：压在壁纸之上、普通窗口之下；Win+D 后约 0.5 秒自愈'
        : layer === 'bottom'
          ? '已切换为置底模式'
          : '已切换为置顶模式'
    );
    if (state.settingsOpen) renderDrawer();
  } catch (err) {
    toast(`切换失败：${err.message}`);
  }
}

async function triggerRefresh() {
  if (state.demo) {
    const q = primaryQuote();
    if (q) {
      q.last = Number((q.last + (Math.random() - 0.5) * 2).toFixed(q.decimals ?? 2));
      renderGold();
    }
    toast('演示模式：真实运行时会从各站点抓取最新内容');
    return;
  }
  const icon = $('[data-act="refresh"]');
  icon?.classList.add('spinning');
  try {
    const res = await api.refresh();
    if (res && res.ok === false) toast(res.error || '刷新失败');
  } catch (err) {
    toast(`刷新失败：${err.message}`);
  } finally {
    icon?.classList.remove('spinning');
  }
}

function hideWindow() {
  if (api) api.hide();
  else toast('演示模式：真实运行时会收起到托盘');
}

function openData() {
  if (api) api.openDataDir();
  else toast('演示模式：真实运行时会打开 data 目录');
}

/* ------------------------------------------------------------------ */
/* 关注点标签条：横向滚轮 / 拖拽 / 边缘渐隐 / 箭头                    */
/* ------------------------------------------------------------------ */

const TOPICS_DRAG_THRESHOLD = 6;
let topicsSuppressClick = false;
let topicsHintsRaf = 0;

function topicsDragSuppressedClick() {
  if (!topicsSuppressClick) return false;
  topicsSuppressClick = false;
  return true;
}

function topicsOverflowMax(nav = $('#topics')) {
  if (!nav) return 0;
  return nav.scrollWidth - nav.clientWidth;
}

function updateTopicsScrollHints() {
  const shell = $('#topicsShell');
  const nav = $('#topics');
  const prev = $('#topicsPrev');
  const next = $('#topicsNext');
  if (!shell || !nav) return;

  const max = topicsOverflowMax(nav);
  const overflowing = max > 2;
  const canLeft = overflowing && nav.scrollLeft > 2;
  const canRight = overflowing && nav.scrollLeft < max - 2;

  shell.classList.toggle('is-overflowing', overflowing);
  nav.classList.toggle('can-scroll-left', canLeft);
  nav.classList.toggle('can-scroll-right', canRight);

  if (prev) prev.hidden = !canLeft;
  if (next) next.hidden = !canRight;
}

function scheduleTopicsScrollHints() {
  if (topicsHintsRaf) return;
  topicsHintsRaf = requestAnimationFrame(() => {
    topicsHintsRaf = 0;
    updateTopicsScrollHints();
  });
}

function scrollTopicsByPage(dir) {
  const nav = $('#topics');
  if (!nav) return;
  const amount = Math.max(120, Math.round(nav.clientWidth * 0.72)) * dir;
  if (prefersReducedMotion()) {
    nav.scrollLeft += amount;
    updateTopicsScrollHints();
    return;
  }
  nav.scrollBy({ left: amount, behavior: 'smooth' });
}

function bindTopicsScroller() {
  const shell = $('#topicsShell');
  const nav = $('#topics');
  const prev = $('#topicsPrev');
  const next = $('#topicsNext');
  if (!shell || !nav) return;

  let drag = null;
  let wheelTarget = null;
  let wheelRaf = 0;

  function normalizeWheelDelta(e) {
    let dx = e.deltaX;
    let dy = e.deltaY;
    if (e.deltaMode === 1) {
      dx *= 16;
      dy *= 16;
    } else if (e.deltaMode === 2) {
      dx *= nav.clientWidth;
      dy *= nav.clientWidth;
    }
    return { dx, dy };
  }

  function applyTopicsWheelDelta(delta) {
    const max = topicsOverflowMax(nav);
    if (max <= 2) return false;

    if (prefersReducedMotion()) {
      const nextLeft = Math.min(max, Math.max(0, nav.scrollLeft + delta));
      if (nextLeft === nav.scrollLeft) return false;
      nav.scrollLeft = nextLeft;
      return true;
    }

    if (wheelTarget == null) wheelTarget = nav.scrollLeft;
    const nextTarget = Math.min(max, Math.max(0, wheelTarget + delta));
    if (nextTarget === wheelTarget && Math.abs(nav.scrollLeft - nextTarget) < 0.5) return false;
    wheelTarget = nextTarget;

    if (!wheelRaf) {
      const step = () => {
        const cur = nav.scrollLeft;
        const diff = wheelTarget - cur;
        if (Math.abs(diff) < 0.6) {
          nav.scrollLeft = wheelTarget;
          wheelTarget = null;
          wheelRaf = 0;
          return;
        }
        // 触控板式缓动：快速跟上，尾部略软
        nav.scrollLeft = cur + diff * 0.42;
        wheelRaf = requestAnimationFrame(step);
      };
      wheelRaf = requestAnimationFrame(step);
    }
    return true;
  }

  nav.addEventListener(
    'wheel',
    (e) => {
      const max = topicsOverflowMax(nav);
      if (max <= 2) return;

      const { dx, dy } = normalizeWheelDelta(e);
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);
      // 触控板横滑用 deltaX；鼠标滚轮纵向映射为横向（无需按 Shift）
      const delta = absX > absY ? dx : dy;
      if (!delta) return;

      const moved = applyTopicsWheelDelta(delta);
      if (moved || absY >= absX) e.preventDefault();
    },
    { passive: false }
  );

  nav.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('.topics-nav-btn')) return;
    drag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startScroll: nav.scrollLeft,
      moved: false,
    };
  });

  nav.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const dx = e.clientX - drag.startX;
    if (!drag.moved) {
      if (Math.abs(dx) < TOPICS_DRAG_THRESHOLD) return;
      drag.moved = true;
      topicsSuppressClick = true;
      nav.classList.add('is-dragging');
      try {
        nav.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    }
    // 拖拽过程中取消惯性滚轮动画，避免抢滚动位置
    if (wheelRaf) {
      cancelAnimationFrame(wheelRaf);
      wheelRaf = 0;
      wheelTarget = null;
    }
    nav.scrollLeft = drag.startScroll - dx;
  });

  const endTopicsDrag = (e) => {
    if (!drag) return;
    if (e && e.pointerId != null && e.pointerId !== drag.pointerId) return;
    const moved = drag.moved;
    drag = null;
    nav.classList.remove('is-dragging');
    if (moved) {
      // 等浏览器派发完 click 再清抑制标记（由 topicsDragSuppressedClick 消费）
      requestAnimationFrame(() => {
        setTimeout(() => {
          topicsSuppressClick = false;
        }, 0);
      });
    }
  };

  nav.addEventListener('pointerup', endTopicsDrag);
  nav.addEventListener('pointercancel', endTopicsDrag);

  prev?.addEventListener('click', () => scrollTopicsByPage(-1));
  next?.addEventListener('click', () => scrollTopicsByPage(1));

  nav.addEventListener('scroll', scheduleTopicsScrollHints, { passive: true });
  window.addEventListener('resize', scheduleTopicsScrollHints);

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(scheduleTopicsScrollHints);
    ro.observe(nav);
    ro.observe(shell);
  }

  updateTopicsScrollHints();
}

/* 自定义拖动：嵌进桌面层之后窗口不是顶层窗口，系统拖拽失效 */
function bindDrag() {
  const bar = $('#topbar');
  let active = false;
  bar.addEventListener('pointerdown', (e) => {
    if (!state.embedded) return;
    if (e.button !== 0) return;
    if (e.target.closest('button, .topics-shell, .topics, .clock, a, input, select')) return;
    active = true;
    bar.setPointerCapture(e.pointerId);
    api?.dragStart();
  });
  window.addEventListener('pointermove', () => {
    if (active) api?.dragMove();
  });
  window.addEventListener('pointerup', () => {
    if (!active) return;
    active = false;
    api?.dragEnd();
  });
}

/* ------------------------------------------------------------------ */
/* 设置抽屉                                                            */
/* ------------------------------------------------------------------ */

let drawerLeaving = false;

async function openDrawer() {
  const drawer = $('#drawer');
  const scrim = $('#scrim');
  if (drawerLeaving) {
    drawer.classList.remove('is-leaving');
    scrim.classList.remove('is-leaving');
    drawerLeaving = false;
  }
  state.settingsOpen = true;
  drawer.hidden = false;
  scrim.hidden = false;
  // 重新触发进入动画（hidden 切回时浏览器会重放；减弱动效下 CSS 会改成短淡入）
  drawer.style.animation = 'none';
  scrim.style.animation = 'none';
  void drawer.offsetWidth;
  drawer.style.animation = '';
  scrim.style.animation = '';
  await ensureBareTopicsFilled({ toastNames: 'auto', silentIfNone: true });
  renderDrawer();
  discoverBareTopics({ silentIfNone: true }).then(() => {
    if (state.settingsOpen) renderDrawer();
  });
}

function closeDrawer() {
  const drawer = $('#drawer');
  const scrim = $('#scrim');
  if (!state.settingsOpen || drawerLeaving || drawer.hidden) return;
  state.settingsOpen = false;
  drawerLeaving = true;
  drawer.classList.add('is-leaving');
  scrim.classList.add('is-leaving');
  let done = false;
  const finish = (e) => {
    if (done) return;
    if (e && e.target !== drawer) return;
    done = true;
    drawer.removeEventListener('animationend', finish);
    window.clearTimeout(finish._t);
    drawer.hidden = true;
    scrim.hidden = true;
    drawer.classList.remove('is-leaving');
    scrim.classList.remove('is-leaving');
    drawerLeaving = false;
  };
  // 透明窗/减弱动效时 animationend 偶发不触发，超时兜底避免抽屉卡死
  finish._t = window.setTimeout(finish, prefersReducedMotion() ? 180 : 320);
  drawer.addEventListener('animationend', finish);
}

function allSources() {
  const out = [];
  for (const [id, s] of Object.entries(state.catalog || {})) out.push({ id, ...s });
  for (const f of state.config?.customFeeds || []) {
    out.push({ id: f.id, name: f.name, accent: f.accent || '#8ab4ff', note: f.url, disabled: false, custom: true });
  }
  return out;
}

/** 按关注点名称推荐源（共享 lib/suggestSources.js；无高置信匹配时返回空，禁止通识兜底）。 */
function suggestSourcesForTopicName(name = '', catalog) {
  const list = catalog || allSources();
  const shared = globalThis.DeskBriefSuggest?.suggestSourcesForTopicName;
  if (typeof shared === 'function') return shared(name, list);
  // 脚本未加载时也不要乱塞源
  return [];
}

function suggestSources(name = '') {
  return suggestSourcesForTopicName(name, allSources());
}

/**
 * 给「未选源」关注点按名称自动勾选内置高置信源；返回被回填的名称列表。
 * @param {{ toastNames?: string[]|'auto'|null, silentIfNone?: boolean }} [opts]
 */
async function ensureBareTopicsFilled(opts = {}) {
  const topics = state.config?.topics || [];
  const bare = topics.filter((t) => !(t.sources || []).length);
  if (!bare.length) return [];

  const next = topics.map((t) => {
    if ((t.sources || []).length) return t;
    const sources = suggestSources(t.name);
    if (!sources.length) return t;
    return { ...t, sources, autoSources: true };
  });
  const filled = next.filter((t, i) => !(topics[i].sources || []).length && (t.sources || []).length);
  if (!filled.length) return [];

  await patchConfig({ topics: next });
  const names = filled.map((t) => t.name);
  const toastNames = opts.toastNames === 'auto' ? names : opts.toastNames;
  if (toastNames && toastNames.length) {
    const label = toastNames.map((n) => `「${n}」`).join('、');
    toast(`已按名称为 ${label} 自动勾选匹配数据源，可在设置里改`);
  } else if (!opts.silentIfNone) {
    toast(`已按名称自动勾选 ${names.length} 个关注点的匹配数据源`);
  }
  return names;
}

/**
 * 对仍无源的关注点跑发现流程（主题包 + 豆瓣/公开检索 + 可选 Ollama）。
 * @param {{ topicIds?: string[], silentIfNone?: boolean }} [opts]
 */
async function discoverBareTopics(opts = {}) {
  if (state.demo || !api?.discoverSources) return [];
  const want = new Set(opts.topicIds || []);
  const bare = (state.config?.topics || []).filter((t) => {
    if ((t.sources || []).length) return false;
    if (want.size && !want.has(t.id)) return false;
    return true;
  });
  if (!bare.length) return [];

  const found = [];
  for (const topic of bare) {
    state.discovering = { topicId: topic.id, name: topic.name };
    renderStream({ animate: false });
    renderDrawer();
    try {
      const result = await api.discoverSources({ name: topic.name, topicId: topic.id, apply: true });
      if (result?.config) state.config = result.config;
      if (result?.ok && result.sourceIds?.length) {
        found.push({ name: topic.name, names: result.names || result.sourceIds, reason: result.reason });
        const label = (result.names || result.sourceIds).map((n) => `「${n}」`).join('、');
        toast(`「${topic.name}」已找到相关源：${label}`);
      }
    } catch (err) {
      console.warn('[discover]', topic.name, err);
    } finally {
      state.discovering = null;
      renderStream({ animate: false });
      if (state.settingsOpen) renderDrawer();
    }
  }
  if (!found.length && !opts.silentIfNone) {
    toast('已尝试检索，暂未找到可用相关源；可手动添加自定义 RSS');
  }
  return found;
}

/** 为单个关注点按名称发现并写入源（新建后立刻调用） */
async function discoverAndAttachTopic(topicId, name) {
  if (state.demo || !api?.discoverSources) return null;
  state.discovering = { topicId, name };
  renderStream({ animate: false });
  try {
    const result = await api.discoverSources({ name, topicId, apply: true });
    if (result?.config) state.config = result.config;
    if (result?.ok && result.sourceIds?.length) {
      const label = (result.names || result.sourceIds).map((n) => `「${n}」`).join('、');
      toast(`「${name}」已找到相关源：${label}`);
    } else {
      toast(`「${name}」已尝试检索，未找到可用相关源；请添加自定义 RSS`);
    }
    return result;
  } catch (err) {
    toast(`检索失败：${err.message || err}`);
    return null;
  } finally {
    state.discovering = null;
    renderStream({ animate: false });
    if (state.settingsOpen) renderDrawer();
  }
}

let newTopicSourcesTouched = false;

function selectedNewTopicSources() {
  return $$('#newTopicSources .chip.on')
    .map((el) => el.dataset.source)
    .filter(Boolean);
}

function renderNewTopicSourceChips(selected) {
  const box = $('#newTopicSources');
  if (!box) return;
  const sources = allSources().filter((s) => !s.disabled);
  const chosen = new Set(selected);
  box.innerHTML = sources
    .map(
      (s) => `<button type="button" class="chip${chosen.has(s.id) ? ' on' : ''}" style="--c:${s.accent || '#7aa2ff'}"
        data-type="newtopic-chip" data-source="${esc(s.id)}" title="${esc(s.note || '')}">
        <span class="chip-dot"></span>${esc(s.name)}
      </button>`
    )
    .join('');
  const hint = $('#newTopicHint');
  if (hint) {
    const name = ($('#newTopicInput')?.value || '').trim();
    const exam =
      name &&
      typeof globalThis.DeskBriefSuggest?.isExamTopicName === 'function' &&
      globalThis.DeskBriefSuggest.isExamTopicName(name);
    if (!name) {
      hint.textContent = '输入名称后显示高置信匹配源；无内置命中时会自动检索相关 RSS。';
    } else if (!selected.length) {
      hint.textContent = exam
        ? '未识别到匹配的内置源。创建后会再检索；也可先添加相关 RSS，勿挂通识源充数。'
        : '未识别到内置源。创建后将自动检索相关订阅；也可先手动勾选或稍后添加自定义 RSS。';
    } else if (exam) {
      hint.textContent = '已按名称推荐相关源，可改；不要勾选无关的通识源。';
    } else {
      hint.textContent = '已按名称匹配到内置源，可改；确认后才会开始抓取。';
    }
  }
}

function renderDrawer() {
  const c = state.config;
  if (!c) return;
  const sources = allSources();

  const topicHTML = (c.topics || [])
    .map((t) => {
      const on = sources.filter((s) => (t.sources || []).includes(s.id));
      const off = sources.filter((s) => !(t.sources || []).includes(s.id));
      const chipHTML = (s) => `<button class="chip${(t.sources || []).includes(s.id) ? ' on' : ''}" style="--c:${s.accent || '#7aa2ff'}"
              data-type="chip" data-topic="${t.id}" data-source="${s.id}" ${s.disabled ? 'disabled' : ''} title="${esc(s.note || '')}">
              <span class="chip-dot"></span>${esc(s.name)}${s.disabled ? '（暂停）' : ''}
            </button>`;
      // 只显示已订阅的源，其余收进「更多源」，避免九个关注点把抽屉撑成几百行
      const chips =
        on.map(chipHTML).join('') +
        (off.length
          ? `<button class="chip chip-more" data-type="more-src" data-n="${off.length}">＋ 更多源 (${off.length})</button><span class="chips-extra">${off.map(chipHTML).join('')}</span>`
          : '');
      const bare = !(t.sources || []).length;
      const auto = Boolean(t.autoSources) && !bare;
      const examLike =
        typeof globalThis.DeskBriefSuggest?.isExamTopicName === 'function'
          ? globalThis.DeskBriefSuggest.isExamTopicName(t.name)
          : /考公|高考|研究生|教育考试|四六级|专升本|公务员|招生/.test(String(t.name || ''));
      const hasNonDedicated = (t.sources || []).some((sid) => {
        if (typeof globalThis.DeskBriefSuggest?.isDedicatedSourceForTopic === 'function') {
          return !globalThis.DeskBriefSuggest.isDedicatedSourceForTopic(sid, t.name, t);
        }
        return false;
      });
      const autoHint = examLike
        ? '已按名称推荐相关源；列表会按标题 / 摘要关键词过滤。无合适源时请添加自定义 RSS，勿挂通识源充数。'
        : '已按名称匹配到内置源，可改；没有真正相关的源时请在下方添加自定义 RSS。微博热搜请用「全网热榜」。';
      const discovering =
        state.discovering &&
        (state.discovering.topicId === t.id || state.discovering.name === t.name);
      const bareHint = discovering
        ? `正在为「${t.name}」查找数据源…`
        : examLike
          ? '已尝试检索。请添加相关 RSS，或勾选下方推荐芯片；空着比灌不相关内容更好。'
          : '已尝试按名称检索相关源。仍空时可添加自定义 RSS 并勾选到此关注点；系统不会用通识源充数。';
      const discHint =
        t.discoverMeta?.names?.length
          ? `检索到：${t.discoverMeta.names.join('、')}${t.discoverMeta.reason ? `（${t.discoverMeta.reason}）` : ''}`
          : '';
      return `<div class="topic-editor${bare ? ' bare' : ''}${bare || auto || discovering ? ' expanded' : ''}${auto ? ' auto-suggested' : ''}">
        <div class="te-head" style="--c:${t.accent || '#7aa2ff'}">
          <span class="te-swatch"></span>
          <span class="te-name">${esc(t.name)}</span>
          ${
            discovering
              ? '<span class="te-warn">查找中…</span>'
              : bare
                ? '<span class="te-warn">请添加相关 RSS</span>'
                : auto
                  ? '<span class="te-rec">已匹配</span>'
                  : ''
          }
          <button class="switch te-toggle${t.enabled === false ? '' : ' on'}" data-type="topic" data-topic="${t.id}" aria-label="启用关注点"></button>
        </div>
        ${
          bare || discovering
            ? `<div class="te-hint">${bareHint}</div>`
            : auto
              ? `<div class="te-hint te-hint-rec">${discHint || autoHint}</div>`
              : examLike || hasNonDedicated
                ? `<div class="te-hint">${
                    examLike
                      ? '已启用关键词过滤；仅显示命中标题 / 摘要关键词的条目。'
                      : '已挂非专用源：仅显示标题/摘要命中关注点名称的条目。请优先添加真正相关的自定义 RSS。'
                  }</div>`
                : ''
        }
        <div class="chips">${chips}</div>
      </div>`;
    })
    .join('');

  const feedHTML = (c.customFeeds || [])
    .map(
      (f) => `<div class="feed-item">
        <span class="fi-name">${esc(f.name)}</span>
        <span class="fi-url">${esc(f.url)}</span>
        <button data-type="rmfeed" data-id="${esc(f.id)}" title="删除">✕</button>
      </div>`
    )
    .join('');

  const layerSeg = [
    ['desktop', '贴桌面'],
    ['bottom', '置底'],
    ['float', '置顶'],
  ]
    .map(([v, label]) => `<button data-type="layer" data-value="${v}" class="${state.layer === v ? 'on' : ''}">${label}</button>`)
    .join('');

  const sizeSeg = [
    ['compact', '紧凑', 900, 620],
    ['normal', '标准', 1120, 740],
    ['wide', '宽屏', 1320, 820],
  ]
    .map(
      ([v, label, w, h]) =>
        `<button data-type="size" data-value="${v}" data-w="${w}" data-h="${h}">${label}</button>`
    )
    .join('');

  $('#drawerBody').innerHTML = `
    <section class="group">
      <h4 class="group-title">关注点</h4>
      ${topicHTML}
      <button class="btn-line" data-type="addtopic">＋ 新增关注点</button>
    </section>

    <section class="group">
      <h4 class="group-title">再盯一个 RSS</h4>
      ${feedHTML || '<div class="card-note">还没有自定义源。填名称和 RSS 地址即可加入，然后在上面的关注点里勾选它。</div>'}
      <div class="feed-form">
        <input type="text" id="feedName" placeholder="名称" />
        <input type="url" id="feedUrl" placeholder="https://example.com/feed" />
        <button data-type="addfeed">添加</button>
      </div>
    </section>

    <section class="group">
      <h4 class="group-title">行情自选</h4>
      <p class="quote-hint">勾选显示在右栏；美股代码形如 <code>gb_nvda</code>，A 股如 <code>sh600519</code>。右栏点「放大」看完整表。</p>
      <div class="quote-pick-grid">
        ${(() => {
          const enabled = new Set(c.quotes || []);
          const { builtin, custom } = quoteCatalogEntries();
          const pick = (m) => {
            const on = enabled.has(m.key);
            return `<button type="button" class="quote-pick${on ? ' on' : ''}" data-type="quote-toggle" data-key="${esc(m.key)}" title="${esc(m.key)}">
              <span class="qp-check"></span>
              <span class="qp-name">${esc(m.name)}</span>
              <span class="qp-key">${esc(m.key)}</span>
            </button>`;
          };
          return builtin.map(pick).join('') + custom.map(pick).join('');
        })()}
      </div>
      ${
        (c.customQuotes || []).length
          ? `<div style="margin-top:8px;display:flex;flex-direction:column;gap:4px">${(c.customQuotes || [])
              .map(
                (f) => `<div class="feed-item">
                  <span class="fi-name">${esc(f.name)}</span>
                  <span class="fi-url">${esc(f.key)}</span>
                  <button data-type="rmquote" data-key="${esc(f.key)}" title="删除">✕</button>
                </div>`
              )
              .join('')}</div>`
          : ''
      }
      <div class="feed-form" style="margin-top:10px">
        <input type="text" id="quoteCodeInput" placeholder="代码 gb_amzn" spellcheck="false" />
        <input type="text" id="quoteNameInput" placeholder="名称（可选）" />
        <button data-type="addquote">添加</button>
      </div>
      <div class="row" style="margin-top:10px">
        <span class="row-label">异动阈值<small>|涨跌幅|≥此值显示胶囊</small></span>
        <select data-type="moverPctThreshold">
          ${[2, 3, 5, 8].map((n) => `<option value="${n}" ${Number(c.moverPctThreshold ?? 3) === n ? 'selected' : ''}>${n}%</option>`).join('')}
        </select>
      </div>
    </section>

    <section class="group" id="weatherSettings">
      <h4 class="group-title">本地天气</h4>
      <p class="quote-hint">底栏右侧显示温度与现象；默认北京（39.90, 116.41）。可搜索或输入城市名，写入 <code>data/config.json</code>。</p>
      <div class="about-line"><span>当前</span><b id="weatherNowNote">${esc(c.weatherProvince ? `${c.weatherProvince} · ${c.weatherCity || '北京'}` : c.weatherCity || '北京')}</b></div>
      <div class="about-line"><span>状态</span><b id="weatherStatusNote">${esc(weatherStatusHint(state.weather))}</b></div>
      <div class="feed-form" style="margin-top:10px">
        <input type="text" id="weatherCityInput" placeholder="城市名，如 北京 / 上海" maxlength="20" value="${esc(c.weatherCity || '北京')}" spellcheck="false" />
        <button data-type="weather-search">搜索</button>
        <button data-type="weather-apply">应用</button>
      </div>
      <div class="weather-suggest" id="weatherSuggest"></div>
      <div class="row" style="margin-top:10px">
        <span class="row-label">天气刷新<small>与行情错开，30–60 分钟</small></span>
        <select data-type="weatherMinutes">
          ${[30, 45, 60].map((m) => `<option value="${m}" ${Number(c.weatherMinutes ?? 45) === m ? 'selected' : ''}>${m} 分钟</option>`).join('')}
        </select>
      </div>
      <div class="row">
        <span class="row-label">立即刷新天气</span>
        <button class="btn-line" style="width:auto;padding:5px 12px" data-type="weather-refresh">拉取</button>
      </div>
    </section>

    <section class="group">
      <h4 class="group-title">节奏</h4>
      <div class="row">
        <span class="row-label">内容刷新<small>抓取 RSS / 官网列表</small></span>
        <select data-type="refreshMinutes">
          ${[2, 5, 10, 15, 30, 60].map((m) => `<option value="${m}" ${Number(c.refreshMinutes) === m ? 'selected' : ''}>${m} 分钟</option>`).join('')}
        </select>
      </div>
      <div class="row">
        <span class="row-label">行情刷新<small>新浪行情接口</small></span>
        <select data-type="quoteSeconds">
          ${[30, 60, 120, 300].map((s) => `<option value="${s}" ${Number(c.quoteSeconds) === s ? 'selected' : ''}>${s < 60 ? `${s} 秒` : `${s / 60} 分钟`}</option>`).join('')}
        </select>
      </div>
    </section>

    <section class="group">
      <h4 class="group-title">窗口</h4>
      <div class="row">
        <span class="row-label">透明度</span>
        <div style="display:flex;align-items:center;gap:9px">
          <input type="range" min="45" max="100" value="${Math.round((c.opacity ?? 1) * 100)}" data-type="opacity" />
          <span class="row-label" style="min-width:30px;text-align:right" id="opacityVal">${Math.round((c.opacity ?? 1) * 100)}%</span>
        </div>
      </div>
      <div class="row">
        <span class="row-label">明暗主题<small>浅色适合白天看</small></span>
        <div class="seg">
          <button data-type="theme" data-value="dark" class="${state.theme === 'dark' ? 'on' : ''}">深色</button>
          <button data-type="theme" data-value="light" class="${state.theme === 'light' ? 'on' : ''}">浅色</button>
        </div>
      </div>
      <div class="row">
        <span class="row-label">层级<small>贴桌面：Win+D 后会自动回到桌面层</small></span>
        <div class="seg">${layerSeg}</div>
      </div>
      <div class="row">
        <span class="row-label">尺寸</span>
        <div class="seg">${sizeSeg}</div>
      </div>
      <div class="row">
        <span class="row-label">自动翻译<small>英文条目 → 中文（本地 Ollama 优先）</small></span>
        <button class="switch${c.autoTranslate !== false ? ' on' : ''}" data-type="autotranslate"></button>
      </div>
      <div class="row">
        <span class="row-label">附带原文<small>译文下方显示英文</small></span>
        <button class="switch${c.showOriginal ? ' on' : ''}" data-type="showoriginal"></button>
      </div>
      <div class="row">
        <span class="row-label">开机自启<small>登录后自动打开</small></span>
        <button class="switch${c.openAtLogin ? ' on' : ''}" data-type="autostart"></button>
      </div>
      <div class="row">
        <span class="row-label">快速启动</span>
        <button class="btn-line" style="width:auto;padding:5px 12px" data-type="desktop-shortcut">创建桌面快捷方式</button>
      </div>
      <div class="row">
        <span class="row-label">位置</span>
        <button class="btn-line" style="width:auto;padding:5px 12px" data-type="resetpos">回到右上角</button>
      </div>
    </section>

    <section class="group">
      <h4 class="group-title">数据</h4>
      <div class="about-line"><span>配置文件</span><b>data/config.json</b></div>
      <div class="about-line"><span>缓存</span><b>data/cache.json</b></div>
      <div class="row" style="padding-top:8px">
        <button class="btn-line" data-type="opendata">打开数据目录</button>
      </div>
    </section>

    <section class="group">
      <h4 class="group-title">数据源健康 <span class="group-note" id="healthNote"></span></h4>
      <div class="health" id="healthList"></div>
    </section>

    <section class="group">
      <h4 class="group-title">关于</h4>
      <div class="about-line"><span>版本</span><b>Desk Brief v${esc(state.meta.version || '0.1.0')}</b></div>
      <div class="about-line"><span>界面</span><b>Electron ${esc(String(state.meta.electron || '33'))} · 无边框透明窗口</b></div>
      <div class="about-line"><span>当前模式</span><b>${state.demo ? '演示数据' : '实时抓取'}${state.embedded ? ' · 已贴入桌面层' : ''}</b></div>
      <div class="about-line"><span>快捷键</span><b>Ctrl+Alt+B 显隐 · Ctrl+Alt+R 刷新</b></div>
    </section>
  `;

  bindDrawerEvents();
  renderHealth();
}

function bindDrawerEvents() {
  const body = $('#drawerBody');
  // 用属性挂载而不是 addEventListener：抽屉每次重绘不会叠加监听
  body.onchange = async (e) => {
    const el = e.target;
    const type = el.dataset.type;
    if (!type) return;
    if (type === 'refreshMinutes') await patchConfig({ refreshMinutes: Number(el.value) });
    if (type === 'quoteSeconds') await patchConfig({ quoteSeconds: Number(el.value) });
    if (type === 'moverPctThreshold') await patchConfig({ moverPctThreshold: Number(el.value) });
    if (type === 'weatherMinutes') await patchConfig({ weatherMinutes: Number(el.value) });
  };

  body.onkeydown = (e) => {
    if (e.target.id === 'newTopicInput' && e.key === 'Enter') {
      e.preventDefault();
      $('#drawerBody [data-type="addtopic-ok"]')?.click();
    }
    if ((e.target.id === 'quoteCodeInput' || e.target.id === 'quoteNameInput') && e.key === 'Enter') {
      e.preventDefault();
      addCustomQuoteFromForm();
    }
    if (e.target.id === 'weatherCityInput' && e.key === 'Enter') {
      e.preventDefault();
      applyWeatherCityFromForm();
    }
  };

  body.oninput = (e) => {
    if (e.target.dataset.type === 'opacity') {
      const v = Number(e.target.value);
      $('#opacityVal').textContent = `${v}%`;
      clearTimeout(bindDrawerEvents._opacityTimer);
      bindDrawerEvents._opacityTimer = setTimeout(() => patchConfig({ opacity: v / 100 }), 180);
      return;
    }
    if (e.target.id === 'newTopicInput') {
      if (!newTopicSourcesTouched) {
        renderNewTopicSourceChips(suggestSources(e.target.value));
      } else {
        const hint = $('#newTopicHint');
        if (hint) hint.textContent = '已按你的勾选保留；至少勾选一个源才会开始抓取。';
      }
    }
  };

  body.onclick = async (e) => {
    const el = e.target.closest('[data-type]');
    if (!el) return;
    const type = el.dataset.type;

    if (type === 'topic') {
      const id = el.dataset.topic;
      const topics = (state.config.topics || []).map((t) => (t.id === id ? { ...t, enabled: t.enabled === false } : t));
      el.classList.toggle('on', topics.find((t) => t.id === id)?.enabled !== false);
      await patchConfig({ topics });
      return;
    }

    if (type === 'more-src') {
      const editor = el.closest('.topic-editor');
      if (editor) {
        const expanded = editor.classList.toggle('expanded');
        el.textContent = expanded ? '收起未选中的源' : `＋ 更多源 (${el.dataset.n})`;
      }
      return;
    }

    if (type === 'newtopic-chip') {
      el.classList.toggle('on');
      newTopicSourcesTouched = true;
      return;
    }

    if (type === 'quote-toggle') {
      await toggleQuoteEnabled(el.dataset.key);
      return;
    }

    if (type === 'addquote') {
      await addCustomQuoteFromForm();
      return;
    }

    if (type === 'rmquote') {
      await removeCustomQuote(el.dataset.key);
      return;
    }

    if (type === 'weather-search') {
      await searchWeatherCitiesFromForm();
      return;
    }

    if (type === 'weather-apply') {
      await applyWeatherCityFromForm();
      return;
    }

    if (type === 'weather-refresh') {
      await refreshWeatherNow();
      return;
    }

    if (type === 'weather-pick') {
      const city = el.dataset.city || '';
      const province = el.dataset.province || '';
      const input = $('#weatherCityInput');
      if (input) input.value = city;
      await applyWeatherCity(city, province);
      return;
    }

    if (type === 'chip') {
      const tid = el.dataset.topic;
      const sid = el.dataset.source;
      const topic = (state.config.topics || []).find((t) => t.id === tid);
      const has = (topic?.sources || []).includes(sid);
      // 微博热搜只留给「全网热榜」类关注点，避免兴趣类关注点串台
      if (!has && sid === 'weibo') {
        const hotOk =
          tid === 'hot' ||
          (typeof globalThis.DeskBriefSuggest?.isHotListTopicName === 'function' &&
            globalThis.DeskBriefSuggest.isHotListTopicName(topic?.name));
        if (!hotOk) {
          toast('微博热搜请放到「全网热榜」；其它关注点请换相关源或自定义 RSS');
          return;
        }
      }
      const topics = (state.config.topics || []).map((t) => {
        if (t.id !== tid) return t;
        const on = (t.sources || []).includes(sid);
        const nextSources = on ? (t.sources || []).filter((s) => s !== sid) : [...(t.sources || []), sid];
        // 用户手动改勾选后去掉「自动推荐」标记
        const next = { ...t, sources: nextSources };
        delete next.autoSources;
        return next;
      });
      const next = topics.find((t) => t.id === tid);
      if (next && !(next.sources || []).length) {
        toast('至少保留一个数据源，否则这个关注点不会抓取');
        return;
      }
      await patchConfig({ topics });
      renderDrawer();
      return;
    }

    if (type === 'layer') {
      await chooseLayer(el.dataset.value);
      return;
    }

    if (type === 'theme') {
      applyTheme(el.dataset.value, { persist: true });
      renderDrawer();
      toast(el.dataset.value === 'light' ? '已切换到浅色主题' : '已切换到深色主题', 1600);
      return;
    }

    if (type === 'size') {
      if (api?.setPresetSize) {
        await api.setPresetSize(Number(el.dataset.w), Number(el.dataset.h));
        toast('窗口尺寸已更新');
      } else {
        toast('演示模式：此处会改变窗口尺寸');
      }
      return;
    }

    if (type === 'autotranslate') {
      const next = state.config.autoTranslate === false;
      el.classList.toggle('on', next);
      await patchConfig({ autoTranslate: next });
      renderStream({ animate: false });
      toast(next ? '已开启自动翻译' : '已关闭自动翻译');
      return;
    }

    if (type === 'showoriginal') {
      const next = state.config.showOriginal !== true;
      el.classList.toggle('on', next);
      await patchConfig({ showOriginal: next });
      renderStream({ animate: false });
      toast(next ? '将附带显示原文' : '已隐藏原文');
      return;
    }

    if (type === 'autostart') {
      const next = state.config.openAtLogin !== true;
      el.classList.toggle('on', next);
      await patchConfig({ openAtLogin: next });
      toast(next ? '已开启开机自启' : '已关闭开机自启');
      return;
    }

    if (type === 'desktop-shortcut') {
      if (api?.createDesktopShortcut) {
        const result = await api.createDesktopShortcut();
        toast(result?.ok ? '桌面快捷方式已创建' : `快捷方式失败：${result?.error || '未知错误'}`);
      } else {
        toast('演示模式：此处会在桌面生成快捷方式');
      }
      return;
    }

    if (type === 'resetpos') {
      if (api?.resetPosition) {
        await api.resetPosition();
        toast('已回到右上角');
      } else {
        toast('演示模式：此处会把窗口移回右上角');
      }
      return;
    }

    if (type === 'opendata') {
      openData();
      return;
    }

    if (type === 'addfeed') {
      const name = $('#feedName')?.value.trim();
      const url = $('#feedUrl')?.value.trim();
      if (!name || !url) return toast('请填写名称和 RSS 地址');
      if (!/^https?:\/\//i.test(url)) return toast('RSS 地址需要以 http(s):// 开头');
      const id = `custom-${Math.random().toString(36).slice(2, 8)}`;
      const customFeeds = [...(state.config.customFeeds || []), { id, name, url, accent: '#8ab4ff' }];
      // 当前停在某个关注点标签时，自动挂上去；在「关注流」则挂到最近一个启用关注点
      let attachId = state.filter !== 'all' ? state.filter : null;
      if (!attachId || !(state.config.topics || []).some((t) => t.id === attachId && t.enabled !== false)) {
        const enabled = (state.config.topics || []).filter((t) => t.enabled !== false);
        attachId = enabled.length ? enabled[enabled.length - 1].id : null;
      }
      const topics = (state.config.topics || []).map((t) =>
        t.id === attachId ? { ...t, sources: [...new Set([...(t.sources || []), id])] } : t
      );
      const attached = (state.config.topics || []).find((t) => t.id === attachId);
      await patchConfig({ customFeeds, topics });
      renderDrawer();
      toast(attached ? `已添加「${name}」，并挂到「${attached.name}」` : `已添加「${name}」，请在关注点里勾选它`);
      return;
    }

    if (type === 'rmfeed') {
      const id = el.dataset.id;
      const customFeeds = (state.config.customFeeds || []).filter((f) => f.id !== id);
      const topics = (state.config.topics || []).map((t) => ({ ...t, sources: (t.sources || []).filter((s) => s !== id) }));
      await patchConfig({ customFeeds, topics });
      renderDrawer();
      toast('已删除');
      return;
    }

    if (type === 'addtopic') {
      if ($('#newTopicForm')) {
        $('#newTopicInput')?.focus();
        return;
      }
      newTopicSourcesTouched = false;
      const form = document.createElement('div');
      form.className = 'new-topic-form';
      form.id = 'newTopicForm';
      form.innerHTML = `
        <div class="feed-form">
          <input type="text" id="newTopicInput" placeholder="关注点名称，例如「半导体」「某位作家」" maxlength="18" />
          <button data-type="addtopic-ok">新增</button>
        </div>
        <div class="new-topic-hint" id="newTopicHint">输入名称后显示高置信匹配源；无内置命中时会自动检索相关 RSS。</div>
        <div class="chips" id="newTopicSources"></div>`;
      el.parentElement.insertBefore(form, el);
      renderNewTopicSourceChips(suggestSources(''));
      $('#newTopicInput').focus();
      return;
    }

    if (type === 'addtopic-ok') {
      const input = $('#newTopicInput');
      const name = input?.value.trim();
      if (!name) {
        input?.focus();
        return toast('先写个名字');
      }
      let sources = selectedNewTopicSources();
      const suggested = suggestSources(name);
      // 未手动改芯片时：只用高置信推荐；无匹配则允许空源创建，随后异步检索
      if (!sources.length && !newTopicSourcesTouched) sources = suggested;
      const autoSources = sources.length > 0 && (!newTopicSourcesTouched || sources.join() === suggested.join());
      const accents = ['#7aa2ff', '#e0b25f', '#6fd3c0', '#ff8a5c', '#ff7a90', '#a9b4c6'];
      const id = `topic-${Math.random().toString(36).slice(2, 7)}`;
      const topics = [
        ...(state.config.topics || []),
        {
          id,
          name,
          accent: accents[(state.config.topics || []).length % accents.length],
          sources,
          enabled: true,
          ...(autoSources ? { autoSources: true } : {}),
        },
      ];
      await patchConfig({ topics });
      state.filter = id;
      renderDrawer();
      renderTopics({ movePill: true });
      renderStream({ animate: false });
      if (!sources.length) {
        toast(`已新增「${name}」，正在查找相关数据源…`);
        await discoverAndAttachTopic(id, name);
      } else {
        toast(
          autoSources
            ? `已新增「${name}」，已按名称匹配 ${sources.length} 个源（可改）`
            : `已新增「${name}」，正在抓取 ${sources.length} 个源`
        );
      }
      return;
    }
  };
}

async function patchConfig(patch) {
  if (api?.saveConfig) {
    try {
      state.config = await api.saveConfig(patch);
    } catch (err) {
      toast(`保存失败：${err.message}`);
      return;
    }
  } else {
    state.config = deepMergeLocal(state.config, patch);
    if (patch?.customQuotes) {
      const nextMeta = { ...(state.quotesMeta || {}) };
      for (const [k, v] of Object.entries(nextMeta)) {
        if (v && v.custom) delete nextMeta[k];
      }
      for (const q of patch.customQuotes) {
        if (!q?.key) continue;
        nextMeta[q.key] = {
          key: q.key,
          name: q.name || q.key,
          unit: q.unit || '',
          decimals: q.decimals ?? 2,
          accent: q.accent || '#8ab4ff',
          custom: true,
          group: 'custom',
          pageUrl: q.pageUrl || '',
        };
      }
      state.quotesMeta = nextMeta;
    }
  }
  state.layer = state.config.layer || state.layer;
  renderTopics();
  renderStream({ animate: false });
  renderDensePanels();
  if (patch?.quotes || patch?.customQuotes || patch?.primaryQuote || patch?.moverPctThreshold != null) {
    renderGold();
    if (state.quotesOpen) renderQuoteModal();
  }
  renderDailyLine();
  renderStatus();
}

window.addEventListener('DOMContentLoaded', () => {
  bindInteractions();
  boot();
});

/* 演示模式下浏览器窗口尺寸变化时重绘走势图 */
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) renderStatus();
});
