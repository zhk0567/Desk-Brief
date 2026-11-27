'use strict';

/**
 * 按关注点名称「真正去找源」：高置信内置规则未命中时，
 * 组合主题包候选 + 名称检索（豆瓣读书等）+ 可选 Ollama 建议 URL，
 * 逐个探测可用性，只保留 200 且像 feed / 有相关条目的。
 *
 * 严禁用 sspai / weibo / 随机高校充数。
 */

const http = require('node:http');
const https = require('node:https');

/** 与 lib/sources.js 共用的公共 RSSHub 镜像 */
const RSSHUB = 'https://hub.slarker.me';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const OLLAMA_HOST = process.env.OLLAMA_HOST || '127.0.0.1';
const OLLAMA_PORT = Number(process.env.OLLAMA_PORT) || 11434;
const PREFERRED_MODELS = ['qwen3:8b', 'qwen3:4b', 'qwen2.5:7b', 'qwen2.5:3b', 'gemma3:4b'];

const PROBE_TIMEOUT_MS = 9000;

/** 文学 / 书评 / 文化主题包（catalog id，与 lib/sources.js CATALOG 对齐） */
const LITERATURE_SOURCE_IDS = ['xjbBookReview', 'jgBookReview', 'pengpaiThought', 'pengpaiSixiangWx', 'lithub'];

/** 海外主题包（仅挂已在 catalog 中的 id，发现流程不再逐个探测官方 RSS） */
const OVERSEAS_TECH_SOURCE_IDS = [
  'verge',
  'techcrunch',
  'wired',
  'arstechnica',
  'mittr',
  'cnet',
  'slashdot',
  'infoq',
  'ieee',
  'producthunt',
  'lobsters',
  'hackernews',
  'hnBest',
  'devto',
];
const WORLD_NEWS_SOURCE_IDS = [
  'bbcWorld',
  'reutersWorld',
  'nytWorld',
  'npr',
  'wsjWorld',
  'politico',
  'thehill',
];
const OVERSEAS_SCIENCE_SOURCE_IDS = ['nature', 'sciencedaily', 'physorg', 'ieee', 'mittr'];

/** 探测用：主题包对应的公开 RSS（未进 catalog 时也可当 custom 候选） */
const LITERATURE_FEED_CANDIDATES = [
  {
    catalogId: 'xjbBookReview',
    name: '新京报书评周刊',
    url: 'https://decemberpei.cyou/rssbox/wechat-xinjingbaoshupingzhoukan.xml',
    accent: '#c4a35a',
  },
  {
    catalogId: 'jgBookReview',
    name: '经观书评',
    url: 'https://decemberpei.cyou/rssbox/wechat-jingguanshuping.xml',
    accent: '#b8956a',
  },
  {
    catalogId: 'pengpaiThought',
    name: '澎湃·思想',
    url: `${RSSHUB}/thepaper/channel/25952`,
    accent: '#e85d4c',
  },
  {
    catalogId: 'pengpaiSixiangWx',
    name: '澎湃思想市场',
    url: 'https://decemberpei.cyou/rssbox/wechat-pengpaisixiangshichang.xml',
    accent: '#d4543c',
  },
  {
    catalogId: 'lithub',
    name: 'Literary Hub',
    url: 'https://lithub.com/feed/',
    accent: '#6b8cae',
  },
];

const LITERATURE_NAME_RE =
  /文学|书评|散文|小说|诗歌|诗集|读书|作家|文化|名著|随笔|文坛|书局|出版|阅读|诗词|剧本|戏剧/;

function requestText(url, { method = 'GET', body, timeout = PROBE_TIMEOUT_MS, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      reject(new Error('bad url'));
      return;
    }
    const lib = u.protocol === 'http:' ? http : https;
    const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: `${u.pathname}${u.search}`,
        method,
        headers: {
          'User-Agent': UA,
          Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, text/html, */*',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
          ...headers,
        },
        timeout,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers || {},
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function looksLikeFeed(text) {
  if (!text || typeof text !== 'string') return false;
  if (!/<rss[\s>]|<feed[\s>]/i.test(text)) return false;
  return /<item[\s>]|<entry[\s>]/i.test(text);
}

function stripThink(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?\s*([\s\S]*?)```/gi, '$1')
    .trim();
}

function parseJsonLoose(text) {
  const raw = stripThink(text);
  try {
    return JSON.parse(raw);
  } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      return JSON.parse(m[0]);
    } catch {
      return null;
    }
  }
}

function isLiteratureTopicName(name) {
  return LITERATURE_NAME_RE.test(String(name || '').trim());
}

/** 像中文人名（2～4 字，无明显品类词）—— 适合走发现，而非通识充数 */
function looksLikePersonName(name) {
  const n = String(name || '').trim();
  if (!/^[\u4e00-\u9fff]{2,4}$/.test(n)) return false;
  if (LITERATURE_NAME_RE.test(n)) return false;
  if (/考试|考公|金价|热榜|热搜|创业|融资|音乐|大学|学院|科技|智能|芯片|半导体/.test(n)) return false;
  return true;
}

async function probeRssUrl(url) {
  try {
    const res = await requestText(url, { timeout: PROBE_TIMEOUT_MS });
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, status: res.status, reason: `HTTP ${res.status}` };
    }
    if (!looksLikeFeed(res.text)) {
      return { ok: false, status: res.status, reason: 'not-feed' };
    }
    const titles = [...res.text.matchAll(/<title>([^<]{0,80})<\/title>/gi)].slice(0, 3).map((m) => m[1]);
    return { ok: true, status: res.status, titles, bytes: res.text.length };
  } catch (err) {
    return { ok: false, status: 0, reason: err.message || String(err) };
  }
}

function decodeEntities(text = '') {
  return String(text)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function cleanHtml(html = '') {
  return decodeEntities(String(html).replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 豆瓣读书搜索：名称命中书名/作者栏才算相关。
 * @returns {{ ok: boolean, count: number, samples: string[], reason?: string }}
 */
async function probeDoubanBook(query) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, count: 0, samples: [], reason: 'empty' };
  const url = `https://www.douban.com/search?cat=1001&q=${encodeURIComponent(q)}`;
  try {
    const res = await requestText(url, {
      timeout: PROBE_TIMEOUT_MS,
      headers: { Referer: 'https://www.douban.com/', Accept: 'text/html' },
    });
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, count: 0, samples: [], reason: `HTTP ${res.status}` };
    }
    const blocks = res.text.split(/class="result"/i).slice(1);
    const samples = [];
    for (const block of blocks) {
      const title = cleanHtml(/class="title"[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i.exec(block)?.[1] || '');
      const cast = cleanHtml(/class="subject-cast"[^>]*>([\s\S]*?)<\/span>/i.exec(block)?.[1] || '');
      const sid = /sid:\s*(\d+)/i.exec(block)?.[1];
      if (!title || !sid) continue;
      const blob = `${title} ${cast}`;
      if (!blob.includes(q)) continue;
      samples.push(title);
      if (samples.length >= 6) break;
    }
    return { ok: samples.length > 0, count: samples.length, samples, url };
  } catch (err) {
    return { ok: false, count: 0, samples: [], reason: err.message || String(err) };
  }
}

async function pickOllamaModel() {
  try {
    const res = await requestText(`http://${OLLAMA_HOST}:${OLLAMA_PORT}/api/tags`, { timeout: 2500 });
    if (res.status >= 400) return null;
    const data = JSON.parse(res.text);
    const names = new Set((data.models || []).map((m) => m.name));
    return (
      PREFERRED_MODELS.find((n) => names.has(n)) ||
      [...names].find((n) => /qwen/i.test(n) && !/embed|cloud/i.test(n)) ||
      null
    );
  } catch {
    return null;
  }
}

/**
 * 可选：本机 Ollama 分类 + 建议 2～3 个 RSS URL。
 */
async function askOllamaForSources(name) {
  const model = await pickOllamaModel();
  if (!model) return null;
  const system = [
    '你是 RSS 订阅顾问。根据用户给出的关注点名称，判断主题并给出 2～3 个具体可公开访问的 RSS/Atom URL。',
    '只输出 JSON：{"theme":"literature|tech|world|science|finance|campus|exam|hot|other","urls":[{"url":"https://...","title":"..."}],"reason":"一句中文"}',
    '规则：url 必须是 http(s) 的具体 feed 地址；文学作家优先书评/文学站；海外科技可给 The Verge/TechCrunch/WIRED；国际新闻可给 BBC/Reuters RSS；不要推荐微博热搜、少数派、随机高校官网；不要编造明显假域名。',
  ].join('\n');
  try {
    const res = await requestText(`http://${OLLAMA_HOST}:${OLLAMA_PORT}/api/chat`, {
      method: 'POST',
      timeout: 45000,
      body: {
        model,
        stream: false,
        think: false,
        options: { temperature: 0.2, num_predict: 400 },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: String(name || '').trim() },
        ],
      },
      headers: { 'Content-Type': 'application/json' },
    });
    if (res.status >= 400) return null;
    const data = JSON.parse(res.text);
    const content = data?.message?.content || data?.response || '';
    const parsed = parseJsonLoose(content);
    if (!parsed || typeof parsed !== 'object') return null;
    const theme = String(parsed.theme || 'other').toLowerCase();
    const urls = Array.isArray(parsed.urls)
      ? parsed.urls
          .map((row) => ({
            url: String(row?.url || '').trim(),
            title: String(row?.title || '').trim() || '建议源',
          }))
          .filter((row) => /^https?:\/\//i.test(row.url))
          .slice(0, 3)
      : [];
    return { theme, urls, reason: String(parsed.reason || '').trim(), model };
  } catch {
    return null;
  }
}

function classifyHeuristic(name) {
  const n = String(name || '').trim();
  if (isLiteratureTopicName(n) || looksLikePersonName(n)) return 'literature';
  if (/海外科技|国外科技|国际科技|硅谷|tech news|overseas tech/i.test(n)) return 'tech';
  if (/国际要闻|国际新闻|海外新闻|世界新闻|world news|外媒|国际时事/i.test(n)) return 'world';
  if (/科学前沿|自然科学|nature|sciencedaily|phys\.org/i.test(n)) return 'science';
  return 'other';
}

function makeCustomId(prefix) {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * @param {string} name
 * @param {{ catalogIds?: string[], existingCustomFeeds?: object[], useOllama?: boolean }} [opts]
 * @returns {Promise<{
 *   sourceIds: string[],
 *   customFeeds: object[],
 *   theme: string,
 *   reason: string,
 *   probed: object[],
 *   mode: 'builtin-skip'|'discovered'|'empty'
 * }>}
 */
async function discoverSourcesForTopicName(name, opts = {}) {
  const topicName = String(name || '').trim();
  const catalogIds = new Set(opts.catalogIds || []);
  const useOllama = opts.useOllama !== false;
  const probed = [];

  if (!topicName) {
    return { sourceIds: [], customFeeds: [], theme: 'other', reason: '空名称', probed, mode: 'empty' };
  }

  let theme = classifyHeuristic(topicName);
  let reason = theme === 'literature' ? '按名称归入文学/书评主题包并检索相关源' : '无内置高置信规则，尝试公开检索';
  let ollamaUrls = [];

  if (useOllama) {
    const ai = await askOllamaForSources(topicName);
    if (ai) {
      if (ai.theme && ai.theme !== 'other') theme = ai.theme;
      if (ai.reason) reason = ai.reason;
      ollamaUrls = ai.urls || [];
      probed.push({ step: 'ollama', model: ai.model, theme: ai.theme, urls: ollamaUrls.length });
    } else {
      probed.push({ step: 'ollama', skipped: true });
    }
  }

  const sourceIds = [];
  const customFeeds = [];
  const seenUrl = new Set();

  function pushCatalogPack(ids, packTheme, packReason) {
    let added = 0;
    for (const id of ids) {
      if (catalogIds.size && !catalogIds.has(id)) continue;
      if (!sourceIds.includes(id)) {
        sourceIds.push(id);
        added += 1;
      }
    }
    if (added) {
      theme = packTheme;
      reason = packReason;
      probed.push({ step: 'theme-pack', theme: packTheme, added });
    }
  }

  // 1a) 海外科技 / 国际要闻 / 科学：直接挂 catalog（已实测可通）
  if (theme === 'tech') {
    pushCatalogPack(OVERSEAS_TECH_SOURCE_IDS, 'tech', '按名称归入海外科技主题包');
  } else if (theme === 'world') {
    pushCatalogPack(WORLD_NEWS_SOURCE_IDS, 'world', '按名称归入国际要闻主题包');
  } else if (theme === 'science') {
    pushCatalogPack(OVERSEAS_SCIENCE_SOURCE_IDS, 'science', '按名称归入科学前沿主题包');
  }

  // 1b) 文学主题包：探测后接入（优先 catalog id）
  if (theme === 'literature' || isLiteratureTopicName(topicName)) {
    theme = 'literature';
    for (const cand of LITERATURE_FEED_CANDIDATES) {
      const result = await probeRssUrl(cand.url);
      probed.push({ step: 'theme-pack', id: cand.catalogId, url: cand.url, ...result });
      if (!result.ok) continue;
      if (cand.catalogId && (catalogIds.size === 0 || catalogIds.has(cand.catalogId))) {
        if (!sourceIds.includes(cand.catalogId)) sourceIds.push(cand.catalogId);
      } else if (!seenUrl.has(cand.url)) {
        seenUrl.add(cand.url);
        const id = makeCustomId('custom');
        customFeeds.push({
          id,
          name: cand.name,
          url: cand.url,
          accent: cand.accent,
          kind: 'rss',
          discovered: true,
          forTopic: topicName,
        });
        sourceIds.push(id);
      }
    }
  }

  // 2) 名称检索：豆瓣读书（作家/书名极相关）
  const douban = await probeDoubanBook(topicName);
  probed.push({ step: 'douban-book', query: topicName, ok: douban.ok, count: douban.count, samples: douban.samples });
  if (douban.ok) {
    const id = makeCustomId('custom');
    const feed = {
      id,
      name: `豆瓣读书 · ${topicName}`,
      url: douban.url || `https://www.douban.com/search?cat=1001&q=${encodeURIComponent(topicName)}`,
      query: topicName,
      kind: 'doubanBook',
      accent: '#2aa179',
      discovered: true,
      forTopic: topicName,
    };
    customFeeds.push(feed);
    sourceIds.push(id);
    if (theme === 'other') theme = 'literature';
    reason = `豆瓣读书搜到 ${douban.count} 条与「${topicName}」相关的书目` + (reason ? `；${reason}` : '');
  }

  // 3) Ollama 建议 URL：逐个探测
  for (const row of ollamaUrls) {
    if (!row.url || seenUrl.has(row.url)) continue;
    // 黑名单：通识充数源
    if (/sspai\.com|weibo\/search\/hot|ysu\.edu|buaa\.edu|lit\.edu|shanghaitech/i.test(row.url)) {
      probed.push({ step: 'ollama-url', url: row.url, ok: false, reason: 'blocked-general' });
      continue;
    }
    const result = await probeRssUrl(row.url);
    probed.push({ step: 'ollama-url', url: row.url, title: row.title, ...result });
    if (!result.ok) continue;
    seenUrl.add(row.url);
    const id = makeCustomId('custom');
    customFeeds.push({
      id,
      name: row.title || `检索 · ${topicName}`,
      url: row.url,
      accent: '#8ab4ff',
      kind: 'rss',
      discovered: true,
      forTopic: topicName,
    });
    sourceIds.push(id);
  }

  const mode = sourceIds.length ? 'discovered' : 'empty';
  if (mode === 'empty') {
    reason = `已尝试主题包/公开检索${useOllama ? '/本地模型建议' : ''}，未找到可用且与「${topicName}」相关的源`;
  }

  return {
    sourceIds: [...new Set(sourceIds)],
    customFeeds,
    theme,
    reason,
    probed,
    mode,
  };
}

module.exports = {
  discoverSourcesForTopicName,
  probeRssUrl,
  probeDoubanBook,
  isLiteratureTopicName,
  looksLikePersonName,
  LITERATURE_SOURCE_IDS,
  LITERATURE_FEED_CANDIDATES,
  looksLikeFeed,
};
