'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CATALOG, sanitizeCustomQuote } = require('./sources');
const {
  suggestSourcesForTopicName,
  isHotListTopicName,
  isExamTopicName,
  isExamUnrelatedSource,
  looksLikePollutedGeneralFill,
} = require('./suggestSources');

/** 微博热搜只允许挂在「热榜」类关注点上（id=hot 或名称含热榜/热搜等） */
function allowsWeiboSource(topic) {
  if (!topic) return false;
  if (topic.id === 'hot') return true;
  return isHotListTopicName(topic.name || topic.id);
}

/**
 * 规范化关注点 sources：去重、非热榜剥离 weibo、招考类剥离假相关、
 * autoSources / 通识兜底错配按高置信重绑（无匹配则清空，禁止灌 sspai 等）。
 * @returns {{ topics: object[], dirty: boolean, autoFilledNames: string[], strippedWeiboNames: string[], migratedExamNames: string[], clearedFakeNames: string[] }}
 */
function normalizeTopics(topics, catalogForSuggest) {
  const autoFilledNames = [];
  const strippedWeiboNames = [];
  const migratedExamNames = [];
  const clearedFakeNames = [];
  let dirty = false;
  const next = (Array.isArray(topics) ? topics : [])
    .filter((t) => t && typeof t.id === 'string' && t.id)
    .map((t) => {
      let sources = [...new Set((Array.isArray(t.sources) ? t.sources : []).filter((s) => typeof s === 'string' && s))];
      const name = String(t.name || t.id).trim() || t.id;
      let autoSources = Boolean(t.autoSources);
      const before = sources.slice();
      const guessed = suggestSourcesForTopicName(name, catalogForSuggest);

      if (sources.includes('weibo') && !allowsWeiboSource({ ...t, name })) {
        sources = sources.filter((s) => s !== 'weibo');
        dirty = true;
        strippedWeiboNames.push(name);
      }

      // 招考类：清掉通识源等假相关
      if (isExamTopicName(name)) {
        const kept = sources.filter((s) => !isExamUnrelatedSource(s));
        if (kept.length !== sources.length) {
          sources = kept;
          dirty = true;
          migratedExamNames.push(name);
        }
      }

      // autoSources：有高置信内置匹配时重绑；无匹配则保留已有源（含 discover 写入的豆瓣/书评），禁止通识兜底清空
      if (autoSources) {
        if (guessed.length) {
          if (sources.join() !== guessed.join()) {
            sources = guessed.slice();
            dirty = true;
            if (!clearedFakeNames.includes(name)) clearedFakeNames.push(name);
            if (isExamTopicName(name) && !migratedExamNames.includes(name)) {
              migratedExamNames.push(name);
            }
          }
        } else if (looksLikePollutedGeneralFill(sources, name)) {
          sources = [];
          dirty = true;
          if (!clearedFakeNames.includes(name)) clearedFakeNames.push(name);
        }
        autoSources = sources.length > 0;
      } else if (looksLikePollutedGeneralFill(sources, name)) {
        // 无 autoSources 标记的旧通识兜底（如文学类挂书评/科技站）
        sources = guessed.slice();
        dirty = true;
        clearedFakeNames.push(name);
        autoSources = guessed.length > 0;
      } else if (!sources.length && guessed.length) {
        // 空源仅在有高置信匹配时补齐
        sources = guessed.slice();
        autoSources = true;
        dirty = true;
        autoFilledNames.push(name);
      }

      if (before.join() !== sources.join()) dirty = true;

      const out = {
        ...t,
        name,
        sources,
        enabled: t.enabled !== false,
      };
      if (autoSources && sources.length) out.autoSources = true;
      else delete out.autoSources;
      if (t.discoverMeta && typeof t.discoverMeta === 'object' && sources.length) {
        out.discoverMeta = t.discoverMeta;
      } else {
        delete out.discoverMeta;
      }
      return out;
    });
  return {
    topics: next,
    dirty,
    autoFilledNames,
    strippedWeiboNames,
    migratedExamNames,
    clearedFakeNames,
  };
}

/**
 * 极简 JSON 存储：读时与默认值深合并，写时先写临时文件再原子替换。
 * 全部文件都放在项目目录里（data/），不碰用户漫游目录，方便整包拷走。
 */

const DEFAULT_CONFIG = {
  version: 2,
  topics: [
    {
      id: 'ai',
      name: 'AI 前沿',
      accent: '#7aa2ff',
      sources: ['qbitai', 'hackernews', 'hnAI', 'mittr', 'verge'],
      enabled: true,
    },
    {
      id: 'overseasTech',
      name: '海外科技',
      accent: '#8b5cf6',
      sources: ['verge', 'techcrunch', 'wired', 'arstechnica', 'mittr', 'hackernews', 'lobsters'],
      enabled: true,
    },
    {
      id: 'worldNews',
      name: '国际要闻',
      accent: '#bb1919',
      sources: ['bbcWorld', 'reutersWorld', 'nytWorld', 'npr', 'wsjWorld'],
      enabled: true,
    },
    {
      id: 'science',
      name: '科学前沿',
      accent: '#0066a1',
      sources: ['nature', 'sciencedaily', 'physorg', 'ieee'],
      enabled: true,
    },
    {
      id: 'gold',
      name: '金价',
      accent: '#e0b25f',
      sources: ['jin10'],
      enabled: true,
    },
    {
      id: 'hot',
      name: '全网热榜',
      accent: '#ff7a90',
      sources: ['weibo'],
      enabled: true,
    },
  ],
  customFeeds: [],
  // 行情自选（勾选启用）；主大数字品种由 primaryQuote 决定（默认沪金主力）
  // 贵金属 + 英伟达/苹果/特斯拉/沪深300/比特币；设置里可关、可加自定义代码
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
  // 用户自定义行情：{ key, name, unit?, decimals? }，保存后与内置一并拉取
  customQuotes: [],
  primaryQuote: 'nf_AU0',
  /** 异动胶囊阈值：自选 |涨跌幅%| ≥ 此值才顶置展示（默认 3） */
  moverPctThreshold: 3,
  theme: 'dark', // dark | light
  refreshMinutes: 5,
  quoteSeconds: 60,
  layer: 'desktop', // desktop | bottom | float
  opacity: 1,
  window: { x: null, y: null, width: 1120, height: 740 },
  openAtLogin: false,
  autoTranslate: true, // 英文学术/资讯自动译成中文（Ollama 优先，在线兜底）
  showOriginal: false, // 译文下方是否附带原文
  // 本地天气（默认北京；改城市时写省份与经纬度）
  weatherCity: '北京',
  weatherProvince: '北京',
  weatherLat: 39.9,
  weatherLon: 116.41,
  weatherMinutes: 45, // 30–60，勿跟行情同频
  // 可选：和风 Key（也可用环境变量 HEFENG_KEY / QWEATHER_KEY）；无 Key 时走免注册源
  qweatherKey: '',
};

function isPlainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

/** 自定义源：保留 kind/query（豆瓣检索等），并补全 url */
function sanitizeCustomFeed(f) {
  if (!f || typeof f !== 'object') return null;
  const id = String(f.id || '').trim();
  if (!id) return null;
  const kind = f.kind === 'doubanBook' ? 'doubanBook' : f.kind === 'rss' || !f.kind ? 'rss' : String(f.kind);
  const query = f.query != null ? String(f.query).trim() : '';
  let url = f.url != null ? String(f.url).trim() : '';
  if (!url && kind === 'doubanBook' && query) {
    url = `https://www.douban.com/search?cat=1001&q=${encodeURIComponent(query)}`;
  }
  if (!url && kind === 'rss') return null;
  const out = {
    id,
    name: String(f.name || id).trim() || id,
    url,
    accent: f.accent || '#8ab4ff',
  };
  if (kind && kind !== 'rss') out.kind = kind;
  if (query) out.query = query;
  if (f.discovered) out.discovered = true;
  if (f.forTopic) out.forTopic = String(f.forTopic);
  return out;
}

function deepMerge(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch === undefined ? base : patch;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = isPlainObject(v) && isPlainObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function createStore(rootDir) {
  const dataDir = path.join(rootDir, 'data');
  const configFile = path.join(dataDir, 'config.json');
  const cacheFile = path.join(dataDir, 'cache.json');

  let config = deepMerge(DEFAULT_CONFIG, readJson(configFile, {}));
  if (!Array.isArray(config.topics)) config.topics = [...DEFAULT_CONFIG.topics];
  if (!Array.isArray(config.customFeeds)) config.customFeeds = [];
  if (!Array.isArray(config.customQuotes)) config.customQuotes = [];
  // 兼容早期配置：微博热搜原本挂在「AI 前沿」下，升级后拆成独立的「全网热榜」关注点
  const legacyAi = config.topics.find((t) => t && t.id === 'ai');
  if (legacyAi && Array.isArray(legacyAi.sources) && legacyAi.sources.includes('weibo') && !config.topics.some((t) => t && t.id === 'hot')) {
    legacyAi.sources = legacyAi.sources.filter((s) => s !== 'weibo');
    config.topics.push({ id: 'hot', name: '全网热榜', accent: '#ff7a90', sources: ['weibo'], enabled: true });
  }
  // 配置迁移：新增的关注点按 id 补齐，用户已有的关注点与自己加的源一律保留
  const missing = DEFAULT_CONFIG.topics.filter((d) => !config.topics.some((t) => t && t.id === d.id));
  if (missing.length) config.topics.push(...missing.map((t) => ({ ...t })));
  // 已有「AI 前沿 / 创业」补上新国外源（不删用户已选）
  const mergeDefaultSources = (topicId, extraIds) => {
    const topic = config.topics.find((t) => t && t.id === topicId);
    if (!topic || !Array.isArray(topic.sources)) return;
    topic.sources = [...new Set([...topic.sources, ...extraIds])];
  };
  mergeDefaultSources('ai', ['hnAI', 'mittr', 'verge']);
  // 规范化：保证每个关注点都有 sources；非热榜剥离 weibo；空源按名补齐
  const catalogForSuggest = Object.entries(CATALOG).map(([id, s]) => ({
    id,
    disabled: Boolean(s && s.disabled),
  }));
  const normalized = normalizeTopics(config.topics, catalogForSuggest);
  config.topics = normalized.topics;
  const autoFilledNames = normalized.autoFilledNames;
  const clearedFakeNames = normalized.clearedFakeNames || [];
  config.customFeeds = config.customFeeds
    .filter((f) => f && typeof f.id === 'string' && f.id && (f.url || f.query))
    .map((f) => sanitizeCustomFeed(f));
  // 行情列表升级：旧默认（三/六贵金属）自动扩到「贵金属 + 美股/指数/比特币」
  let quotesMigrated = false;
  const legacyQuoteSets = [
    ['hf_GC', 'hf_SI', 'gds_AUTD'],
    ['hf_GC', 'hf_XAU', 'nf_AU0', 'gds_AUTD', 'hf_SI', 'gds_AGTD'],
    ['nf_AU0', 'hf_GC', 'hf_XAU', 'gds_AUTD', 'hf_SI', 'gds_AGTD'],
  ];
  if (!Array.isArray(config.quotes) || config.quotes.length < 4) {
    config.quotes = [...DEFAULT_CONFIG.quotes];
    quotesMigrated = true;
  } else {
    const joined = config.quotes.join();
    if (legacyQuoteSets.some((set) => set.join() === joined)) {
      config.quotes = [...DEFAULT_CONFIG.quotes];
      quotesMigrated = true;
    }
  }
  config.customQuotes = (Array.isArray(config.customQuotes) ? config.customQuotes : [])
    .map((q) => sanitizeCustomQuote(q))
    .filter(Boolean)
    .map((q) => ({
      key: q.key,
      name: q.name,
      unit: q.unit,
      decimals: q.decimals,
      accent: q.accent,
      pageUrl: q.pageUrl || undefined,
    }));
  // 金价卡主品种：缺省或非法 key 回落到沪金主力
  const quoteKeys = Array.isArray(config.quotes) ? config.quotes : DEFAULT_CONFIG.quotes;
  if (!config.primaryQuote || !quoteKeys.includes(config.primaryQuote)) {
    config.primaryQuote = quoteKeys.includes('nf_AU0') ? 'nf_AU0' : quoteKeys[0] || 'nf_AU0';
    quotesMigrated = true;
  }
  {
    const thr = Number(config.moverPctThreshold);
    if (!Number.isFinite(thr) || thr <= 0 || thr > 50) {
      config.moverPctThreshold = DEFAULT_CONFIG.moverPctThreshold;
      quotesMigrated = true;
    } else {
      config.moverPctThreshold = Math.round(thr * 100) / 100;
    }
  }
  if (config.version !== DEFAULT_CONFIG.version) config.version = DEFAULT_CONFIG.version;
  // 旧字段 autostart → openAtLogin
  if (config.autostart === true && config.openAtLogin !== true) config.openAtLogin = true;
  if ('autostart' in config) delete config.autostart;
  if (
    quotesMigrated ||
    normalized.dirty ||
    missing.length ||
    normalized.strippedWeiboNames.length ||
    normalized.migratedExamNames.length ||
    clearedFakeNames.length
  ) {
    try {
      writeJsonAtomic(configFile, config);
    } catch {
      /* 首次启动无目录时由 ensureFiles 再写 */
    }
  }
  let cache = readJson(cacheFile, { items: [], quotes: [], series: [], health: [], savedAt: 0 });
  if (!Array.isArray(cache.items)) cache.items = [];

  return {
    rootDir,
    dataDir,
    configFile,
    /** 本次启动因空源回填而自动勾选的关注点名称（供渲染层 toast） */
    autoFilledTopicNames: autoFilledNames,
    /** 本次启动清除通识假相关挂源的关注点名称 */
    clearedFakeTopicNames: clearedFakeNames,

    getConfig() {
      return config;
    },

    saveConfig(patch) {
      config = deepMerge(config, patch || {});
      if (Array.isArray(config.topics)) {
        const catalogForSuggest = Object.entries(CATALOG).map(([id, s]) => ({
          id,
          disabled: Boolean(s && s.disabled),
        }));
        config.topics = normalizeTopics(config.topics, catalogForSuggest).topics;
      }
      if (Array.isArray(config.customFeeds)) {
        config.customFeeds = config.customFeeds
          .filter((f) => f && typeof f.id === 'string' && f.id && (f.url || f.query))
          .map((f) => sanitizeCustomFeed(f));
      }
      if (Array.isArray(config.customQuotes)) {
        config.customQuotes = config.customQuotes
          .map((q) => sanitizeCustomQuote(q))
          .filter(Boolean)
          .map((q) => ({
            key: q.key,
            name: q.name,
            unit: q.unit,
            decimals: q.decimals,
            accent: q.accent,
            pageUrl: q.pageUrl || undefined,
          }));
      }
      if (Array.isArray(config.quotes)) {
        config.quotes = [...new Set(config.quotes.map((k) => String(k || '').trim()).filter(Boolean))];
        if (!config.quotes.length) config.quotes = [...DEFAULT_CONFIG.quotes];
        if (!config.quotes.includes(config.primaryQuote)) {
          config.primaryQuote = config.quotes.includes('nf_AU0') ? 'nf_AU0' : config.quotes[0];
        }
      }
      {
        const thr = Number(config.moverPctThreshold);
        config.moverPctThreshold =
          Number.isFinite(thr) && thr > 0 && thr <= 50
            ? Math.round(thr * 100) / 100
            : DEFAULT_CONFIG.moverPctThreshold;
      }
      writeJsonAtomic(configFile, config);
      return config;
    },

    getCache() {
      return cache;
    },

    saveCache(next) {
      // 600 条：按源保底后总量会更长，太小会把校园 / 论文类源挤出缓存
      // seriesSymbol / seriesKey 允许显式写成 null（品种切换或量级错配清空时）
      cache = {
        items: (next.items || []).slice(0, 600),
        quotes: next.quotes || [],
        series: next.series || [],
        seriesAt: next.seriesAt ?? cache.seriesAt ?? 0,
        seriesSymbol: Object.prototype.hasOwnProperty.call(next, 'seriesSymbol')
          ? next.seriesSymbol
          : cache.seriesSymbol ?? null,
        seriesKey: Object.prototype.hasOwnProperty.call(next, 'seriesKey')
          ? next.seriesKey
          : cache.seriesKey ?? null,
        daily: next.daily || cache.daily || null,
        health: next.health || [],
        savedAt: Date.now(),
      };
      writeJsonAtomic(cacheFile, cache);
      return cache;
    },

    /** 首次运行时把默认配置写下来，方便用户直接编辑 */
    ensureFiles() {
      fs.mkdirSync(dataDir, { recursive: true });
      if (!fs.existsSync(configFile)) writeJsonAtomic(configFile, config);
    },
  };
}

module.exports = { createStore, DEFAULT_CONFIG, deepMerge, suggestSourcesForTopicName };
