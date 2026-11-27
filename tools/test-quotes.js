const {
  fetchQuotes,
  fetchGoldSeries,
  PRIMARY_GOLD_KEY,
  QUOTE_META,
  resolveQuoteMeta,
  sanitizeCustomQuote,
} = require('../lib/sources');

async function main() {
  const list = [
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
  ];
  const custom = [sanitizeCustomQuote({ key: 'gb_msft', name: '微软' })].filter(Boolean);
  const q = await fetchQuotes([...list, 'gb_msft'], { customQuotes: custom });
  for (const x of q) {
    console.log(
      `${String(x.key).padEnd(10)} ${String(x.name).padEnd(8)} ${String(x.last).padStart(10)} ${String(
        x.changePct?.toFixed?.(2) ?? x.changePct
      ).padStart(7)}% unit=${x.unit} open=${x.open} high=${x.high} low=${x.low}`
    );
  }
  console.log('count', q.length, 'primary', PRIMARY_GOLD_KEY);
  if (q.length < 10) throw new Error(`行情条数不足: ${q.length}`);

  const nvda = q.find((x) => x.key === 'gb_nvda');
  if (!nvda || !(nvda.last > 1)) throw new Error('英伟达行情异常');
  const hs = q.find((x) => x.key === 'sh000300');
  if (!hs || !(hs.last > 1000)) throw new Error('沪深300行情异常');
  const btc = q.find((x) => x.key === 'hf_BTC');
  if (!btc || !(btc.last > 1000)) throw new Error('比特币行情异常');

  const meta = QUOTE_META[PRIMARY_GOLD_KEY];
  const s = await fetchGoldSeries(meta.chart, meta.chartMarket, 90);
  console.log(
    'series',
    meta.chart,
    meta.chartMarket,
    s.length,
    s.length ? `${s[0].date} -> ${s[s.length - 1].date} close=${s[s.length - 1].close}` : ''
  );
  if (s.length < 2) throw new Error('沪金日 K 条数不足');
  if (s.length < 60) throw new Error(`沪金日 K 不足 90 日窗口（得 ${s.length}）`);
  const lastClose = s[s.length - 1].close;
  if (!(lastClose > 100 && lastClose < 2000)) {
    throw new Error(`沪金收盘价量级异常: ${lastClose}（期望约几百元/克）`);
  }

  const cn = await fetchGoldSeries('sh000300', 'cn', 30);
  console.log('cn series', cn.length, cn[cn.length - 1]?.close);
  if (cn.length < 10) throw new Error('沪深300 日 K 不足');

  const resolved = resolveQuoteMeta('gb_msft', custom);
  if (!resolved || resolved.name !== '微软') throw new Error('自定义 meta 解析失败');

  console.log('OK');
}

main().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
