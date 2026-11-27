'use strict';

/**
 * 数据源适配层。
 * 所有函数都在主进程里跑（没有 CORS 限制），统一输出：
 *   { id, title, url, summary, ts, sourceId, sourceName }
 * 失败不抛给调用方，由 collect() 汇总成「数据源健康」状态。
 */

const Parser = require('rss-parser');
const { topicAllowsItem } = require('./suggestSources');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const parser = new Parser({
  timeout: 15000,
  headers: {
    'User-Agent': UA,
    Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
  },
});

/* 超时重试专用：公共镜像平时 300ms 就回，等过 7s 还不动就是真挂了，别再多等一轮 15s */
const parserRetry = new Parser({
  timeout: 7000,
  headers: {
    'User-Agent': UA,
    Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
  },
});

/* RSSHub 公共镜像：官方站不可达时从这里取「微博热搜 / 金十快讯」等路由 */
const RSSHUB = 'https://hub.slarker.me';

/**
 * 内置数据源目录。
 * kind:
 *   rss    —— 标准 RSS/Atom
 *   shtech —— 高校官网栏目页（固定栏目结构，HTML 列表）
 * 新源只要往这里加一条，就可以在设置里被关注点引用。
 */
const CATALOG = {
  qbitai: {
    name: '量子位',
    kind: 'rss',
    url: 'https://www.qbitai.com/feed',
    accent: '#7aa2ff',
    note: '中文 AI 媒体',
  },
  jiqizhixin: {
    name: '机器之心',
    kind: 'rss',
    url: 'https://www.jiqizhixin.com/rss',
    accent: '#7aa2ff',
    note: '中文 AI 媒体',
    disabled: true, // 官网当前返回数据服务占位页，留作可选
  },
  hackernews: {
    name: 'Hacker News',
    kind: 'rss',
    url: 'https://hnrss.org/frontpage?points=80',
    accent: '#ff8a5c',
    note: '海外技术社区',
  },
  kr36: {
    name: '36氪',
    kind: 'rss',
    url: 'https://36kr.com/feed',
    accent: '#5ad1b0',
    note: '商业科技',
    disabled: true, // 现在返回的是反爬 HTML 页，不是 RSS；快讯走下面的 kr36flash
  },
  sspai: {
    name: '少数派',
    kind: 'rss',
    url: 'https://sspai.com/feed',
    accent: '#f0c46a',
    note: '数字生活',
  },
  weibo: {
    name: '微博热搜',
    kind: 'rss',
    url: `${RSSHUB}/weibo/search/hot`,
    accent: '#ff7a90',
    note: '全网热度',
  },
  jin10: {
    name: '金十快讯',
    kind: 'rss',
    url: `${RSSHUB}/jin10`,
    accent: '#e0b25f',
    note: '宏观与贵金属快讯',
  },
  kr36flash: {
    name: '36氪快讯',
    kind: 'rss',
    url: `${RSSHUB}/36kr/newsflashes`,
    accent: '#5ad1b0',
    note: '商业与融资快讯',
  },
  cyzone: {
    name: '创业邦',
    kind: 'rss',
    url: 'https://www.cyzone.cn/rss/',
    accent: '#ffb15c',
    note: '创业投资媒体',
  },
  ifanr: {
    name: '爱范儿',
    kind: 'rss',
    url: 'https://www.ifanr.com/feed',
    accent: '#69c9ff',
    note: '科技产品与创业',
  },
  /* ---- 招考类栏目页（固定列表结构，实测可直连） ---- */
  /* ---- 文学 / 书评 / 文化（发现流程与主题包共用，已实测可通） ---- */
  /* ---- 海外科技 / 产品 / 社区（实测可直连） ---- */
  verge: {
    name: 'The Verge',
    kind: 'rss',
    url: 'https://www.theverge.com/rss/index.xml',
    accent: '#8b5cf6',
    note: '海外科技与消费电子',
  },
  techcrunch: {
    name: 'TechCrunch',
    kind: 'rss',
    url: 'https://techcrunch.com/feed/',
    accent: '#0a9b4a',
    note: '海外创业与科技融资',
  },
  wired: {
    name: 'WIRED',
    kind: 'rss',
    url: 'https://www.wired.com/feed/rss',
    accent: '#111111',
    note: '科技文化与深度报道',
  },
  arstechnica: {
    name: 'Ars Technica',
    kind: 'rss',
    url: 'https://feeds.arstechnica.com/arstechnica/index',
    accent: '#ff4e00',
    note: '科技硬核报道',
  },
  mittr: {
    name: 'MIT Technology Review',
    kind: 'rss',
    url: 'https://www.technologyreview.com/feed/',
    accent: '#e31c25',
    note: '前沿科技与 AI 评述',
  },
  cnet: {
    name: 'CNET',
    kind: 'rss',
    url: 'https://www.cnet.com/rss/news/',
    accent: '#e71d1d',
    note: '消费科技与数码测评',
  },
  slashdot: {
    name: 'Slashdot',
    kind: 'rss',
    url: 'https://rss.slashdot.org/Slashdot/slashdotMain',
    accent: '#026664',
    note: '极客新闻聚合',
  },
  smashing: {
    name: 'Smashing Magazine',
    kind: 'rss',
    url: 'https://www.smashingmagazine.com/feed/',
    accent: '#e85d4c',
    note: '前端与设计实践',
  },
  infoq: {
    name: 'InfoQ',
    kind: 'rss',
    url: 'https://feed.infoq.com/',
    accent: '#2c6ea8',
    note: '软件工程与架构',
  },
  ieee: {
    name: 'IEEE Spectrum',
    kind: 'rss',
    url: 'https://spectrum.ieee.org/feeds/feed.rss',
    accent: '#00629b',
    note: '工程与电子科技',
  },
  producthunt: {
    name: 'Product Hunt',
    kind: 'rss',
    url: 'https://www.producthunt.com/feed',
    accent: '#da552f',
    note: '新品与产品发布',
  },
  lobsters: {
    name: 'Lobsters',
    kind: 'rss',
    url: 'https://lobste.rs/rss',
    accent: '#ac130d',
    note: '海外技术社区',
  },
  hnAI: {
    name: 'HN · AI',
    kind: 'rss',
    url: 'https://hnrss.org/newest?q=AI+OR+LLM',
    accent: '#ff6600',
    note: 'Hacker News AI / LLM 相关',
  },
  hnBest: {
    name: 'HN · Best',
    kind: 'rss',
    url: 'https://hnrss.org/best',
    accent: '#ff8533',
    note: 'Hacker News 高分精选',
  },
  devto: {
    name: 'DEV Community',
    kind: 'rss',
    url: 'https://dev.to/feed',
    accent: '#3b49df',
    note: '开发者社区文章',
  },
  /* ---- 海外科学 ---- */
  sciencedaily: {
    name: 'ScienceDaily',
    kind: 'rss',
    url: 'https://www.sciencedaily.com/rss/all.xml',
    accent: '#0066a1',
    note: '科研成果速览',
  },
  physorg: {
    name: 'Phys.org',
    kind: 'rss',
    url: 'https://phys.org/rss-feed/',
    accent: '#1a73e8',
    note: '物理与自然科学新闻',
  },
  nature: {
    name: 'Nature',
    kind: 'rss',
    url: 'https://www.nature.com/nature.rss',
    accent: '#000000',
    note: '《自然》期刊动态',
  },
  /* ---- 国际要闻（直连 + RSSHub 镜像） ---- */
  npr: {
    name: 'NPR News',
    kind: 'rss',
    url: 'https://feeds.npr.org/1001/rss.xml',
    accent: '#de1e3d',
    note: '美国公共广播新闻',
  },
  wsjWorld: {
    name: 'WSJ · World',
    kind: 'rss',
    url: 'https://feeds.a.dj.com/rss/RSSWorldNews.xml',
    accent: '#0274b6',
    note: '华尔街日报 · 国际',
  },
  politico: {
    name: 'Politico',
    kind: 'rss',
    url: 'https://rss.politico.com/politics-news.xml',
    accent: '#ff4747',
    note: '美国政治与政策',
  },
  thehill: {
    name: 'The Hill',
    kind: 'rss',
    url: 'https://thehill.com/news/feed/',
    accent: '#1a1a1a',
    note: '华盛顿政治新闻',
  },
  bbcWorld: {
    name: 'BBC · World',
    kind: 'rss',
    url: `${RSSHUB}/bbc/world`,
    accent: '#bb1919',
    note: 'BBC 国际要闻（RSSHub）',
  },
  nytWorld: {
    name: 'NYT · World',
    kind: 'rss',
    url: `${RSSHUB}/nytimes/world`,
    accent: '#000000',
    note: '纽约时报 · 国际（RSSHub）',
  },
  reutersWorld: {
    name: 'Reuters · World',
    kind: 'rss',
    url: `${RSSHUB}/reuters/world`,
    accent: '#ff8000',
    note: '路透社 · 国际（RSSHub）',
  },
};

/* 个人/本地源：放在 data/local-sources.json（data/ 不入库），格式 { id: { name, kind, url, accent, note } } */
try {
  const fsLocal = require('fs');
  const pathLocal = require('path');
  const localFile = pathLocal.join(__dirname, '..', 'data', 'local-sources.json');
  if (fsLocal.existsSync(localFile)) {
    Object.assign(CATALOG, JSON.parse(fsLocal.readFileSync(localFile, 'utf8')));
  }
} catch (err) {
  console.warn('[sources] 本地源加载失败:', err && err.message);
}


/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  mdash: '—',
};

function decodeEntities(text = '') {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeChar(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeChar(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m);
}

function safeChar(code) {
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

function clean(html = '') {
  const text = decodeEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  );
  return text
    .replace(/Article URL:\s*\S+/gi, ' ') // Hacker News 的 RSS 摘要是这几行机器字段，留着很难看
    .replace(/Comments URL:\s*\S+/gi, ' ')
    .replace(/Points:\s*\d+/gi, ' ')
    .replace(/#\s*Comments:?\s*\d*/gi, ' ')
    .replace(/Comments:?\s*\d*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clampText(text, max = 150) {
  const t = clean(text);
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const at = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('；'), cut.lastIndexOf('，'));
  return (at > max * 0.55 ? cut.slice(0, at + 1) : cut) + '…';
}

function absolute(url, base) {
  if (!url) return '';
  try {
    return new URL(url, base).toString();
  } catch {
    return url;
  }
}

function hash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

function makeId(link, title) {
  return hash(link || title);
}

function toTs(...candidates) {
  for (const c of candidates) {
    if (!c) continue;
    const t = typeof c === 'number' ? c : Date.parse(c);
    if (Number.isFinite(t) && t > 0) return t;
  }
  // 没有可用的发布时间就返回 0：绝不用「现在」冒充时效（豆瓣书目、无 pubDate 的镜像都走这里）
  return 0;
}

/* ------------------------------------------------------------------ */
/* 各类型抓取器                                                        */
/* ------------------------------------------------------------------ */

/**
 * 少数站点的 RSS 里有未转义的 & 或裸尖括号，浏览器能容忍，XML 解析器不行。
 * 先按原样解析，失败再把裸 & 转义一次重试；仍失败就交给 collect() 记健康度。
 */
async function parseFeedLenient(source) {
  try {
    return await parser.parseURL(source.url);
  } catch (err) {
    const message = err?.message || '';
    if (isXmlError(message)) {
      const res = await fetch(source.url, {
        headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/xml, text/xml, */*' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = await res.text();
      const fixed = raw
        .replace(/&(?!(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);)/gi, '&amp;')
        .replace(/<(?![/!?a-z])/gi, '&lt;'); // 正文里裸 < （比如「<3」）也会撑爆解析
      if (fixed === raw) throw err;
      return await parser.parseString(fixed);
    }
    // 超时几乎都是「公共镜像被同一秒的并发请求挤爆」：实测平时 300ms，偶发卡到 15s。
    // 退避 1.5s 后用 7s 超时再取一次，救得回来就不必让这个源整轮缺席。
    if (isTimeoutError(message)) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return await parserRetry.parseURL(source.url);
    }
    throw err;
  }
}

function isXmlError(message) {
  return /unencoded|unexpected|invalid|not well-formed|malformed/i.test(message);
}

function isTimeoutError(message) {
  return /timed out|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|network/i.test(
    message
  );
}

async function fetchFeed(source) {
  const feed = await parseFeedLenient(source);
  const out = [];
  for (const [index, it] of (feed.items || []).entries()) {
    const url = (it.link || it.guid || '').trim();
    const title = clean(it.title || '').trim();
    let summary = clampText(it.contentSnippet || it.summary || it.content || '');
    // 热榜类源（微博热搜）的摘要就是标题本身，重复一遍反而难看：换成名次说明
    if (!summary || summary === title) {
      summary = source.id === 'weibo' ? `微博热搜第 ${index + 1} 位` : '';
    }
    // HN 的摘要清洗后可能只剩一句 "Comments"，没有信息量就干脆不显示
    if (/^(comments?|discuss|link)[\s:：·-]*$/i.test(summary)) summary = '';
    // 金十偶尔推一条只有 guid 的空卡片，标题摘要都空就整条丢掉；只有摘要时拿它当标题
    if (!title && !summary) continue;
    const finalTitle = title || clampText(summary, 48);
    out.push({
      id: makeId(url, finalTitle),
      title: finalTitle,
      url: absolute(url),
      summary: title ? summary : '',
      ...(() => {
        const ts = toTs(it.isoDate, it.pubDate, it.date);
        return ts > 0 ? { ts } : { ts: 0, dateless: true };
      })(),
      sourceId: source.id,
      sourceName: source.name,
    });
  }
  return out;
}

/**
 * arXiv Atom 接口：只要标题/摘要/发布日期，正则切 <entry> 就够，别再引一个 XML 依赖。
 */
async function fetchArxiv(source) {
  const res = await fetch(source.url, {
    headers: { 'User-Agent': UA, Accept: 'application/atom+xml, application/xml, text/xml, */*' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const xml = await res.text();
  const items = [];
  for (const chunk of xml.split(/<entry[\s>]/i).slice(1)) {
    const rawTitle = /<title>([\s\S]*?)<\/title>/i.exec(chunk)?.[1] || '';
    const rawId = /<id>([\s\S]*?)<\/id>/i.exec(chunk)?.[1] || '';
    const rawSummary = /<summary>([\s\S]*?)<\/summary>/i.exec(chunk)?.[1] || '';
    const published = /<published>([\s\S]*?)<\/published>/i.exec(chunk)?.[1] || '';
    const title = clean(rawTitle).replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const url = absolute(rawId.trim().replace(/^http:\/\//, 'https://'));
    items.push({
      id: makeId(url, title),
      title,
      url,
      summary: clampText(clean(rawSummary).replace(/\s+/g, ' '), 160),
      ts: toTs(published),
      sourceId: source.id,
      sourceName: source.name,
    });
  }
  if (!items.length) throw new Error('arXiv 未返回条目');
  return items;
}

/**
 * 微博热搜：RSSHub 公共镜像经常超时（实测 12s 无响应），官方侧栏接口稳定且快（~150ms）。
 * 返回 data.realtime[]：word 上榜词、num 热度值、label_name 标签（热/新/沸）。
 */
async function fetchWeiboHot(source) {
  const res = await fetch('https://weibo.com/ajax/side/hotSearch', {
    headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', Referer: 'https://weibo.com/' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const list = json?.data?.realtime || [];
  const items = [];
  for (const [index, row] of list.entries()) {
    const word = String(row.word || row.note || '').trim();
    if (!word) continue;
    const url = `https://s.weibo.com/weibo?q=${encodeURIComponent(`#${word}#`)}`;
    const hot = Number(row.num || row.raw_hot || 0);
    const label = String(row.label_name || '').trim();
    const meta = [hot ? `${Math.round(hot / 10000)} 万热度` : '', label].filter(Boolean).join(' · ');
    items.push({
      id: makeId(url, word),
      title: word,
      url,
      summary: `微博热搜第 ${index + 1} 位${meta ? ` · ${meta}` : ''}`,
      ts: Date.now(),
      sourceId: source.id,
      sourceName: source.name,
    });
  }
  if (!items.length) throw new Error('热搜接口没有返回条目');
  return items;
}

/**
 * 金十快讯：官方 flash 接口稳定（实测 100~200ms），RSSHub 镜像偶尔整轮 15s 超时，
 * 导致「金价/宏观」关注点直接缺席。所以官方接口做主通道，失败再回退到 RSSHub。
 * 返回 data[]：id 是长串数字，time 为北京时间 "YYYY-MM-DD HH:mm:ss"，
 * data.title 常为空、正文里有【标题】前缀；VIP 锁条（lock/vip_desc）正文为空，丢掉。
 */
const JIN10_FLASH_API = 'https://flash-api.jin10.com/get_flash_list?channel=-8200&vip=1';

async function fetchJin10Flash(source) {
  const res = await fetch(JIN10_FLASH_API, {
    headers: {
      'User-Agent': UA,
      Accept: 'application/json, text/plain, */*',
      'x-app-id': 'bVBF4FyRTn5NJF5n',
      'x-version': '1.0.0',
      Referer: 'https://www.jin10.com/',
      Origin: 'https://www.jin10.com',
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const rows = Array.isArray(json?.data) ? json.data : [];
  const items = [];
  for (const row of rows) {
    if (!row || row.extras?.ad) continue;
    const data = row.data || {};
    let title = clean(data.title || '').trim();
    let summary = clean(data.content || '').trim();
    // 正文开头的【…】就是标题，摘出来后正文不再重复一遍
    const bracket = /^【([^】]{4,80})】/.exec(summary);
    if (!title && bracket) {
      title = bracket[1].trim();
      summary = summary.slice(bracket[0].length).trim();
    }
    // 没正文 = 锁条/VIP 或空卡片，整条丢弃
    if (!summary) continue;
    if (!title) {
      title = clampText(summary, 48);
      summary = '';
    }
    if (Number(row.important) === 1) summary = summary ? `重要 · ${summary}` : '重要快讯';
    const id = String(row.id || '').trim();
    const url = id ? `https://flash.jin10.com/detail/${id}` : 'https://www.jin10.com/';
    items.push({
      id: makeId(url, title),
      title,
      url,
      summary,
      ts: toTs(row.time ? String(row.time).replace(' ', 'T') + '+08:00' : null),
      sourceId: source.id,
      sourceName: source.name,
    });
  }
  if (!items.length) throw new Error('快讯接口没有返回条目');
  return items;
}

async function fetchShtech(source) {
  const res = await fetch(source.url, {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const base = 'https://www.shanghaitech.edu.cn';

  const chunks = html.split(/<li[^>]*class="[^"]*\bnews\b[^"]*"/i).slice(1);
  const items = [];
  for (const chunk of chunks) {
    const href = /href="([^"]*\/page\.htm)"/i.exec(chunk)?.[1];
    const title = /<div class="news_title">([\s\S]*?)<\/div>/i.exec(chunk)?.[1];
    if (!href || !title) continue;
    const summary = /<div class="news_text">([\s\S]*?)<\/div>/i.exec(chunk)?.[1] || '';
    const date = /<span class="t">([\d]{4}-[\d]{2}-[\d]{2})/i.exec(chunk)?.[1];
    const t = clean(title);
    items.push({
      id: makeId(href, t),
      title: t,
      url: absolute(href, base),
      summary: clampText(summary, 120),
      ts: toTs(date ? `${date}T09:00:00+08:00` : null),
      sourceId: source.id,
      sourceName: source.name,
    });
  }
  if (!items.length) throw new Error('页面结构未匹配到条目');
  return items;
}

/**
 * 招考类栏目页（固定列表结构）。
 * 列表结构：ul.news-list > li > .title > a + .time；偶有嵌套外链 a。
 */
async function fetchChsi(source) {
  const res = await fetch(source.url, {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const host = 'https://yz.chsi.com.cn';
  const listHtml = /<ul[^>]*class="[^"]*\bnews-list\b[^"]*"[^>]*>([\s\S]*?)<\/ul>/i.exec(html)?.[1];
  if (!listHtml) throw new Error('页面结构未匹配到列表');

  const seen = new Set();
  const items = [];
  for (const chunk of listHtml.split(/<li[\s>]/i).slice(1)) {
    const titleBlock = /<div class="title">([\s\S]*?)<\/div>/i.exec(chunk)?.[1] || '';
    const date = /<div class="time">\s*([\d]{4}-[\d]{2}-[\d]{2})\s*<\/div>/i.exec(chunk)?.[1];
    const title = clean(titleBlock).replace(/\s+/g, ' ').trim();
    if (!title || title.length < 4) continue;

    const hrefs = [...titleBlock.matchAll(/href\s*=\s*['"]([^'"]+)['"]/gi)].map((m) => m[1].trim());
    // 优先本站详情页；没有再用外链
    let href = hrefs.find((h) => /yz\.chsi\.com\.cn/i.test(h) || h.startsWith('/')) || hrefs[0] || '';
    if (!href) continue;
    const url = absolute(href, host);
    if (!url || seen.has(url)) continue;
    seen.add(url);

    items.push({
      id: makeId(url, title),
      title,
      url,
      summary: '',
      ts: toTs(date ? `${date}T09:00:00+08:00` : null),
      sourceId: source.id,
      sourceName: source.name,
    });
  }
  if (!items.length) throw new Error('页面结构未匹配到条目');
  return items;
}

/* --- 高校官网通用列表（<li> 切块 + 日期正则兜底） ---------- */

const pad2 = (n) => String(n).padStart(2, '0');

/** 列表页里日期的两种常见写法：2026-11-24 / 2026.11.24，以及北航的「日 + 年.月」双节点 */
function campusDate(block) {
  const flat = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/.exec(block);
  if (flat) return toTs(`${flat[1]}-${pad2(flat[2])}-${pad2(flat[3])}T09:00:00+08:00`);
  const split = /<b>(\d{1,2})<\/b>\s*<span>(\d{4})\.(\d{1,2})<\/span>/.exec(block);
  if (split) return toTs(`${split[2]}-${pad2(split[3])}-${pad2(split[1])}T09:00:00+08:00`);
  return null;
}

/** 栏目导航（「燕大 · 要闻 news」之类）不是新闻，标题里带 news 结尾的一律丢掉 */
function isNavTitle(title) {
  return /news\s*$/i.test(title) || /^(通知公告|综合新闻|要闻|校园新闻|新闻中心|更多)$/.test(title);
}

/**
 * 豆瓣读书搜索列表（按 query / URL 中的 q）。
 * 用于作家名、书名等冷门关注点：条目与名称直接相关。
 */
async function fetchDoubanBook(source) {
  const query =
    String(source.query || '').trim() ||
    (() => {
      try {
        return new URL(source.url).searchParams.get('q') || '';
      } catch {
        return '';
      }
    })();
  if (!query) throw new Error('缺少豆瓣搜索关键词');
  const listUrl = `https://www.douban.com/search?cat=1001&q=${encodeURIComponent(query)}`;
  const res = await fetch(listUrl, {
    headers: { 'User-Agent': UA, Accept: 'text/html', Referer: 'https://www.douban.com/' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const blocks = html.split(/class="result"/i).slice(1);
  const items = [];
  const seen = new Set();
  for (const block of blocks) {
    const title = clean(/class="title"[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i.exec(block)?.[1] || '');
    const cast = clean(/class="subject-cast"[^>]*>([\s\S]*?)<\/span>/i.exec(block)?.[1] || '');
    const rating = clean(/class="rating_nums"[^>]*>([\s\S]*?)<\/span>/i.exec(block)?.[1] || '');
    const snippet = clean(/<p>([\s\S]*?)<\/p>/i.exec(block)?.[1] || '');
    const sid = /sid:\s*(\d+)/i.exec(block)?.[1];
    let href = '';
    const link2 = /url=(https?%3A%2F%2Fbook\.douban\.com%2Fsubject%2F\d+%2F)/i.exec(block)?.[1];
    if (link2) {
      try {
        href = decodeURIComponent(link2);
      } catch {
        href = '';
      }
    }
    if (!href && sid) href = `https://book.douban.com/subject/${sid}/`;
    if (!title || !href) continue;
    const blob = `${title} ${cast}`;
    if (!blob.includes(query)) continue;
    if (seen.has(href)) continue;
    seen.add(href);
    const year = /(\d{4})\s*$/.exec(cast)?.[1];
    const summaryParts = [cast, rating ? `评分 ${rating}` : '', year ? `${year} 年` : '', snippet].filter(Boolean);
    items.push({
      id: makeId(href, title),
      title,
      url: href,
      summary: clampText(summaryParts.join(' · '), 140),
      // 书目没有「发布时间」这个概念：ts 置 0 + dateless，进入「无发布时间」分组
      ts: 0,
      dateless: true,
      sourceId: source.id,
      sourceName: source.name,
    });
    if (items.length >= 24) break;
  }
  if (!items.length) throw new Error('豆瓣搜索未匹配到相关书目');
  return items;
}

async function fetchCampus(source) {
  const res = await fetch(source.url, {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const root = new URL(source.url).origin + '/';

  const seen = new Map();
  const now = Date.now();
  for (const chunk of html.split(/<li[\s>]/i).slice(1)) {
    const raw = campusDate(chunk);
    if (!raw) continue; // 没有日期的多半是导航/广告位，宁可少一条也不拿当前时间冒充
    const ts = Math.min(raw, now); // 「学术活动 · 11月26日」这类未来日期不顶到最上面
    const summary = clampText(/<p[^>]*>([\s\S]*?)<\/p>/i.exec(chunk)?.[1] || '', 120);
    for (const m of chunk.matchAll(/<a\b[^>]*href="([^"#]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
      const href = m[1].trim();
      if (!/\d+\/\d+\.(?:htm|html|shtml)$/i.test(href)) continue;
      const inner = m[2];
      const head = clampText(
        /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(inner)?.[1] ||
          /title="([^"]+)"/i.exec(inner)?.[1] ||
          inner,
        64
      );
      // 列表页把日期也放在链接文字里时（「…学术交流活动 2026-11-21」），标题末尾那截去掉
      const title = head.replace(/\s*\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s*$/, '').trim();
      if (title.length < 6 || isNavTitle(title)) continue;
      const url = absolute(href, root);
      const prev = seen.get(url);
      if (prev) {
        if (title.length > prev.title.length) prev.title = title; // 图片链接常带截断标题，留长的
        continue;
      }
      seen.set(url, {
        id: makeId(url, title),
        title,
        url,
        summary,
        ts,
        sourceId: source.id,
        sourceName: source.name,
      });
    }
  }
  const items = [...seen.values()];
  if (!items.length) throw new Error('页面结构未匹配到条目');
  return items;
}

/* ------------------------------------------------------------------ */
/* 行情                                                                */
/* ------------------------------------------------------------------ */

/** 金价卡主品种：沪金主力（国内习惯主看连续合约；日 K 走内盘接口） */
const PRIMARY_GOLD_KEY = 'nf_AU0';

/** 日 K 默认多取一些，渲染层再按 7/30/90 截取 */
const GOLD_SERIES_LIMIT = 90;

/**
 * 内置行情目录（设置里可勾选）。
 * layout:
 *   hf  — 外盘期货 / 贵金属延期（默认）
 *   nf  — 内盘期货
 *   gb  — 美股
 *   cn  — A 股 / 指数完整行情
 *   s   — 指数简版（s_sh000300）
 */
const QUOTE_META = {
  nf_AU0: {
    key: 'nf_AU0',
    name: '沪金主力',
    unit: '元/克',
    decimals: 2,
    chart: 'AU0',
    chartMarket: 'inner',
    accent: '#d9a94e',
    layout: 'nf',
    group: 'metal',
    pageUrl: 'https://finance.sina.com.cn/futures/quotes/AU0.shtml',
  },
  hf_GC: {
    key: 'hf_GC',
    name: '纽约金',
    unit: 'USD/oz',
    decimals: 2,
    chart: 'GC',
    chartMarket: 'global',
    accent: '#e0b25f',
    group: 'metal',
    pageUrl: 'https://finance.sina.com.cn/futures/quotes/GC.shtml',
  },
  hf_XAU: {
    key: 'hf_XAU',
    name: '伦敦金',
    unit: 'USD/oz',
    decimals: 2,
    chart: 'XAU',
    chartMarket: 'global',
    accent: '#e6c07a',
    group: 'metal',
    pageUrl: 'https://finance.sina.com.cn/futures/quotes/XAU.shtml',
  },
  // 黄金延期无公开日 K 接口；切到该品种时折线区提示暂无走势
  gds_AUTD: {
    key: 'gds_AUTD',
    name: '黄金 T+D',
    unit: '元/克',
    decimals: 2,
    accent: '#e0b25f',
    group: 'metal',
    pageUrl: 'https://finance.sina.com.cn/futures/quotes/AUTD.shtml',
  },
  hf_SI: {
    key: 'hf_SI',
    name: '纽约银',
    unit: 'USD/oz',
    decimals: 3,
    chart: 'SI',
    chartMarket: 'global',
    accent: '#a9b4c6',
    group: 'metal',
    pageUrl: 'https://finance.sina.com.cn/futures/quotes/SI.shtml',
  },
  gds_AGTD: {
    key: 'gds_AGTD',
    name: '白银 T+D',
    unit: '元/千克',
    decimals: 1,
    accent: '#a9b4c6',
    group: 'metal',
    pageUrl: 'https://finance.sina.com.cn/futures/quotes/AGTD.shtml',
  },
  gb_nvda: {
    key: 'gb_nvda',
    name: '英伟达',
    unit: 'USD',
    decimals: 2,
    accent: '#76b900',
    layout: 'gb',
    group: 'us',
    pageUrl: 'https://stock.finance.sina.com.cn/usstock/quotes/NVDA.html',
  },
  gb_aapl: {
    key: 'gb_aapl',
    name: '苹果',
    unit: 'USD',
    decimals: 2,
    accent: '#9aa3ad',
    layout: 'gb',
    group: 'us',
    pageUrl: 'https://stock.finance.sina.com.cn/usstock/quotes/AAPL.html',
  },
  gb_tsla: {
    key: 'gb_tsla',
    name: '特斯拉',
    unit: 'USD',
    decimals: 2,
    accent: '#e82127',
    layout: 'gb',
    group: 'us',
    pageUrl: 'https://stock.finance.sina.com.cn/usstock/quotes/TSLA.html',
  },
  gb_msft: {
    key: 'gb_msft',
    name: '微软',
    unit: 'USD',
    decimals: 2,
    accent: '#5ea3f0',
    layout: 'gb',
    group: 'us',
    pageUrl: 'https://stock.finance.sina.com.cn/usstock/quotes/MSFT.html',
  },
  sh000300: {
    key: 'sh000300',
    name: '沪深300',
    unit: '点',
    decimals: 2,
    chart: 'sh000300',
    chartMarket: 'cn',
    accent: '#f0a060',
    layout: 'cn',
    group: 'cn',
    pageUrl: 'https://finance.sina.com.cn/realstock/company/sh000300/nc.shtml',
  },
  sh600519: {
    key: 'sh600519',
    name: '贵州茅台',
    unit: '元',
    decimals: 2,
    chart: 'sh600519',
    chartMarket: 'cn',
    accent: '#c45c26',
    layout: 'cn',
    group: 'cn',
    pageUrl: 'https://finance.sina.com.cn/realstock/company/sh600519/nc.shtml',
  },
  // 新浪外盘比特币期货；现货常见 btc_* 代码实测为空
  hf_BTC: {
    key: 'hf_BTC',
    name: '比特币',
    unit: 'USD',
    decimals: 1,
    chart: 'BTC',
    chartMarket: 'global',
    accent: '#f2a900',
    group: 'crypto',
    pageUrl: 'https://finance.sina.com.cn/futures/quotes/BTC.shtml',
  },
};

/** 设置抽屉内建议勾选的内置清单（顺序即展示顺序） */
const QUOTE_CATALOG = Object.keys(QUOTE_META);

function normalizeQuoteKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
}

/** 按新浪代码前缀推断字段布局 / 默认单位 */
function inferQuoteLayout(key) {
  const k = normalizeQuoteKey(key);
  if (k.startsWith('nf_')) return 'nf';
  if (k.startsWith('gb_')) return 'gb';
  if (k.startsWith('s_')) return 's';
  if (/^(sh|sz)\d{6}$/.test(k)) return 'cn';
  return 'hf';
}

function defaultUnitForLayout(layout) {
  switch (layout) {
    case 'gb':
      return 'USD';
    case 'cn':
    case 's':
      return '点';
    case 'nf':
      return '元/克';
    default:
      return '';
  }
}

function defaultPageUrl(key, layout) {
  const k = normalizeQuoteKey(key);
  if (layout === 'gb' && k.startsWith('gb_')) {
    return `https://stock.finance.sina.com.cn/usstock/quotes/${k.slice(3).toUpperCase()}.html`;
  }
  if (layout === 'cn' && /^(sh|sz)\d{6}$/.test(k)) {
    return `https://finance.sina.com.cn/realstock/company/${k}/nc.shtml`;
  }
  if (layout === 's' && k.startsWith('s_')) {
    const code = k.slice(2);
    if (/^(sh|sz)\d{6}$/.test(code)) {
      return `https://finance.sina.com.cn/realstock/company/${code}/nc.shtml`;
    }
  }
  if ((layout === 'hf' || layout === 'nf') && k.includes('_')) {
    const sym = k.split('_').slice(1).join('_').toUpperCase();
    if (sym) return `https://finance.sina.com.cn/futures/quotes/${sym}.shtml`;
  }
  return '';
}

function sanitizeCustomQuote(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const key = normalizeQuoteKey(entry.key || entry.code || entry.id);
  if (!key || !/^[a-z][a-z0-9_]*$/.test(key)) return null;
  const layout = entry.layout || inferQuoteLayout(key);
  const name = String(entry.name || key).trim() || key;
  const decimals = Number.isFinite(Number(entry.decimals)) ? Math.max(0, Math.min(6, Number(entry.decimals))) : layout === 'gb' || layout === 'cn' ? 2 : 2;
  const unit = String(entry.unit || defaultUnitForLayout(layout)).trim();
  const accent = String(entry.accent || '#8ab4ff').trim() || '#8ab4ff';
  const out = {
    key,
    name,
    unit,
    decimals,
    layout,
    accent,
    group: 'custom',
    custom: true,
    pageUrl: String(entry.pageUrl || defaultPageUrl(key, layout) || '').trim(),
  };
  // A 股完整代码可走日 K；美股暂无稳定公开日 K
  if (layout === 'cn' && /^(sh|sz)\d{6}$/.test(key)) {
    out.chart = key;
    out.chartMarket = 'cn';
  } else if (layout === 'nf' && entry.chart) {
    out.chart = String(entry.chart);
    out.chartMarket = 'inner';
  } else if (layout === 'hf' && entry.chart) {
    out.chart = String(entry.chart);
    out.chartMarket = 'global';
  }
  return out;
}

function resolveQuoteMeta(key, customQuotes = []) {
  const k = normalizeQuoteKey(key);
  if (!k) return null;
  if (QUOTE_META[k]) return { ...QUOTE_META[k] };
  // 内置表键大小写：nf_AU0 等
  const builtin = QUOTE_META[key] || Object.values(QUOTE_META).find((m) => m.key === key || m.key.toLowerCase() === k);
  if (builtin) return { ...builtin };
  const custom = (Array.isArray(customQuotes) ? customQuotes : [])
    .map(sanitizeCustomQuote)
    .find((q) => q && (q.key === k || q.key === key));
  return custom || null;
}

/** 合并内置 + 自定义，供渲染层设置抽屉与 quotesMeta */
function buildQuotesMeta(customQuotes = []) {
  const out = { ...QUOTE_META };
  for (const raw of Array.isArray(customQuotes) ? customQuotes : []) {
    const q = sanitizeCustomQuote(raw);
    if (!q) continue;
    if (out[q.key] && !out[q.key].custom) continue; // 不覆盖内置
    out[q.key] = q;
  }
  return out;
}

/** 按行情 key 解析日 K 请求参数；无 chart 时返回 null */
function resolveQuoteChart(key, customQuotes = []) {
  const meta = resolveQuoteMeta(key, customQuotes);
  if (!meta?.chart) return null;
  return {
    key: meta.key,
    symbol: meta.chart,
    market: meta.chartMarket || 'inner',
    meta,
  };
}

/**
 * 日 K 收盘价与实时价应属同一量级。
 * 用于拦截「主品种已是沪金、缓存日 K 仍是纽约金盎司价」这类错配。
 */
function seriesMatchesQuote(series, quote) {
  if (!Array.isArray(series) || !series.length) return false;
  if (!quote || quote.last == null || !Number.isFinite(Number(quote.last))) return true;
  const lastClose = num(series[series.length - 1]?.close);
  if (lastClose == null) return false;
  const live = Number(quote.last);
  if (!(live > 0)) return true;
  const ratio = lastClose / live;
  return ratio > 0.72 && ratio < 1.4;
}

function num(v) {
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

/** 内盘期货的时间是 HHMMSS 数字串，转成和 hf_ 一致的 HH:MM:SS */
function hhmmss(t = '') {
  const s = String(t).trim();
  return /^\d{6}$/.test(s) ? `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}` : s;
}

function parseQuoteFields(meta, raw) {
  const f = String(raw || '').split(',');
  if (!f.length || (f.length === 1 && !f[0])) return null;
  const layout = meta.layout || inferQuoteLayout(meta.key);

  if (layout === 'nf') {
    // 内盘期货：名称,时间 HHMMSS,开,高,低,?,买,卖,最新,?,昨结算,...
    const last = num(f[8]);
    if (last == null || f.length < 18) return null;
    const prevClose = num(f[10]);
    return {
      last,
      prevClose,
      open: num(f[2]),
      high: num(f[3]),
      low: num(f[4]),
      time: hhmmss(f[1]),
      date: (f[17] || '').trim(),
      change: prevClose ? last - prevClose : null,
      changePct: prevClose ? ((last - prevClose) / prevClose) * 100 : null,
    };
  }

  if (layout === 'gb') {
    // 美股：名称,现价,涨跌幅%,日期时间,涨跌额,今开,最高,最低,...
    const last = num(f[1]);
    if (last == null || f.length < 8) return null;
    const changePct = num(f[2]);
    const change = num(f[4]);
    const stamp = String(f[3] || '').trim();
    const [datePart, timePart] = stamp.includes(' ') ? stamp.split(/\s+/, 2) : [stamp, ''];
    const open = num(f[5]);
    return {
      last,
      prevClose: change != null ? last - change : null,
      open,
      high: num(f[6]),
      low: num(f[7]),
      time: (timePart || '').trim(),
      date: (datePart || '').trim(),
      change,
      changePct,
    };
  }

  if (layout === 'cn') {
    // A 股/指数：名称,今开,昨收,最新,最高,最低,...,日期,时间
    const last = num(f[3]);
    if (last == null || f.length < 6) return null;
    const prevClose = num(f[2]);
    return {
      last,
      prevClose,
      open: num(f[1]),
      high: num(f[4]),
      low: num(f[5]),
      time: (f[31] || '').trim(),
      date: (f[30] || '').trim(),
      change: prevClose ? last - prevClose : null,
      changePct: prevClose ? ((last - prevClose) / prevClose) * 100 : null,
    };
  }

  if (layout === 's') {
    // 简版指数：名称,现价,涨跌额,涨跌幅%,成交量,成交额
    const last = num(f[1]);
    if (last == null || f.length < 4) return null;
    const change = num(f[2]);
    const changePct = num(f[3]);
    return {
      last,
      prevClose: change != null ? last - change : null,
      open: null,
      high: null,
      low: null,
      time: '',
      date: '',
      change,
      changePct,
    };
  }

  // hf / gds 外盘期货：现价,,买,卖,高,低,时间,昨收,今开,...,日期,名称
  if (f.length < 9) return null;
  const last = num(f[0]);
  if (last == null) return null;
  const prevClose = num(f[7]);
  const open = num(f[8]);
  return {
    last,
    prevClose,
    open,
    high: num(f[4]),
    low: num(f[5]),
    time: (f[6] || '').trim(),
    date: (f[12] || '').trim(),
    change: prevClose ? last - prevClose : null,
    changePct: prevClose ? ((last - prevClose) / prevClose) * 100 : null,
  };
}

/**
 * 新浪行情接口返回 GBK 编码的 js 片段。
 * keys 为 config.quotes；customQuotes 用于解析用户自选代码。
 */
async function fetchQuotes(keys, { customQuotes = [] } = {}) {
  const metaByKey = new Map();
  for (const raw of Array.isArray(keys) ? keys : []) {
    const meta = resolveQuoteMeta(raw, customQuotes);
    if (meta) metaByKey.set(meta.key, meta);
  }
  const wanted = [...metaByKey.keys()];
  if (!wanted.length) return [];

  const res = await fetch(`https://hq.sinajs.cn/list=${wanted.join(',')}`, {
    headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  let text;
  try {
    text = new TextDecoder('gbk').decode(buf);
  } catch {
    text = buf.toString('latin1');
  }

  const out = [];
  const seen = new Set();
  const re = /var hq_str_([A-Za-z0-9_]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(text))) {
    const respKey = m[1];
    const meta =
      metaByKey.get(respKey) ||
      metaByKey.get(respKey.toLowerCase()) ||
      [...metaByKey.values()].find((x) => x.key.toLowerCase() === respKey.toLowerCase());
    if (!meta || seen.has(meta.key)) continue;
    const parsed = parseQuoteFields(meta, m[2]);
    if (!parsed) continue;
    seen.add(meta.key);
    out.push({ ...meta, ...parsed });
  }
  // 按自选顺序返回
  return wanted.map((k) => out.find((q) => q.key === k)).filter(Boolean);
}

/**
 * 当日分时（按分钟，界面按时间轴展示）。
 * - inner：InnerFuturesNewService.getMinLine
 * - global：GlobalFuturesService.getGlobalFuturesMinLine
 * - cn：5 分钟 K，截取当日
 * @returns {Promise<{ date: string, time: string, close: number, high: number|null, low: number|null }[]>}
 */
async function fetchIntradaySeries(symbol = 'AU0', market = 'inner') {
  if (market === 'cn') {
    const url = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${encodeURIComponent(symbol)}&scale=5&ma=no&datalen=240`;
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new Error('分时数据格式异常');
    const mapped = rows
      .map((r) => {
        const stamp = String(r.day || r.date || '').trim();
        const close = num(r.close);
        if (close == null || !stamp) return null;
        const [datePart, timePart = ''] = stamp.split(/\s+/, 2);
        return {
          date: stamp,
          time: timePart.slice(0, 5) || datePart,
          close,
          high: num(r.high),
          low: num(r.low),
        };
      })
      .filter(Boolean);
    if (!mapped.length) return [];
    const day = String(mapped[mapped.length - 1].date).slice(0, 10);
    return mapped.filter((r) => String(r.date).startsWith(day));
  }

  if (market === 'global') {
    const service = `GlobalFuturesService.getGlobalFuturesMinLine?symbol=${encodeURIComponent(symbol)}`;
    const url = `https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20t=/${service}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const start = text.indexOf('[');
    const end = text.lastIndexOf(']');
    if (start < 0 || end <= start) throw new Error('分时数据格式异常');
    const rows = JSON.parse(text.slice(start, end + 1));
    if (!Array.isArray(rows)) throw new Error('分时数据格式异常');
    return rows
      .map((r) => {
        if (!Array.isArray(r) || r.length < 2) return null;
        // 首点常带交易日；后续为 [HH:MM, price, ..., "YYYY-MM-DD HH:MM:SS"]
        const stamp = String(r[r.length - 1] || '').trim();
        const time =
          /^\d{2}:\d{2}/.test(String(r[0]))
            ? String(r[0]).slice(0, 5)
            : stamp.includes(' ')
              ? stamp.split(/\s+/)[1]?.slice(0, 5) || ''
              : String(r[4] || '').slice(0, 5);
        const close = num(r[1]);
        if (close == null || !time) return null;
        const date = /^\d{4}-\d{2}-\d{2}/.test(stamp)
          ? stamp.slice(0, 16)
          : /^\d{4}-\d{2}-\d{2}/.test(String(r[0]))
            ? `${String(r[0]).slice(0, 10)} ${time}`
            : time;
        return { date, time, close, high: close, low: close };
      })
      .filter(Boolean);
  }

  // 内盘期货分时：首点 ["21:00", price, avg, vol, oi, open?, "YYYY-MM-DD"]，后续无日期
  const service = `InnerFuturesNewService.getMinLine?symbol=${encodeURIComponent(symbol)}`;
  const url = `https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20t=/${service}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end <= start) throw new Error('分时数据格式异常');
  const rows = JSON.parse(text.slice(start, end + 1));
  if (!Array.isArray(rows)) throw new Error('分时数据格式异常');
  let sessionDate = '';
  return rows
    .map((r) => {
      if (!Array.isArray(r) || r.length < 2) return null;
      const time = String(r[0] || '').slice(0, 5);
      const close = num(r[1]);
      if (close == null || !/^\d{2}:\d{2}$/.test(time)) return null;
      if (r.length >= 7 && /^\d{4}-\d{2}-\d{2}/.test(String(r[6] || ''))) {
        sessionDate = String(r[6]).slice(0, 10);
      }
      const date = sessionDate ? `${sessionDate} ${time}` : time;
      return { date, time, close, high: close, low: close };
    })
    .filter(Boolean);
}

/**
 * 近 N 个交易日的日 K（默认 90，前端再按周期截取）。
 * - inner：内盘期货 InnerFuturesNewService
 * - global：外盘 GlobalFuturesService
 * - cn：A 股/指数 CN_MarketData.getKLineData
 */
async function fetchGoldSeries(symbol = 'AU0', market = 'inner', limit = GOLD_SERIES_LIMIT) {
  const take = Math.max(7, Math.min(120, Number(limit) || GOLD_SERIES_LIMIT));

  if (market === 'cn') {
    const url = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${encodeURIComponent(symbol)}&scale=240&ma=no&datalen=${take}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new Error('日 K 数据格式异常');
    return rows
      .map((r) => ({
        date: r.day || r.date,
        close: num(r.close),
        high: num(r.high),
        low: num(r.low),
      }))
      .filter((r) => r.close != null && r.date)
      .slice(-take);
  }

  const service =
    market === 'inner'
      ? `InnerFuturesNewService.getDailyKLine?symbol=${encodeURIComponent(symbol)}`
      : `GlobalFuturesService.getGlobalFuturesDailyKLine?symbol=${encodeURIComponent(symbol)}`;
  const url = `https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20t=/${service}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://finance.sina.com.cn' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end <= start) throw new Error('日 K 数据格式异常');
  const rows = JSON.parse(text.slice(start, end + 1));
  return rows
    .map((r) => ({
      date: r.date || r.d,
      close: num(r.close ?? r.c),
      high: num(r.high ?? r.h),
      low: num(r.low ?? r.l),
    }))
    .filter((r) => r.close != null && r.date)
    .slice(-take);
}

/* ------------------------------------------------------------------ */
/* 聚合                                                                */
/* ------------------------------------------------------------------ */

function resolveSource(id, customFeeds = []) {
  if (CATALOG[id]) return { id, ...CATALOG[id] };
  const custom = customFeeds.find((f) => f.id === id);
  if (!custom) return null;
  const kind = custom.kind || 'rss';
  const query = custom.query || '';
  const url =
    custom.url ||
    (kind === 'doubanBook' && query
      ? `https://www.douban.com/search?cat=1001&q=${encodeURIComponent(query)}`
      : '');
  return {
    id,
    name: custom.name,
    kind,
    url,
    query: query || undefined,
    accent: custom.accent || '#8ab4ff',
  };
}

/**
 * 并发打同一镜像会把公共反代挤到 15s 超时（12 源同秒齐发时实测过两次），
 * 因此源之间限流：最多同时 4 个请求，其余排队。抓取本身已有重试兜底。
 */
const SOURCE_CONCURRENCY = 4;

/** 以固定并发跑完一组「返回 Promise 的 thunk」，thunk 内部自行吞掉错误。 */
async function runLimited(tasks, limit) {
  const queue = tasks.slice();
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) {
      const task = queue.shift();
      await task();
    }
  });
  await Promise.all(workers);
}

/**
 * 源 id → 启用中的关注点 id 集合。
 * collect / 缓存回填共用，避免「勾了源但条目 topics 还是旧的」。
 */
function topicIdsBySource(config) {
  const bySource = new Map();
  for (const topic of config.topics || []) {
    if (!topic || topic.enabled === false) continue;
    for (const sid of topic.sources || []) {
      if (!sid) continue;
      if (!bySource.has(sid)) bySource.set(sid, new Set());
      bySource.get(sid).add(topic.id);
    }
  }
  return bySource;
}

/** 按当前配置重写条目的 topics（自定义 RSS / 关注点增删后立刻对齐）。 */
function assignTopics(items, config) {
  const bySource = topicIdsBySource(config);
  const topicById = new Map((config.topics || []).filter((t) => t && t.id).map((t) => [t.id, t]));
  return (items || []).map((it) => {
    const set = bySource.get(it.sourceId);
    let topics = set ? [...set] : [];
    // 非专用源须过关注点关键词门闩（自定义名等），避免通识源串台
    if (topics.length) {
      topics = topics.filter((tid) => {
        const topic = topicById.get(tid);
        if (!topic || topic.enabled === false) return false;
        return topicAllowsItem(topic, it);
      });
    }
    return { ...it, topics };
  });
}

/**
 * 抓取所有被关注点引用的源，同一源只抓一次。
 * 返回 { items, health }，永远 resolve（失败进 health.error）。
 */
async function collect(config, { since = 0 } = {}) {
  const customFeeds = config.customFeeds || [];
  const bySource = topicIdsBySource(config);

  const health = [];
  const items = [];
  const tasks = [...bySource.entries()].map(([sid, topicIds]) => async () => {
    const source = resolveSource(sid, customFeeds);
    if (!source) {
      health.push({ id: sid, name: sid, ok: false, error: '未注册的数据源', ms: 0, count: 0 });
      return;
    }
    const started = Date.now();
    try {
      let fetched;
      if (source.kind === 'shtech') fetched = await fetchShtech(source);
      else if (source.kind === 'chsi') fetched = await fetchChsi(source);
      else if (source.kind === 'campus') fetched = await fetchCampus(source);
      else if (source.kind === 'arxiv') fetched = await fetchArxiv(source);
      else if (source.kind === 'doubanBook') fetched = await fetchDoubanBook(source);
      else if (source.id === 'jin10') fetched = await fetchJin10Flash(source).catch(() => fetchFeed(source));
      else if (source.id === 'weibo') fetched = await fetchWeiboHot(source);
      else fetched = await fetchFeed(source);
      const ms = Date.now() - started;
      // 兜底：任何抓取器返回的条目，只要时间戳不可用，一律降级为「无发布时间」，
      // 避免某个源偷偷用 Date.now() 让旧内容冒充最新（豆瓣书目踩过两次）
      const full = fetched
        .filter((it) => it.title && it.url)
        .map((it) => {
          const ts = Number(it.ts);
          return Number.isFinite(ts) && ts > 0 ? { ...it, ts } : { ...it, ts: 0, dateless: true };
        });
      // 热榜只取前 12 条上榜话题：再往后都是长尾，没必要挤占「全部」视图
      const cap = source.id === 'weibo' ? 12 : 40;
      const topicById = new Map((config.topics || []).filter((t) => t && t.id).map((t) => [t.id, t]));
      const list = full.slice(0, cap).flatMap((it) => {
        const topics = [...topicIds].filter((tid) => {
          const topic = topicById.get(tid);
          if (!topic || topic.enabled === false) return false;
          return topicAllowsItem(topic, { ...it, sourceId: source.id });
        });
        if (!topics.length) return [];
        return [{ ...it, accent: source.accent, topics }];
      });
      items.push(...list);
      health.push({ id: sid, name: source.name, ok: true, ms, count: full.length, error: null });
    } catch (err) {
      health.push({
        id: sid,
        name: source.name,
        ok: false,
        ms: Date.now() - started,
        count: 0,
        error: err?.message || String(err),
      });
    }
  });

  await runLimited(tasks, SOURCE_CONCURRENCY);

  // 去重（同一条新闻可能被多个关注点引用，合并 topics）
  const map = new Map();
  for (const it of items) {
    if (since && it.ts < since) continue;
    const hit = map.get(it.id);
    if (hit) {
      hit.topics = [...new Set([...hit.topics, ...it.topics])];
    } else {
      map.set(it.id, { ...it });
    }
  }

  const merged = [...map.values()].sort((a, b) => b.ts - a.ts);
  return { items: merged, health };
}


/**
 * 每日一句 / 文案：网易云热评（hitokoto c=j）。
 * 不用新闻标题凑数——那是「资讯」，不是文案。
 * 返回 { text, credit, at, date } 或 { error }。
 */
async function fetchDailyQuote() {
  const now = new Date();
  const date = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('-');
  const junk = /^(无|未知|无名氏|佚名|网络|网友|其他|QQ音乐|网易云音乐)$/;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const url =
        'https://v1.hitokoto.cn/?c=j&min_length=10&max_length=34&encode=json&charset=utf-8&_=' +
        Date.now() +
        attempt;
      const res = await fetch(url, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const text = String(data.hitokoto || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      // 跳过日文假名、纯英文条目
      if (/[\u3040-\u30ff]/.test(text)) continue;
      if (!/[\u4e00-\u9fa5]/.test(text)) continue;
      const who = String(data.from_who || '').trim();
      const from = String(data.from || '').trim();
      const parts = [];
      if (who && !junk.test(who)) parts.push(who);
      if (from && from !== who && !junk.test(from)) parts.push(from);
      const credit = parts.join(' · ');
      return { text, credit, at: Date.now(), date };
    } catch (err) {
      // 换一次重试
    }
  }
  return { error: 'daily-unavailable' };
}

module.exports = {
  CATALOG,
  QUOTE_META,
  QUOTE_CATALOG,
  PRIMARY_GOLD_KEY,
  GOLD_SERIES_LIMIT,
  collect,
  fetchQuotes,
  fetchGoldSeries,
  fetchDailyQuote,
  fetchIntradaySeries,
  resolveQuoteMeta,
  resolveQuoteChart,
  buildQuotesMeta,
  sanitizeCustomQuote,
  normalizeQuoteKey,
  seriesMatchesQuote,
  resolveSource,
  topicIdsBySource,
  assignTopics,
  clean,
  clampText,
  decodeEntities,
};
