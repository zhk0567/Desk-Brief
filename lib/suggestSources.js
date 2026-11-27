'use strict';

/**
 * 按关注点名称推荐数据源（新建弹层 / 空源回填 / 错配迁移共用）。
 * catalog 可为：源 id 数组、{id,disabled}[]、或 id→meta 的对象表。
 * 始终避开 disabled。
 *
 * 约定（高置信才自动勾选，禁止通识兜底）：
 * - 校名 → 对应校园源
 * - 金价/贵金属 → jin10
 * - AI / 大模型等 → qbitai + hackernews + hnAI + mittr + verge
 * - 海外科技 / 科技英语 → The Verge、TechCrunch、WIRED、Ars、MIT TR 等
 * - 国际要闻 / 海外新闻 → BBC、路透、NYT、NPR、WSJ 等
 * - 科学 / Nature → Nature、ScienceDaily、Phys.org、IEEE
 * - 考试 / 招生类 → 内置的招考栏目源；没有匹配就交给 discoverSources
 * - 热榜/热搜 → weibo
 * - 钢琴/转谱 → arxivPiano
 * - 创业/融资 → kr36flash / cyzone / ifanr / techcrunch / producthunt
 * - 文学/书评/作家 → 书评与思想主题包（新京报书评、澎湃思想、LitHub 等）
 * - 无明确匹配 → []（交给 discoverSources 异步检索；绝不塞 sspai / 微博 / 量子位充数）
 * - 微博热搜只推荐给「热榜/热搜」类关注点
 */

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.DeskBriefSuggest = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /** 考试 / 招生向 catalog 源（可被 data/local-sources.json 覆盖或补充） */
  const EXAM_SOURCE_IDS = ['chsiKydt', 'chsiFstj', 'chsiZcdh'];

  /** 文学 / 书评 / 文化主题包 */
  const LITERATURE_SOURCE_IDS = [
    'xjbBookReview',
    'jgBookReview',
    'pengpaiThought',
    'pengpaiSixiangWx',
    'lithub',
  ];

  /** 海外科技 / 产品 / 开发者社区 */
  const OVERSEAS_TECH_SOURCE_IDS = [
    'verge',
    'techcrunch',
    'wired',
    'arstechnica',
    'mittr',
    'cnet',
    'slashdot',
    'smashing',
    'infoq',
    'ieee',
    'producthunt',
    'lobsters',
    'hnBest',
    'devto',
    'hackernews',
  ];

  /** AI 向海外补充源（与量子位搭配） */
  const OVERSEAS_AI_SOURCE_IDS = ['hackernews', 'hnAI', 'mittr', 'verge', 'arstechnica', 'wired'];

  /** 国际要闻 */
  const WORLD_NEWS_SOURCE_IDS = [
    'bbcWorld',
    'reutersWorld',
    'nytWorld',
    'npr',
    'wsjWorld',
    'politico',
    'thehill',
  ];

  /** 海外科学 */
  const OVERSEAS_SCIENCE_SOURCE_IDS = ['nature', 'sciencedaily', 'physorg', 'ieee', 'mittr'];

  /** 内置 catalog id（自定义 RSS 不在此列，挂靠后视为用户专用源） */
  const BUILTIN_SOURCE_IDS = [
    'qbitai',
    'jiqizhixin',
    'hackernews',
    'kr36',
    'sspai',
    'weibo',
    'jin10',
    'shtech',
    'ysu',
    'buaa',
    'lit',
    'arxivPiano',
    'kr36flash',
    'cyzone',
    'ifanr',
    ...EXAM_SOURCE_IDS,
    ...LITERATURE_SOURCE_IDS,
    ...OVERSEAS_TECH_SOURCE_IDS,
    ...OVERSEAS_AI_SOURCE_IDS,
    ...WORLD_NEWS_SOURCE_IDS,
    ...OVERSEAS_SCIENCE_SOURCE_IDS,
  ];

  /**
   * 旧版「智能补源」通识兜底集合：名称无语义匹配时绝不应再保留。
   * sspai 从未进入高置信规则，出现即视为污染信号。
   */
  const GENERAL_FALLBACK_IDS = ['sspai', 'qbitai', 'hackernews'];

  /**
   * 非招考向源：挂在考试类关注点上时必须过关键词关，否则一律剥离。
   */
  const EXAM_UNRELATED_SOURCE_IDS = [
    'sspai',
    'shtech',
    'ysu',
    'buaa',
    'lit',
    'qbitai',
    'hackernews',
    'weibo',
    'jin10',
    'arxivPiano',
    'kr36flash',
    'cyzone',
    'ifanr',
    ...OVERSEAS_TECH_SOURCE_IDS,
    ...OVERSEAS_AI_SOURCE_IDS,
    ...WORLD_NEWS_SOURCE_IDS,
    ...OVERSEAS_SCIENCE_SOURCE_IDS,
  ];

  /** 标题/摘要命中任一即可视为考试 / 招生向内容 */
  const EXAM_KEYWORDS = [
    '考公',
    '复试',
    '调剂',
    '报录比',
    '研究生招生',
    '保研',
    '推免',
    '硕士研究生',
    '博士研究生',
    '初试',
    '国家线',
    '分数线',
    '招生简章',
    '招生目录',
    '准考证',
    '网报',
    '确认考点',
    '公务员',
    '国考',
    '省考',
    '事业编',
    '高考',
    '四六级',
    '专升本',
    '教育考试',
    '联考',
    '专硕',
    '学硕',
  ];

  const EXAM_TOPIC_RE =
    /考公|高考|研究生|教育考试|四六级|专升本|公务员|国考|省考|事业编|调剂|复试|招生/;

  function normalizeAvailable(catalog) {
    if (!catalog) return [];
    if (Array.isArray(catalog)) {
      return catalog
        .map((s) => {
          if (typeof s === 'string') return s;
          if (s && typeof s === 'object' && s.id && !s.disabled) return s.id;
          return null;
        })
        .filter(Boolean);
    }
    if (typeof catalog === 'object') {
      return Object.entries(catalog)
        .filter(([, meta]) => meta && !meta.disabled)
        .map(([id, meta]) => (meta && meta.id) || id);
    }
    return [];
  }

  function normalizeName(name) {
    return String(name || '')
      .trim()
      .toLowerCase();
  }

  /** 名称是否表示「全网热榜/热搜」类关注点（才允许推荐 weibo） */
  function isHotListTopicName(name) {
    return /热榜|热搜|微博|热点|全网/.test(normalizeName(name));
  }

  /** 考试 / 招生类关注点 */
  function isExamTopicName(name) {
    return EXAM_TOPIC_RE.test(normalizeName(name));
  }

  function isAiTopicName(name) {
    const n = normalizeName(name);
    return (
      /\bai\b|人工智能|大模型|llm|gpt|deepseek|claude|openai|gemini|机器学习|神经网络|半导体|芯片|量子位/.test(n) ||
      (/智能/.test(n) && !/智能制造学院/.test(n))
    );
  }

  function isLiteratureTopicName(name) {
    return /文学|书评|散文|小说|诗歌|诗集|读书|作家|文化|名著|随笔|文坛|书局|出版|阅读|诗词|剧本|戏剧/.test(
      normalizeName(name)
    );
  }

  function isOverseasTechTopicName(name) {
    const n = normalizeName(name);
    return /海外科技|国外科技|国际科技|科技英语|硅谷|english tech|overseas tech|foreign tech|tech news/.test(
      n
    );
  }

  function isWorldNewsTopicName(name) {
    const n = normalizeName(name);
    return /国际要闻|国际新闻|海外新闻|世界新闻|world news|global news|外媒|国际时事/.test(n);
  }

  function isScienceTopicName(name) {
    const n = normalizeName(name);
    return /科学|科研|自然|nature|science|物理|生物|医学前沿/.test(n) && !/金融科技|计算机科学学院/.test(n);
  }

  function isExamCatalogSource(id) {
    return EXAM_SOURCE_IDS.includes(String(id || ''));
  }

  /** 关注点挂的全是「招考栏目」类源 → 按考试类处理，不必依赖关注点名字里出现某个词 */
  function topicIsExamCatalogOnly(topic) {
    const list = (Array.isArray(topic && topic.sources) ? topic.sources : []).filter(Boolean);
    return list.length > 0 && list.every((sid) => isExamCatalogSource(sid));
  }

  function isExamUnrelatedSource(id) {
    return EXAM_UNRELATED_SOURCE_IDS.includes(String(id || ''));
  }

  function isBuiltinSource(id) {
    return BUILTIN_SOURCE_IDS.includes(String(id || ''));
  }

  function matchesExamKeywords(title, summary) {
    const text = `${title || ''} ${summary || ''}`;
    if (!text.trim()) return false;
    return EXAM_KEYWORDS.some((kw) => text.includes(kw));
  }

  /**
   * 高置信匹配的源 id（不看 catalog 可用性）。
   * 无规则命中时返回 [] —— 调用方不得再塞通识源。
   */
  function matchSourceIdsForTopicName(name) {
    const n = normalizeName(name);
    if (!n) return [];

    // 行情 / 热榜 / 创业 / 钢琴
    if (/金价|金十|贵金属|白银|黄金|宏观|外汇|原油|期货/.test(n) || (/^金|银/.test(n) && !/金融科技/.test(n))) {
      return ['jin10'];
    }
    if (isHotListTopicName(n)) return ['weibo'];
    if (/创业|融资|投资|风投|startup|一级市场|product hunt/.test(n)) {
      return ['kr36flash', 'cyzone', 'ifanr', 'techcrunch', 'producthunt'];
    }
    if (/论文|预印本|arxiv|paper/i.test(n)) return [];

    // 考试 / 招生类：内置源不含此类，交给 discoverSources 按名称检索
    if (isExamTopicName(n)) return [];

    // 泛校园（非具体校名、非考试）
    if (/高校|大学|校园/.test(n)) return []; // 高校源按校名检索，不预置具体学校

    // 国际要闻 / 海外新闻
    if (isWorldNewsTopicName(n)) return [...WORLD_NEWS_SOURCE_IDS];

    // 海外科技（显式命名，避免「科技」过宽误命中国内源）
    if (isOverseasTechTopicName(n)) return [...OVERSEAS_TECH_SOURCE_IDS];

    // 科学 / Nature
    if (isScienceTopicName(n)) return [...OVERSEAS_SCIENCE_SOURCE_IDS];

    // AI / 大模型（不含「科技|技术」等过宽词，避免随意名称误命中）
    if (isAiTopicName(n)) return ['qbitai', ...OVERSEAS_AI_SOURCE_IDS];

    // 文学 / 书评 / 文化主题包（作者人名没有关键词时走 discoverSources）
    if (isLiteratureTopicName(n)) return [...LITERATURE_SOURCE_IDS];

    return [];
  }

  /**
   * @param {string} name 关注点名称
   * @param {string[]|{id:string,disabled?:boolean}[]|Record<string, {id?:string,disabled?:boolean}>} catalog
   * @returns {string[]} 推荐的源 id（已过滤 disabled）；无高置信匹配时返回 []
   */
  function suggestSourcesForTopicName(name, catalog) {
    const available = normalizeAvailable(catalog);
    const intended = matchSourceIdsForTopicName(name);
    return [...new Set(intended.filter((id) => available.includes(id)))];
  }

  /**
   * 源是否对该关注点「专用」：高置信推荐命中，或用户自定义 RSS。
   * 发现流程挂上的文学主题包（discoverMeta.theme=literature）也视为专用。
   * 专用源归属时豁免标题关键词门闩。
   */
  function isDedicatedSourceForTopic(sourceId, topicName, topic) {
    const sid = String(sourceId || '');
    if (!sid) return false;
    if (!isBuiltinSource(sid)) return true;
    if (matchSourceIdsForTopicName(topicName).includes(sid)) return true;
    const theme = topic && topic.discoverMeta && topic.discoverMeta.theme;
    if (theme === 'literature' && LITERATURE_SOURCE_IDS.includes(sid)) return true;
    if (theme === 'tech' && OVERSEAS_TECH_SOURCE_IDS.includes(sid)) return true;
    if (theme === 'world' && WORLD_NEWS_SOURCE_IDS.includes(sid)) return true;
    if (theme === 'science' && OVERSEAS_SCIENCE_SOURCE_IDS.includes(sid)) return true;
    return false;
  }

  /** 从关注点名称提取标题过滤关键词 */
  function topicMatchKeywords(name) {
    const raw = String(name || '').trim();
    if (!raw) return [];
    if (isExamTopicName(raw)) return EXAM_KEYWORDS.slice();

    const keys = [raw];
    const en = raw.match(/[A-Za-z][A-Za-z0-9+.#-]{1,}/g);
    if (en) keys.push(...en);
    // 去掉过短 token，减少误伤
    return [...new Set(keys.map((k) => k.trim()).filter((k) => k.length >= 2))];
  }

  function matchesTopicKeywords(title, summary, name) {
    const text = `${title || ''} ${summary || ''}`;
    if (!text.trim()) return false;
    const keys = topicMatchKeywords(name);
    if (!keys.length) return false;
    const lower = text.toLowerCase();
    return keys.some((kw) => {
      const k = String(kw);
      if (!k) return false;
      if (/[A-Za-z]/.test(k)) return lower.includes(k.toLowerCase());
      return text.includes(k);
    });
  }

  /**
   * 考试类关注点是否保留某条目：专用源直接放行；其余源须标题/摘要命中关键词。
   */
  function examTopicAllowsItem(item) {
    if (!item) return false;
    if (isExamCatalogSource(item.sourceId)) return true;
    return matchesExamKeywords(item.title, item.summary);
  }

  /**
   * 通用归属门闩：专用源 / 自定义 RSS 放行；其余须标题关键词命中关注点名称。
   * @param {{ name?: string, id?: string }} topic
   * @param {{ sourceId?: string, title?: string, summary?: string }} item
   */
  function topicAllowsItem(topic, item) {
    if (!topic || !item) return false;
    const name = topic.name || topic.id || '';
    if (isDedicatedSourceForTopic(item.sourceId, name, topic)) return true;
    if (isExamTopicName(name) || topicIsExamCatalogOnly(topic)) return examTopicAllowsItem(item);
    return matchesTopicKeywords(item.title, item.summary, name);
  }

  /**
   * 是否像旧版通识兜底错挂：源全集落在 general fallback，且与高置信推荐不符。
   */
  function looksLikePollutedGeneralFill(sources, topicName) {
    const list = (Array.isArray(sources) ? sources : []).filter(Boolean);
    if (!list.length) return false;
    const general = new Set(GENERAL_FALLBACK_IDS);
    if (!list.every((s) => general.has(s))) return false;
    const guessed = matchSourceIdsForTopicName(topicName);
    if (!guessed.length) return true;
    // 含 sspai，或存在推荐外的通识源
    if (list.some((s) => !guessed.includes(s))) return true;
    return false;
  }

  return {
    suggestSourcesForTopicName,
    matchSourceIdsForTopicName,
    isHotListTopicName,
    isExamTopicName,
    isAiTopicName,
    isLiteratureTopicName,
    isOverseasTechTopicName,
    isWorldNewsTopicName,
    isScienceTopicName,
    isExamCatalogSource,
    topicIsExamCatalogOnly,
    isExamUnrelatedSource,
    isDedicatedSourceForTopic,
    isBuiltinSource,
    matchesExamKeywords,
    matchesTopicKeywords,
    topicMatchKeywords,
    examTopicAllowsItem,
    topicAllowsItem,
    looksLikePollutedGeneralFill,
    EXAM_SOURCE_IDS,
    EXAM_KEYWORDS,
    GENERAL_FALLBACK_IDS,
    BUILTIN_SOURCE_IDS,
    LITERATURE_SOURCE_IDS,
    OVERSEAS_TECH_SOURCE_IDS,
    OVERSEAS_AI_SOURCE_IDS,
    WORLD_NEWS_SOURCE_IDS,
    OVERSEAS_SCIENCE_SOURCE_IDS,
  };
});
