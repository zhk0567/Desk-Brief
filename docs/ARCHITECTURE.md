# 架构与契约 · Desk Brief

> 面向接手修改的开发者 / AI。**改代码前先读 [AGENTS.md](../AGENTS.md)**，那里是硬规则清单；本页是「为什么这样设计」以及「各类东西放在哪、怎么扩展」。

---

## 1. 进程与分层

```
┌─────────────── Electron 主进程 (main.js) ───────────────┐
│ 抓取调度（refreshAll / primeQuotes / 翻译 / 天气）        │
│ 窗口与桌面层级（lib/desktop.js，koffi 调 user32）         │
│ 托盘 / 全局快捷键 / 单实例 / 开机自启                     │
│ 缓存与配置（lib/store.js，原子写 tmp → rename）           │
│ IPC handlers（23 个 brief:*）                             │
└───────────────┬─────────────────────────────────────────┘
                │ webContents.send('brief:update' | 'brief:status' | …)
┌───────────────▼──── preload.js（contextBridge） ─────────┐
│ window.brief = { init, refresh, saveConfig, nextDaily, … }│
│ 只有 IPC 白名单，渲染层拿不到 Node / fs / require          │
└───────────────┬─────────────────────────────────────────┘
                │
┌───────────────▼──── renderer（无框架 SPA）───────────────┐
│ index.html  静态骨架（顶栏 / 实时流 / 右栏 / 抽屉 / 弹层） │
│ app.js      state + 渲染函数 + 交互（约 4000 行，单文件）  │
│ styles.css  设计令牌 + 组件样式 + 浅色覆盖                │
└──────────────────────────────────────────────────────────┘
```

为什么不用框架：面板是长驻的、元素数量有限（DOM 上限 ~56 条），无框架可以做到零构建、首屏极快、样式完全可控；代价是渲染函数要自己维护，所以本文档把「DOM 契约」写清楚。

---

## 2. 目录与职责

```
F:\commercial\News
├─ main.js                 主进程：窗口、抓取、IPC、托盘、快捷键
├─ preload.js              contextBridge 白名单
├─ lib/
│  ├─ sources.js           外部数据源（48 个 CATALOG 条目 + 行情 + 文案）
│  ├─ store.js             config / cache 读写 + 默认配置 + 合并
│  ├─ desktop.js           Win32：pushToBottom / desktopActive
│  ├─ discoverSources.js   按关注点名自动找源（主题包 / 豆瓣 / Ollama）
│  ├─ launcher.js          桌面快捷方式 / 开机自启（Startup .lnk）
│  └─ translate.js         英→中翻译（Ollama 优先 → 在线兜底 → 缓存）
├─ renderer/
│  ├─ index.html           骨架与固定 id
│  ├─ app.js               渲染与交互
│  └─ styles.css           设计令牌与样式
├─ assets/                 图标与预览图（icon.png / icon.ico / tray.png / preview-*.webp）
├─ data/
│  ├─ config.json          用户配置（见 §5）
│  └─ cache.json           上一轮抓取结果（见 §6）
├─ tools/
│  ├─ make_icons.py        生成 png/ico/托盘图标
│  ├─ make_launcher.py     生成 VBS + 快捷方式
│  ├─ test-sources.js      命令行跑一次 collect()，打印 health
│  ├─ test-quotes.js       命令行跑一次行情抓取
│  ├─ discover-topic.js    命令行跑「按名称找源」（写入 config 并试抓）
│  └─ shot.js              CDP 验收截图 + 结构断言（输出 ./shots）
├─ 启动桌面简报.vbs        无控制台启动（清 ELECTRON_RUN_AS_NODE）
├─ AGENTS.md               AI 修改守则（先读）
├─ DESIGN.md               视觉与版式决策
└─ README.md               使用说明
```

---

## 3. 启动时序

```
app.whenReady()
 ├─ store.ensureFiles()             # 首次运行写默认 config
 ├─ createWindow()                  # 1124×743 透明窗、skipTaskbar、ready-to-show → showInactive
 ├─ applyLayer(config.layer)        # desktop: showInactive + pushToBottom + 1.2s 轮询 + Win+D 自愈
 ├─ refreshAll({reason:'startup'})  # 并发抓 RSS / 行情 / 日 K
 └─ primeQuotes()                   # 之后每 quoteSeconds 推行情补丁
renderer: brief:init
 ├─ 主进程返回 { config, catalog, quotesMeta, payload, weather, meta }
 └─ 渲染层 applyPayload → renderAll
```

`brief:init` 的特殊处理：如果 `lastPayload` 不是完整快照（例如刚推过行情补丁），主进程会用 `store.getCache()` 重建一份并标 `cached: true`，避免渲染层 reload 后出现 0 条。

---

## 4. 数据源与抓取

### 4.1 CATALOG（`lib/sources.js`）

48 个条目，`{ name, kind, url, accent, note }`，`kind` 决定解析分支：

| kind | 抓取函数 | 说明 |
| --- | --- | --- |
| `rss` | `fetchFeed()` | rss-parser，15s 超时；`encoding:'gbk'` 时先解码再 `parseString` |
| `shtech` | `fetchShtech()` | 高校官网固定栏目列表页（`li.news` 结构） |
| `campus` | `fetchCampus()` | 高校官网列表页，`<li>` 切块 + 三种日期正则兜底 |
| `arxiv` | `fetchArxiv()` | arXiv Atom API |
| `chsi` | `fetchChsi()` | 招考类栏目页 |

`collect(config, {since})` 的职责：
1. 按所有 `topics[].sources` 去重（同一源只抓一次）；
2. `runLimited(..., 6)` 限流并发；
3. 每个源独立 try/catch，失败进 `health[{id, name, ok, ms, count, error}]`；
4. 输出 `{ items, health }`，条目字段见 §7.1。

### 4.2 行情

- `fetchQuotes(keys)`：一次请求 `hq.sinajs.cn`，GBK 解码，按 `inferQuoteLayout()` 分 `hf` / `nf` 两套字段解析；输出 `{ key, name, unit, decimals, last, prevClose, open, high, low, time, date, change, changePct }`。
- `fetchGoldSeries(key)`：日 K（新浪 GlobalFutures / InnerFutures），30 条。
- `fetchIntradaySeries(key)`：当日分时（约 1 分钟粒度），用于「当日」档。
- **量级校验**：`seriesMatchesQuote(series, quote)` 用中位数比值判断是否同一量级，防止「沪金 771 元/克 + 纽约金 3.6k 美元/盎司」混画。

### 4.3 每日文案

`fetchDailyQuote()` → hitokoto `c=j`（网易云热评），10–34 字，过滤日文假名 / 纯英文；返回 `{ text, credit, at, date }`。`main.js` 的 `ensureDaily()` 当天只取一次并落缓存，`brief:daily-next` 强制换一句（最多 4 次、尽量不与上一句相同）。

---

## 5. 配置（`data/config.json`）

`lib/store.js` 的 `DEFAULT_CONFIG` 是唯一权威默认值；`deepMerge` 只补缺失字段，不覆盖用户已有值。

```jsonc
{
  "version": 2,
  "topics": [{ "id": "gold", "name": "金价", "accent": "#e0b25f", "sources": ["jin10"], "enabled": true }],
  "customFeeds": [{ "id": "custom-xxx", "name": "示例作者", "url": "…", "accent": "#8fd0c0" }],
  "quotes": ["nf_AU0", "hf_GC", "hf_XAU", "gds_AUTD", "hf_SI", "gds_AGTD", "gb_nvda", "gb_aapl", "gb_tsla", "sh000300", "hf_BTC"],
  "customQuotes": [{ "key": "gb_amzn", "name": "亚马逊", "unit": "USD", "decimals": 2 }],
  "primaryQuote": "nf_AU0",           // 金价卡主品种（决定大数字与折线）
  "moverPctThreshold": 3,             // 异动胶囊阈值
  "theme": "dark",                    // dark | light（写回后渲染层切换 body[data-theme]）
  "refreshMinutes": 5,
  "quoteSeconds": 60,
  "layer": "desktop",                 // desktop | bottom | float
  "opacity": 1,
  "window": { "x": null, "y": null, "width": 1124, "height": 743 },
  "openAtLogin": false,
  "autoTranslate": true,
  "showOriginal": false,
  "weatherCity": "北京", "weatherProvince": "北京",
  "weatherLat": 34.62, "weatherLon": 112.45,
  "weatherMinutes": 30,
  "qweatherKey": ""
}
```

规则：
- **关注点 id 一经存在不要改名**（已读状态、缓存 topics 都按 id 关联）；改名只改 `name`。
- `topics[].sources` 里的 key 必须存在于 `CATALOG` 或 `customFeeds`。
- 主题、层级、自选行情都从这里读写；不要另建状态文件。

---

## 6. 缓存（`data/cache.json`）

```jsonc
{
  "items": [ /* 最多 600 条，结构见 §7.1 */ ],
  "quotes": [ /* 最近一次行情快照 */ ],
  "series": [ { "date": "2026-11-26", "close": 771.2, "high": …, "low": … } ],
  "seriesAt": 1795660000000,
  "seriesSymbol": "AU0",
  "seriesKey": "nf_AU0",
  "daily": { "text": "…", "credit": "…", "at": 1795662263562, "date": "2026-11-26" },
  "health": [ { "id": "qbitai", "name": "量子位", "ok": true, "ms": 120, "count": 10 } ],
  "savedAt": 1795662300000
}
```

- 写入是原子的（`write tmp → rename`）。
- **`saveCache()` 是白名单**：新增顶层字段（如 `daily`）必须在这里登记，否则会被静默丢弃。
- `items` 上限 600：再大只是主进程与渲染层各存一份长字符串，收益低。

---

## 7. 数据契约

### 7.1 条目（item）

```ts
{
  id: string;          // makeId(url,title) 的 djb2 base36；已读状态与去重都用它
  title: string;       // 已做实体解码
  url: string;
  summary: string;     // 最多 150 字，按中文标点截断
  ts: number;          // 毫秒时间戳；无发布时间则为 0
  dateless?: boolean;  // true 表示源不提供时间
  sourceId: string;    // CATALOG key 或 custom feed id
  sourceName: string;  // 展示名（可能形如「豆瓣读书 · 示例作者」）
  accent: string;      // 来源色，用于左侧色条 / 圆点
  topics: string[];    // assignTopics() 依据当前 config 计算
  isNew: boolean;      // 见 §7.2
  translation?: { title?, summary? }; // 自动翻译结果
}
```

### 7.2 新旧判定

- `firstRun`（cache 无 `savedAt`）：`ts >= now - 45min` 即视为新。
- 之后：`!prevIds.has(id)` 才算新。
- `dateless` / `ts === 0`：永远 `false`。

### 7.3 状态推送（`brief:status`）

```ts
{ refreshing: boolean, ms?: number, ok?: number, total?: number,
  error?: string|null, translating?: boolean, translateDone?: number, reason?: string }
```

---

## 8. IPC 契约

命名统一 `brief:<动作>`，共 22 个，全部 `ipcMain.handle` + `ipcRenderer.invoke`。

| channel | 入参 | 返回 | 用途 |
| --- | --- | --- | --- |
| `brief:init` | – | `{config, catalog, quotesMeta, payload, weather, meta}` | 首屏数据 |
| `brief:refresh` | – | payload | 手动刷新 |
| `brief:save-config` | patch | config | 局部更新配置（深合并） |
| `brief:daily-next` | – | daily | 换一句文案 |
| `brief:gold-series` | key, days | `{series, symbol, key}` | 切换周期 |
| `brief:gold-intraday` | key | `{series, key, at}` | 当日分时 |
| `brief:set-layer` | layer | layer | 桌面/置底/置顶 |
| `brief:save-window` / `brief:preset-size` / `brief:reset-position` | bounds / w,h | – | 窗口几何 |
| `brief:hide` / `brief:quit` / `brief:open` / `brief:open-data` | – / url | – | 系统动作 |
| `brief:desktop-shortcut` | – | `{ok, path}` | 生成桌面快捷方式 |
| `brief:discover-sources` | topicName | `{sourceIds, customFeeds, mode, probed, reason, …}` | 按名称检索数据源并写回配置 |
| `brief:weather*` | – / query / city | weather | 天气 |
| `brief:drag-start/move/end` | x,y | – | 桌面层拖动（无边框窗口不能用 `-webkit-app-region`） |

推送：`brief:update`（`kind: full|quotes|series|daily|quotesMeta|weather`）、`brief:status`、`brief:command`、`brief:layer`。

---

## 9. 渲染层结构

### 9.1 状态（`renderer/app.js` 顶部 `const state = {}`）

```
config, catalog, quotesMeta
payload { items, quotes, series, health, updatedAt, offline, daily }
filter ('all' | topicId)      read (Set, localStorage)
embedded, layer, demo, meta, refreshing, discovering
settingsOpen, quotesOpen, theme, lastGold
gold { rangeDays, scrubIndex, scrubbing, noChart, intraday, intradayKey, intradayAt }
weather…
```

### 9.2 渲染函数

`renderAll()` = `renderTopics → renderStream → renderGold → renderDensePanels → renderDailyLine → renderHealth → renderStatus → renderWeather`。
局部更新：`renderMoverCaps`、`renderQuoteModal`、`renderHotList`、`renderHealthMini`、`renderDrawer`、`renderWeatherSuggest`。

原则：**单一数据源 + 幂等重绘**。改动后要么重绘整块，要么只改指定 DOM，不要交叉写同一节点。

### 9.3 DOM 契约（改 HTML 前必须同步 JS）

| id / 选择器 | 用途 |
| --- | --- |
| `.topic-tab` / `.topics` | 顶栏关注点，计数来自 `itemsOf(id).length` |
| `#stream`、`.day-group`、`.item`、`.item-title`、`.item-summary`、`.meta-time` | 实时流与分组 |
| `#goldCard`、`#spark`、`#sparkTip`、`#sparkLow/High`、`#sparkRange`、`#goldPrice`、`#goldDelta`、`#goldUnit`、`#goldName`、`#goldStats`、`#moverCaps`、`#miniQuotes`、`#goldMore`、`#goldExpand` | 自选行情卡（顺序不能乱，见 DESIGN §5） |
| `#dailyLine`、`#dailyLineText`、`#dailyLineCredit`、`#dailyRefresh` | 今日文案 |
| `#drawer`、`#drawerBody`、`#scrim` | 设置抽屉（事件用属性挂载，每次重写 innerHTML） |
| `#quoteModal`、`#quoteModalTbody` | 全屏行情表 |
| `#status*`、`#toast` | 底栏与提示 |

### 9.4 样式体系

- 令牌在 `:root`：`--ink / --ink-soft / --dim / --faint / --ghost`、`--gold / --gold-soft`、`--up / --down`、`--hairline / --card`、`--radius*`、`--serif / --sans / --mono`、`--ease*`。
- 浅色主题一律用 `body[data-theme="light"]` 覆盖，不改组件选择器优先级。
- 禁止 `text-shadow`；禁止写死纯黑/纯白文字色。
- 金价卡版式约束：`.gold-card > *` 默认 `flex: 0 0 auto`，只有 `#miniQuotes` 是 `flex: 1 1 0`；`#spark` 的 id 规则同时控制画布高度，改高度两边一起改。

---

## 10. 桌面层级（`lib/desktop.js`）

- `pushToBottom(win)`：`SetWindowPos(hwnd, Progman, 0,0,0,0, SWP_NOSIZE|SWP_NOMOVE|SWP_NOACTIVATE)` —— 插到 Progman 的子窗口链首位，即**桌面之上、普通窗口之下**。
- `desktopActive()`：`GetForegroundWindow()` → `GetAncestor(GA_ROOT)` → 类名 ∈ {Progman, WorkerW, SHELLDLL_DefView}。
- `main.js`：关掉 `CalculateNativeWinOcclusion` 与 `disable-backgrounding-occluded-windows`；每 1.2s 轮询：桌面变前台 → `hide()` → 380ms → `showInactive()` + 重新压底（Win+D 自愈）。
- 保留但不再使用的 `embed()/detach()/moveTo()`：历史方案，若重新启用请先读 DESIGN §3 的失败记录。

---

## 11. 扩展指南

### 加一个 RSS / 校园源
1. `lib/sources.js` 的 `CATALOG` 加条目；
2. 单测：`node -e "require('./lib/sources').collect({topics:[{sources:['xxx']}]}).then(r=>console.log(r.health, r.items.length))"`；
3. 在 `DEFAULT_CONFIG.topics[].sources` 或用户配置里引用；
4. 若源无 `pubDate`，确认条目是 `ts:0 + dateless:true`（不要兜底成现在）。

### 加一个行情品种
1. 若是新浪已有代码（`hf_*`/`nf_*`/`gb_*`/`sh*`），直接加进 `config.quotes`；
2. 新布局需要扩展 `inferQuoteLayout()` 与 `QUOTE_META`（`decimals`、`unit`、`chart`）；
3. 需要日 K 的，确认 `resolveQuoteChart(key)` 能返回新浪 chart symbol。

### 加一张卡片 / 一块 UI
1. `index.html` 加骨架与稳定 id；
2. `app.js` 加 `renderXxx()` 并挂到 `renderAll()`；
3. `styles.css` 用现成令牌；
4. 若占右栏高度，注意：右栏是 `flex` 列，`#goldCard` 是 `flex: 1 1 0` 的弹性块——加固定高度卡片时确认 743 高度下不挤压金价卡到半行。

### 加 IPC
`main.js` handler → `preload.js` 暴露 → `renderer` 调用；三处命名必须一致，且 `preload` 里不要暴露任意 channel。

---

## 12. 调试手册

| 场景 | 做法 |
| --- | --- |
| 抓取结果不对 | `node -e` 直接调 `collect()` / `fetchQuotes()`，看 `health` 与字段 |
| 界面空白 / 0 条 | 看 `brief:init` 返回的 `payload.items.length`；再看 `state.payload.items` |
| 悬浮气泡、图表错位 | CDP `page.evaluate` 取 `getBoundingClientRect()`，别靠肉眼 |
| 桌面层不显示 | 读 `data/layer.log`（`trace()` 写入）与 `desktopActive()` 返回值 |
| 主题错乱 | `document.body.dataset.theme` 与 `config.json.theme` 是否一致 |
| 缓存不生效 | 检查 `saveCache()` 白名单与 `slimItems()` |
| 性能 | DOM 上限 56 条、`:has()` 少用、动画只动 `transform/opacity` |

---

## 13. 已知取舍

- 贴桌面层会盖住面板区域内的桌面图标（左半屏留给图标即可）。
- 游戏独占全屏时面板不可见，这是系统行为。
- 混合 DPI 多屏下位置按 DIP 计算，极端情况需要「回到右上角」。
- 未打包成 exe；分发即 `npm install && npm start`。
- 翻译依赖网络与外部接口，失败时保留原文（不阻塞刷新）。
