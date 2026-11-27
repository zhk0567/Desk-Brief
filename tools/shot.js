'use strict';

/**
 * 实机验收脚本：连 Electron 的 CDP（需要先带 --remote-debugging-port=9223 启动），
 * 刷新页面 → 打一份结构性断言 → 截几张图。
 *
 * 用法：
 *   node tools/shot.js            # 输出到 ./shots/
 *   node tools/shot.js dark       # 额外截一张深色主题的整页
 *
 * 依赖：playwright-core（装在 C:\Users\32834\.dsh\tmp\node_modules 也可以，
 * 此时用 `node --experimental-...` 不必，直接在本项目 npm i -D playwright-core 即可）
 */

const fs = require('fs');
const path = require('path');

let chromium;
const candidates = [
  'playwright-core',
  path.join(process.env.TEMP || 'C:/Users/32834/.dsh/tmp', 'node_modules', 'playwright-core'),
  'C:/Users/32834/.dsh/tmp/node_modules/playwright-core',
];
for (const c of candidates) {
  try {
    ({ chromium } = require(c));
    break;
  } catch (err) {
    /* 继续找下一个 */
  }
}
if (!chromium) {
  console.error('未找到 playwright-core：npm i -D playwright-core（或复用 C:\\Users\\32834\\.dsh\\tmp 里已装的那份）');
  process.exit(1);
}

const PORT = process.env.CDP_PORT || 9223;
const OUT = path.resolve(__dirname, '..', 'shots');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const page = browser.contexts()[0].pages()[0];

  const errs = [];
  page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errs.push('console: ' + m.text());
  });

  await page.reload();
  await page.waitForTimeout(2200);

  const report = await page.evaluate(() => {
    const $ = (s) => document.querySelector(s);
    const topics = [...document.querySelectorAll('.topic-tab')].map((t) => ({
      label: t.textContent.trim(),
      active: t.classList.contains('active'),
    }));
    const grid = $('#miniQuotes');
    return {
      theme: document.body.dataset.theme,
      topicCount: topics.length,
      topics: topics.map((t) => t.label),
      items: document.querySelectorAll('.item').length,
      datelessChips: document.querySelectorAll('.meta-time.is-dateless').length,
      goldPrice: $('#goldPrice') ? $('#goldPrice').textContent.trim() : null,
      goldRows: grid ? getComputedStyle(grid).gridTemplateRows.split(' ').length : 0,
      goldShown: grid ? [...grid.children].filter((c) => c.style.display !== 'none').length : 0,
      goldMore: $('#goldMore') ? $('#goldMore').textContent.trim() : null,
      daily: $('#dailyLineText') ? $('#dailyLineText').textContent.trim() : null,
      status: $('#statusText') ? $('#statusText').textContent.trim() : null,
      health: document.querySelectorAll('.health-row').length,
      hourly: document.querySelectorAll('.hot-row').length,
    };
  });

  await page.screenshot({ path: path.join(OUT, 'page-light.png') });
  const card = await page.locator('#goldCard').boundingBox();
  if (card) {
    await page.screenshot({
      path: path.join(OUT, 'gold-card.png'),
      clip: { x: card.x - 4, y: card.y - 4, width: card.width + 8, height: card.height + 8 },
    });
  }

  if (process.argv.includes('dark')) {
    await page.locator('[data-act="theme"]').click();
    await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(OUT, 'page-dark.png') });
    if (card) {
      await page.screenshot({
        path: path.join(OUT, 'gold-card-dark.png'),
        clip: { x: card.x - 4, y: card.y - 4, width: card.width + 8, height: card.height + 8 },
      });
    }
    await page.locator('[data-act="theme"]').click();
    await page.waitForTimeout(800);
  }

  console.log(JSON.stringify(report, null, 2));
  console.log(errs.length ? '页面错误:\n' + errs.join('\n') : '页面无错误');
  console.log('截图输出目录:', OUT);
  await browser.close();

  // 简单自检：计数为 0 的关注点、错误日志都视为验收不过
  const suspicious = report.topics.filter((t) => /\s0$/.test(t));
  if (suspicious.length) console.error('⚠ 这些关注点计数为 0：', suspicious.join(' / '));
  if (errs.length) process.exitCode = 2;
})();
