// 自检：把 CATALOG 里所有源跑一遍 collect()，看健康度与条目质量（不写 data/）
const { CATALOG, collect } = require('../lib/sources');

const only = process.argv.slice(2);
const ALL = Object.keys(CATALOG).filter((id) => !CATALOG[id].disabled && (!only.length || only.includes(id)));
const config = { topics: [{ id: 'all', name: '全部', sources: ALL, enabled: true }], customFeeds: [] };

(async () => {
  const t0 = Date.now();
  const { items, health } = await collect(config);
  const secs = ((Date.now() - t0) / 1000).toFixed(1);

  console.log(`\n== health (${health.length} sources, ${secs}s) ==`);
  for (const h of health.sort((a, b) => Number(a.ok) - Number(b.ok))) {
    console.log(`${h.ok ? 'OK  ' : 'FAIL'} ${String(h.id).padEnd(11)} ${String(h.ms).padStart(6)}ms count=${String(h.count).padStart(3)}  ${h.error || ''}`);
  }

  console.log(`\n== items=${items.length} ==`);
  const bySrc = new Map();
  for (const it of items) bySrc.set(it.sourceId, (bySrc.get(it.sourceId) || 0) + 1);
  console.log([...bySrc].map(([k, v]) => `${k}:${v}`).join('  '));

  const now = Date.now();
  const future = items.filter((it) => it.ts > now + 60_000);
  console.log(`\nfuture-dated items: ${future.length}`);
  for (const it of future.slice(0, 5)) console.log('  !', it.sourceId, new Date(it.ts).toISOString(), it.title.slice(0, 40));

  for (const id of ['ysu', 'buaa', 'lit', 'arxivPiano', 'kr36flash', 'cyzone', 'ifanr', 'chsiKydt', 'chsiFstj', 'chsiZcdh']) {
    const rows = items.filter((it) => it.sourceId === id);
    console.log(`\n-- ${id} (${rows.length}) --`);
    for (const it of rows.slice(0, 4)) {
      console.log('  ', new Date(it.ts).toISOString().slice(0, 16), '|', it.title.slice(0, 46), '|', (it.summary || '').slice(0, 30));
    }
  }
})();
