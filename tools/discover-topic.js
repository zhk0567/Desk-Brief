'use strict';

/**
 * 按关注点名称跑发现流程：主题包探测 + 豆瓣检索 + 可选 Ollama，
 * 写入 data/config.json 并试抓条目。
 * 用法：node tools/discover-topic.js [名称]
 * 例：node tools/discover-topic.js 某位作家
 */

const path = require('node:path');
const { createStore } = require('../lib/store');
const { CATALOG, collect } = require('../lib/sources');
const { discoverSourcesForTopicName } = require('../lib/discoverSources');
const { suggestSourcesForTopicName } = require('../lib/suggestSources');

const ROOT = path.join(__dirname, '..');
const NAME = process.argv[2] || '示例主题';

(async () => {
  const store = createStore(ROOT);
  const cfg = store.getConfig();
  const catalogIds = Object.keys(CATALOG).filter((id) => !CATALOG[id].disabled);

  console.log('== builtin suggest ==');
  console.log(suggestSourcesForTopicName(NAME, catalogIds));

  console.log('\n== discover (may take ~30s) ==');
  const t0 = Date.now();
  const discovery = await discoverSourcesForTopicName(NAME, { catalogIds, useOllama: true });
  console.log('elapsed', Date.now() - t0, 'ms');
  console.log(JSON.stringify({
    mode: discovery.mode,
    theme: discovery.theme,
    reason: discovery.reason,
    sourceIds: discovery.sourceIds,
    feeds: discovery.customFeeds.map((f) => ({ id: f.id, name: f.name, kind: f.kind || 'rss', url: f.url })),
    probed: discovery.probed,
  }, null, 2));

  if (!discovery.sourceIds.length) {
    console.log('\nNo sources found; leave config unchanged.');
    process.exit(1);
  }

  const topic = (cfg.topics || []).find((t) => t && String(t.name).trim() === NAME);
  if (!topic) {
    console.log('\nTopic not found in config:', NAME);
    process.exit(1);
  }

  const names = discovery.sourceIds.map((id) => {
    const hit = discovery.customFeeds.find((f) => f.id === id);
    return hit?.name || CATALOG[id]?.name || id;
  });

  const customFeeds = [...(cfg.customFeeds || []), ...discovery.customFeeds];
  const topics = (cfg.topics || []).map((t) => {
    if (t.id !== topic.id) return t;
    return {
      ...t,
      sources: [...new Set(discovery.sourceIds)],
      autoSources: true,
      discoverMeta: {
        theme: discovery.theme || 'other',
        reason: discovery.reason || '',
        at: Date.now(),
        names,
      },
    };
  });

  const next = store.saveConfig({ customFeeds, topics });
  const saved = next.topics.find((t) => t.id === topic.id);
  console.log('\n== saved topic ==');
  console.log(JSON.stringify(saved, null, 2));
  console.log('customFeeds now', (next.customFeeds || []).length);

  console.log('\n== collect sample ==');
  const { items, health } = await collect({
    topics: [{ id: topic.id, name: NAME, sources: saved.sources, enabled: true, discoverMeta: saved.discoverMeta }],
    customFeeds: next.customFeeds,
  });
  for (const h of health) {
    console.log(`${h.ok ? 'OK' : 'FAIL'} ${h.id} ${h.ms}ms count=${h.count} ${h.error || ''}`);
  }
  console.log('items', items.length);
  for (const it of items.slice(0, 8)) {
    console.log('-', it.sourceName, '|', it.title.slice(0, 40), '|', (it.summary || '').slice(0, 36));
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
