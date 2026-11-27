# AGENTS.md · 给接手修改的 AI / 人的硬规则

> 这个项目是「桌面简报」：Electron 主进程抓 RSS / 行情 → preload 桥 → 无框架渲染层画面板 → 贴到桌面壁纸上。
> **改代码前先读这一页**，能避开 90% 的返工。结构细节见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，视觉规则见 [DESIGN.md](DESIGN.md)，用法见 [README.md](README.md)。

---

## 0. 三条铁律

1. **不要用 PowerShell 写源码**。`Set-Content -Encoding utf8` 会把无 BOM 的 UTF-8 当 ANSI 读，整份文件变 mojibake（本项目已因此损坏过 `main.js`、`lib/store.js` 两次）。改文件只用 `write` / `edit` 工具，或「写一个 Node 脚本再 `node script.js` 执行」。
2. **不要用 `Date.now()` 冒充发布时间**。没有日期就用 `ts: 0` + `dateless: true`（详见 §4.3）。唯一例外：微博热搜这种「此刻的榜单」。
3. **改完必须 `node --check` 五个 JS 文件 + 实机截图**（§5）。只看代码不截图，这个项目一定会出布局事故。

---

## 1. 运行 / 调试环境

```powershell
# 环境变量坑：本机若继承 ELECTRON_RUN_AS_NODE=1，electron.exe 会当纯 Node 跑，app 为 undefined
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

# 启动（带调试端口，供截图脚本连）
Start-Process -FilePath 'F:\commercial\News\node_modules\electron\dist\electron.exe' `
  -ArgumentList '.','--remote-debugging-port=9223' -WorkingDirectory 'F:\commercial\News'

# 纯演示数据（不改真实缓存）
npm run demo
```

- 桌面层面板会把普通窗口压在桌面之上、但又压在图标之下；**用户开着全屏程序时截图拍不到面板**，这时用 CDP 的 `page.screenshot()`（截的是窗口内容，不受遮挡影响）。
- 桌面实拍必须 Python DPI-aware：`ctypes.windll.shcore.SetProcessDpiAwareness(2)` + `PIL.ImageGrab.grab(all_screens=True)`；PowerShell / 未声明 DPI 只能截到左上角 1707×1067 的假图。
- 验收截图脚本：`node tools/shot.js`（连 CDP 9223，打印顶栏计数 / 金价 / 文案 / 错误日志，并把整页与金价卡截图写到 `shots/`；加 `dark` 参数多截一张深色）。脚本会自动找 `C:\Users\32834\.dsh\tmp\node_modules\playwright-core`，也可 `npm i -D playwright-core`。
- 单实例锁：重复启动会把已开窗口叫到前台，不会开第二个；调试时先 `Get-Process electron | Stop-Process -Force`。

---

## 2. 文件地图（只改该改的）

| 路径 | 职责 | 改动频率 |
| --- | --- | --- |
| `main.js` | 窗口/托盘/快捷键/桌面层级、抓取调度、翻译、天气、缓存读写、全部 IPC | 高 |
| `preload.js` | `contextBridge` 暴露的 `window.brief` API（**渲染层唯一入口**） | 低，加 API 才动 |
| `lib/sources.js` | 所有外部数据源：RSS 目录、校园官网解析、行情、日 K、分时、每日文案 | 高 |
| `lib/store.js` | `data/config.json` / `data/cache.json` 的读写；两个白名单 | 中 |
| `lib/discoverSources.js` | 按关注点名自动找源（主题包 + 豆瓣检索 + 可选 Ollama） | 低 |
| `lib/desktop.js` | Win32：把窗口插到桌面之上、判断前台是不是桌面 | 低，别乱动 |
| `renderer/index.html` | 静态骨架（含 `#goldCard`、`#dailyLine`、抽屉、弹层） | 中 |
| `renderer/app.js` | 全部渲染与交互（单文件 ~4000 行，按 `renderXxx()` 分块） | 高 |
| `renderer/styles.css` | 设计令牌 + 所有样式（含 `body[data-theme="light"]` 覆盖） | 高 |
| `data/config.json` | 用户配置（关注点、自选行情、主题、层级…）**不要手写脚本乱改** | 只读参考 |
| `data/cache.json` | 上次抓取结果（items/quotes/series/daily/health） | 只读参考 |

`assets/` 是图标与预览图；`tools/` 目前是 `make_icons.py`（图标）、`make_launcher.py`（VBS/快捷方式）、`test-sources.js` / `test-quotes.js`（命令行抓取自测）、`discover-topic.js`（命令行跑「按名称找源」）、`shot.js`（CDP 验收截图，输出 `shots/`）。临时探针脚本用完请删除。

---

## 3. 数据流（改字段前必看）

```
lib/sources.js  collect()/fetchQuotes()/fetchGoldSeries()/fetchIntradaySeries()/fetchDailyQuote()
        │
        ▼
main.js  refreshAll()  → 每源保留 24 条 → 按时间排序取 600 → slimItems() → store.saveCache() → sendUpdate({kind:'full'})
        │                                   ↘ ensureDaily() 当天只取一次文案
        ▼
preload.js  ipcRenderer.on('brief:update') → window.brief.onUpdate(cb)
        │
        ▼
renderer/app.js  applyPayload() → renderAll() → renderTopics/Stream/Gold/DailyLine/Health/Status…
```

- **IPC 清单**（全部 `ipcMain.handle`，名字不可随意改，preload 一一对应）：
  `brief:init`、`brief:weather`、`brief:weather-search`、`brief:weather-set-city`、`brief:refresh`、`brief:daily-next`、`brief:save-config`、`brief:gold-series`、`brief:gold-intraday`、`brief:set-layer`、`brief:save-window`、`brief:preset-size`、`brief:reset-position`、`brief:hide`、`brief:quit`、`brief:open`、`brief:open-data`、`brief:desktop-shortcut`、`brief:discover-sources`、`brief:drag-start/move/end`。
- 主进程 → 渲染层的推送有四种：`brief:update`（`kind: full | quotes | series | daily | quotesMeta | weather`）、`brief:status`、`brief:command`、`brief:layer`。
- **新增任何会进入缓存或 payload 的字段，必须同时改三处白名单**，否则字段会「看起来写了但读不到」：
  1. `main.js` 的 `slimItems()`（条目字段）
  2. `lib/store.js` 的 `saveCache()`（缓存顶层字段，如 `daily`）
  3. `lib/sources.js` 的 `collect()`（所有抓取结果都会在这里归一：`ts` 无效一律降级成 `ts: 0 + dateless: true`）
  踩过的坑：`dateless` 因为漏在第 1 处（`slimItems`），导致抓取端已经改对了、缓存里却仍是「刚刚」——同一个问题复发过两次。

---

## 4. 关键不变量（违反就会出 bug）

### 4.1 条目字段
`{ id, title, url, summary, ts, sourceId, sourceName, accent, topics[], isNew, dateless? }`
- `id` 由 `makeId(url, title)` 生成，**不要用下标**：缓存合并、已读状态都靠它。
- `topics` 由 `assignTopics()` 按当前 config 重算；关注点改名/换源后要重跑，否则旧归属残留。

### 4.2 时间与「新」
- 时间统一为 **毫秒时间戳**；分组用本地自然日。
- `isNew` 只在「有真实时间 + 不在上一轮 id 集合里」时为真；首轮以 45 分钟为窗口。
- 无时间条目永远 `isNew: false`。

### 4.3 无发布时间（dateless）
- 约定：`ts: 0` + `dateless: true`。**禁止 `Date.now()` 兜底**。
- 渲染层：右侧显示「无日期」小标签；分组固定为最后一组「无发布时间」；不进入「关注流」。
- 现在属于此类的源：豆瓣书目、`decemberpei.cyou/rssbox/wechat-*.xml`（RSS 无 `pubDate`）。

### 4.4 关注流（第一个 tab）
- `itemsOf('all')` = 有时间的条目，按 `composeStream()` 生成：**时间倒序 + 每源最多 7 条**。
- 不要改成「按来源轮转」或「时间桶混排」——试过 3 种，都会让首屏时间从「5 分钟前」跳到「14 小时前」，用户明确否决。

### 4.5 行情
- 新浪接口 `https://hq.sinajs.cn/list=...`：必须带 `Referer: https://finance.sina.com.cn`，响应是 **GBK**（`new TextDecoder('gbk')`）。
- 两套字段布局：`hf_*`（外盘/伦敦金，0 现价/4 高/5 低/6 时间/7 昨收/8 今开/12 日期/13 名称）与 `nf_*`（内盘，0 名称/1 时间/2 开/3 高/4 低/8 最新/10 昨结/17 日期），由 `inferQuoteLayout()` 判定。
- 主品种记在 `config.primaryQuote`（默认 `nf_AU0` 沪金主力）；日 K 与分时**必须与主品种量级匹配**（`seriesMatchesQuote()`），不匹配就清空而不是硬画。
- 自选行情列表 `config.quotes`，自定义 `config.customQuotes`。

### 4.6 依赖 id 选择器的样式
- `#spark` 的历史规则用了 id 选择器（`height:0;min-height:22px;max-height:28px`），**类选择器优先级压不过它**，曾导致折线只有 28px 高。改图表高度要一起改 `#spark` 这条规则。
- 金价卡内所有子块默认 `flex: 0 0 auto`，只有 `#miniQuotes` 是 `flex: 1 1 0`；网格行高由 `fitMiniQuotes()` 用 `grid-auto-rows: 1fr` + 最小 36px 计算，超出的格子直接 `display:none`，**不要改回 `overflow:auto` 或固定行数**，否则会出现半行裁切。

---

## 5. 改动后的验收流程（照做）

```powershell
cd F:\commercial\News
node --check main.js
node --check preload.js
node --check lib/sources.js
node --check lib/store.js
node --check renderer/app.js
node -e "const t=require('fs').readFileSync('renderer/index.html','utf8'); console.log('html bytes', t.length)"

Get-Process electron -ErrorAction SilentlyContinue | Stop-Process -Force
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Start-Process -FilePath 'node_modules\electron\dist\electron.exe' -ArgumentList '.','--remote-debugging-port=9223' -WorkingDirectory 'F:\commercial\News'
Start-Sleep 12
```

然后（playwright-core 连 CDP）：

```js
const { chromium } = require('playwright-core');
const b = await chromium.connectOverCDP('http://127.0.0.1:9223');
const p = b.contexts()[0].pages()[0];
const errs = []; p.on('pageerror', e => errs.push(e.message));
await p.reload(); await p.waitForTimeout(2000);
// 结构性断言，例：
console.log(await p.evaluate(() => JSON.stringify({
  tabCount: document.querySelectorAll('.topic-tab').length,
  gold: document.querySelector('#goldPrice')?.textContent,
  daily: document.querySelector('#dailyLineText')?.textContent,
  datelessChips: document.querySelectorAll('.meta-time.is-dateless').length,
})));
console.log('errs', errs);
await p.screenshot({ path: 'C:/Users/32834/.dsh/tmp/brief-shots/check.png' });
await b.close();
```

必须确认：
1. `errs` 为空；
2. 控制台 `pageerror`/`console.error` 都没有；
3. `shots/` 里的截图没有重叠、半行、按钮跑出卡片；
4. 顶部每个关注点计数与点进去的条目一致（曾出现全 0，见 §6）。

---

## 6. 历史事故（别重犯）

| 症状 | 根因 | 修法 |
| --- | --- | --- |
| 整份源码中文变乱码、语法断裂 | 用 PowerShell `Set-Content -Encoding utf8` 改 UTF-8 文件 | 只用 `write`/`edit` 或 Node 脚本；已坏文件用「UTF-8→GBK 字节→UTF-8」反解 |
| 贴桌面后窗口不出现 / 被壁纸盖住 | 把窗口 SetParent 到 Progman 子窗口（DPI 崩）或压到 `HWND_BOTTOM`（被壁纸覆盖） | 顶层窗口 + `SetWindowPos(hwnd, Progman, …)` 插到桌面之上；并关闭 Chromium 遮挡检测 |
| 按 Win+D 后面板不重绘 | Chromium 停帧，`WS_VISIBLE`/cloaked/visibilityState 都不变 | 轮询 `GetForegroundWindow()` 是否桌面 → `hide()` → 380ms → `showInactive()` + 重新压底 |
| 顶栏多个关注点计数为 0 | 抓取后按时间截断 220 条，高产源占满名额；缓存也只存 220 | 每源保底 24 条 → 600 条；缓存上限 600；刷新结束补 `renderTopics()` |
| 豆瓣书目显示「刚刚」并标 NEW | 抓取时 `Date.now() - i*60s` 伪造时间 + `toTs()` 用 `Date.now()` 兜底 | `ts:0 + dateless`，见 §4.3 |
| 抓取端改对了，界面仍是「刚刚」 | `slimItems()` 白名单没带 `dateless`，写缓存时字段被吃掉 | 白名单加 `dateless: Boolean(it.dateless) || !it.ts`，并在 `collect()` 统一归一 |
| 日期分组吸顶条滚动时压住正文 | 吸顶条背景是渐隐渐变 + `z-index: 2`，条目在它之上绘制 | 背景改纯色 `var(--day-head-bg)`、`z-index: 30` |
| 金价卡图表被压成一条线 | `#spark` 的 id 规则 `max-height:28px` 压过类规则 | 改 `#spark` 本身的规则 |
| 金价卡按钮消失 / 半行裁切 | 网格固定行数 + `overflow:auto`，把底部按钮挤出 | `flex:1 1 0` + `fitMiniQuotes()` 隐藏多余格子，按钮 `flex:0 0 auto` |
| 渲染层 reload 后 0 条 | `primeQuotes()` 用 `sendUpdate()` 覆盖了 `lastPayload` | 行情补丁直接 `webContents.send`，只在 `kind==='full'` 时合并 |
| 每日一句显示新闻标题 | 旧逻辑优先取当日新闻标题 | 改用 `fetchDailyQuote()`（网易云热评）+ 文案池兜底 |
| 英文流不开翻译 / 一直英文 | Google 超时拖死；整批译完才推 UI；忙时丢任务；hash 与 slim 摘要不一致 | MyMemory 兜底 + 积压走在线并发；每 2 条渐进推送；排队；hash 用摘要前 160 字 |

---

## 7. 约定与风格

- 渲染层是**无框架**的：模板字符串 + `$('#id')`，没有 React/Vue，别引入构建步骤。
- 所有跨进程调用走 `window.brief.*`；渲染层不允许 `require`。
- 主题切换靠 `<body data-theme="dark|light">` + CSS 变量；新增颜色请先加到 `:root`，再在 `body[data-theme="light"]` 里给浅色值，不要写死 `#fff`/`#000`。
- **不要加 `text-shadow`**（用户明确说过「阴影让字更看不清」）。
- 文案语气：中文、短句、不用 emoji；日志前缀统一 `[main]` / `[renderer]`。
- 新增数据源：在 `lib/sources.js` 的 `CATALOG` 里加条目（`{name, kind, url, accent, note}`），然后跑 `node -e` 单测 `collect()`，确认 `health.ok` 与条数，再挂到 `DEFAULT_CONFIG.topics[].sources`。
- 提交前不要留下临时脚本（`tools/probe-*.js`、`tools/_*.js`、`data/probe*.json`）。

---

## 8. 当前状态（2026-11-26）

- 默认 6 个关注点（AI 前沿 / 海外科技 / 国际要闻 / 科学前沿 / 金价 / 全网热榜）+ 关注流；其余由用户自行新增，或在设置里点「按名称检索数据源」。
- 个人化数据源（高校官网、特定作者的豆瓣书目、公众号镜像等）不进仓库：写在 `data/local-sources.json`，由 `lib/sources.js` 启动时并入 `CATALOG`；`data/` 已 gitignore。
- 金价卡：图表置顶 + 四档周期（当日分时 / 7 / 30 / 90）+ 异动胶囊 + 自选网格（`fitMiniQuotes` 自动行数）+ 底部「放大全表」。分时走 `brief:gold-intraday`，勿与日 K 缓存混写。
- 今日文案：网易云热评，当天锁定，右上角 ⟳ 换一句，跨日自动换，失败退文案池；**禁止新闻标题冒充**。
- **液态玻璃**：半透 + 镜面描边 + 受控 blur（外壳 ≤16px）；令牌见 `DESIGN.md` §一 / §九；**禁止 `text-shadow`**。
- 主题：深色 / 浅色（写回 `config.theme`）；浅色为乳玻米色纸，非简单反色。
- 快捷启动：`启动桌面简报.vbs` + 桌面 / 开始菜单快捷方式（`tools/make_launcher.py` 生成）。
- 已知取舍：贴桌面层会盖住面板区域内的桌面图标；游戏独占全屏时看不到面板；未打包 exe；RSSHub 镜像偶发超时。

每次完成可见改动后：**同步更新 `DESIGN.md`（视觉/约束/变更记录）与本节**，功能说明同步 `README.md`。
