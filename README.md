# 桌面简报 · Desk Brief

贴在 Windows 桌面上的实时信息流：科技资讯、自选行情、全网热榜与任意自定义源，一眼扫完。
无边框**液态玻璃**面板（半透折射 + 镜面描边），常驻桌面最底层，不挡工作、不进 Alt+Tab、Win+D 之后会自己回来；深色/浅色两套主题可随时切换。

![界面（深色）](assets/preview-ui.webp)

![界面（浅色）](assets/preview-light.webp)

---

## 它是什么

- **一个常驻桌面的大屏简报**：1124×743 的圆角液态玻璃面板，压在桌面图标之上、普通窗口之下（材质与限制见 [DESIGN.md](DESIGN.md)）。
- **七个关注点起步**：关注流（多来源混排的精简版）、AI 前沿、海外科技、国际要闻、科学前沿、金价、全网热榜。可在设置里自由增删，或按名称自动检索可用数据源（高校官网、书评、论文、招考等都能加）。
- **右侧「今日文案」**：每天一句网易云热评，右上角 ⟳ 可换一句（当天不重复抓取，跨天自动换）。
- **右侧「自选行情」**：折线置顶（当日 / 7 / 30 / 90 四档，悬停出十字线与气泡），下面是大数字价格、今开/最高/最低、异动胶囊，再下面是自选品种网格（不够放时自动收进「放大全表 · 另 N 个」），点格子切换主品种。默认主品种是沪金主力（元/克），另有纽约金、伦敦金、黄金 T+D、纽约银、白银 T+D、英伟达、苹果、特斯拉、沪深300、比特币。
- **明暗主题**：顶栏太阳/月亮图标一键切换，设置抽屉里也能选；浅色是米色纸感而不是简单反色，价格数字换成深金渐变。
- **自动翻译**：英文条目（如 arXiv、Hacker News、The Verge）自动译成中文；少量积压时优先本机 Ollama（`qwen3:8b`），积压多时用 MyMemory 等在线并发先出译文（Google gtx 国内常不可用）；译文带「译」标记，边译边刷新，设置里可关、可附带原文。
- **数据真的在跑**：量子位、Hacker News、The Verge、TechCrunch、WIRED、BBC/路透/NYT 国际要闻、Nature 等外媒，以及 arXiv、微博热搜、金十快讯、四所高校官网、36 氪快讯、创业邦、爱范儿，加上新浪行情接口。默认 5 分钟刷新内容、60 秒刷新行情。

## 快速开始

```powershell
cd F:\commercial\News
npm install          # 首次；装 Electron 33 与两个依赖
npm start            # 正式运行（真实数据）
npm run demo         # 演示模式，用内置样例数据，不联网
```

启动后：

- 面板出现在主屏右上角，层级默认是「贴桌面」。
- 托盘里有金环图标，右键可切换层级、刷新、打开设置、退出。
- 想先看效果：`npm run demo`，界面与真机一致，只是数据是样例。

**不想每次敲命令**：双击根目录的 `启动桌面简报.vbs`，或桌面上的「桌面简报」快捷方式（设置 / 托盘里可创建）。开机自启也走同一条路径。

再次启动会先结束旧进程再打开新的，避免点了没反应。VBS 会 `Remove` 掉 `ELECTRON_RUN_AS_NODE`（不要赋空串），并用项目绝对路径拉起 Electron。

## 操作

| 操作 | 方式 |
| --- | --- |
| 显示 / 隐藏 | `Ctrl + Alt + B`，或托盘菜单 |
| 立即刷新 | `Ctrl + Alt + R`，或点顶栏刷新图标 |
| 移动面板 | 按住顶栏空白处拖动（托盘 → 位置 → 回到右上角可复位） |
| 切换关注点 | 点顶栏标签（第二行那一排） |
| 切换明暗 | 点顶栏太阳/月亮图标，或设置 → 窗口 → 明暗主题 |
| 打开条目 | 点标题，用系统浏览器打开原文 |
| 换一句文案 | 右栏「今日文案」右上角 ⟳ |
| 看全部行情 / 切换主品种 | 点「放大全表」，或在网格里点任意品种 |
| 设置 | 顶栏滑杆图标，右侧抽屉即时保存 |
| 退出 | 托盘菜单「退出」 |

## 贴在桌面的三种层级

顶栏的层叠图标或设置里的「层级」可切换：

1. **贴桌面（默认）**：窗户压到 Progman 之下、壁纸之上。桌面图标显示在它左边，工作窗口会盖住它；按 **Win+D 显示桌面**时它会自己重新绘制回来（约 1 秒，通过前台窗口监听 + 重绘实现）。
2. **置底**：普通窗口，始终压在其他窗口下面，不进 Alt+Tab。
3. **置顶**：浮在所有窗口之上，适合当仪表盘用。

> 嵌进壁纸层（SetParent 到 WorkerW/Progman）的方案试过并放弃了：本机 Progman 只用来承载 `SHELLDLL_DefView`，子窗口会被 DPI 缩放搞乱，透明窗口更是完全不绘制。现在这套「顶层置底 + Win+D 自愈」在观感和稳定性上更靠谱。

## 关注点与数据源

设置抽屉里可以：

- 给每个关注点勾选数据源（一个源可以同时属于多个关注点）。
- 新增关注点、删除关注点（至少保留一个）。
- 填名称 + RSS 地址新增自定义源，加完就能在关注点里勾选。

内置数据源：

| 源 | 内容 | 地址 |
| --- | --- | --- |
| 量子位 | 中文 AI 资讯 | `https://www.qbitai.com/feed` |
| Hacker News | 80 分以上首页贴 | `https://hnrss.org/frontpage?points=80` |
| HN · AI | Hacker News AI / LLM 相关 | `https://hnrss.org/newest?q=AI+OR+LLM` |
| The Verge / TechCrunch / WIRED / Ars Technica / MIT TR | 海外科技媒体 | 各站官方 RSS |
| CNET / Slashdot / Smashing / InfoQ / IEEE Spectrum | 消费科技、极客、工程 | 各站官方 RSS |
| Product Hunt / Lobsters / DEV | 产品与开发者社区 | 各站官方 RSS |
| Nature / ScienceDaily / Phys.org | 科学前沿 | 各站官方 RSS |
| BBC · World / Reuters · World / NYT · World | 国际要闻（RSSHub） | `https://hub.slarker.me/bbc/world` 等 |
| NPR / WSJ · World / Politico / The Hill | 欧美时政与国际 | 各站官方 RSS |
| arXiv · 钢琴转谱 | 钢琴/音频转谱方向最新论文 | `http://export.arxiv.org/api/query?search_query=all:"piano transcription"…` |
| 微博热搜 | 实时热榜（独立成「全网热榜」标签，不混进关注流） | 官方接口 `https://weibo.com/ajax/side/hotSearch` |
| 金十快讯 | 财经快讯（官方接口优先，RSSHub 兜底） | 官方 `https://flash-api.jin10.com/get_flash_list`；兜底 `https://hub.slarker.me/jin10` |
| 高校官网 | 学校新闻/要闻列表（在设置里按名称检索自动挂接） | 各校官网列表页 |
| 36 氪快讯 | 商业与融资快讯（RSSHub） | `https://hub.slarker.me/36kr/newsflashes` |
| 创业邦 | 创业投资媒体（UTF-8 RSS，30 条） | `https://www.cyzone.cn/rss/` |
| 爱范儿 | 科技产品与创业 | `https://www.ifanr.com/feed` |
| 少数派 | 数字生活，可选、默认未勾选 | `https://sspai.com/feed` |
| 36 氪主站 RSS | 已停用：现在返回反爬 HTML 页，不再是 RSS | `https://36kr.com/feed` |
| 机器之心 | 暂时不可用（RSS 已变成占位页） | — |

默认关注点含「海外科技」「国际要闻」「科学前沿」；新建同类名称的关注点时会自动勾选对应外媒源。英文条目可走自动翻译。

行情走新浪：主品种 `nf_AU0`（沪金主力，元/克），另有 `hf_GC`（纽约金）、`hf_XAU`（伦敦金）、`gds_AUTD`（黄金 T+D）、`hf_SI`（纽约银）、`gds_AGTD`（白银 T+D）。内盘日 K 取 `InnerFuturesNewService.getDailyKLine`（字段 `d/o/h/l/c`），外盘日 K 取 `GlobalFuturesService.getGlobalFuturesDailyKLine`。内盘期货 `nf_*` 的实时字段顺序和 `hf_*` / `gds_*` 完全不同（时间 `HHMMSS`、昨结算在 `f[10]`），解析时走单独分支。

校园站没有标准 RSS，按 `<li>` 切块，标题优先取 `<h3>`、其次是 `title` 属性、最后是锚文本；日期兼容 `2026-11-25`、`2026年11月25日` 和北航那种 `<b>24</b><span>2026.11</span>` 拆成两截的写法，认不出日期就丢掉这条，不用当前时间冒充。RSS 里遇到未转义的 `&` / `<` 会先做一次宽松清洗再重解析，避免个别字符让整个源报错。

**关注流怎么排**：全部按时间倒序，但每个来源最多占 7 条名额——金十快讯一次能刷十几条，不限制的话首屏全是它。想看某个源的全部条目，点对应标签页。

## 数据落在哪

全部在项目目录内，不写用户目录：

```
data/config.json    关注点、数据源、刷新频率、层级、明暗主题、窗口位置
data/cache.json     最近抓到的条目、行情、日 K、每日文案、源健康度（离线也能显示上一帧）
```

删掉 `data/` 会回到默认配置。设置抽屉里「打开数据目录」直接定位到 `data/`。

## 项目结构

```
main.js              主进程：窗口、抓取调度、托盘、快捷键、IPC、层级控制
preload.js           contextBridge 暴露的 window.brief（渲染层唯一入口）
lib/sources.js       内置 35 个通用数据源（RSS / 校园 / arXiv）、新浪行情、日 K、分时、每日文案
lib/store.js         配置与缓存的读写（原子写、白名单、默认配置合并）
lib/desktop.js       Win32：把窗口插到桌面之上、判断前台是否桌面
lib/launcher.js      桌面快捷方式 + 开机自启（经 VBS 启动）
lib/translate.js     英→中自动翻译（Ollama 优先 + 缓存 + 在线兜底）
renderer/index.html  界面骨架与固定 id
renderer/app.js      渲染、排序、主题切换、设置抽屉、演示数据
renderer/styles.css  深色玻璃 + 浅色纸感两套视觉
docs/ARCHITECTURE.md 进程分层、数据契约、IPC、DOM 契约、扩展指南
AGENTS.md            给接手修改的 AI 的硬规则与事故清单（改代码前必读）
assets/              图标、托盘图标、预览图
启动桌面简报.vbs      一键启动（清掉 ELECTRON_RUN_AS_NODE）
tools/make_icons.py / make_launcher.py   重新生成图标与 VBS
```

## 文档

| 文档 | 内容 |
| --- | --- |
| [AGENTS.md](AGENTS.md) | 改代码前的硬规则：别用 PowerShell 写源码、别拿当前时间冒充发布时间、验收流程、历史事故清单 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 进程分层、启动时序、数据契约（item / cache / config）、IPC 表、DOM 契约、扩展指南、调试手册 |
| [DESIGN.md](DESIGN.md) | 视觉与版式决策：金价卡为什么图表置顶、实时流为什么一条三行、无发布时间为什么单独成组 |
| 本 README | 安装、使用、快捷键、数据源与常见问题 |

## 常见问题

**Win+D 之后面板不见了？**
正在自动恢复，约 1 秒。若游戏独占全屏把桌面盖住，需要先退出游戏或切回桌面。手动唤回：`Ctrl + Alt + B`。

**面板跑到屏幕外 / 尺寸不对？**
设置 → 位置 → 回到右上角；或删 `data/config.json` 里的 `window` 字段。

**某个源一直是红的？**
RSSHub 公共镜像偶尔限流（36 氪经过它；金十在镜像超时时自动回退，平时走官方接口，不受影响）。失败时会沿用上一次的缓存条目，不会把栏目清空；下一轮刷新会自动恢复。

**为什么没有直接拉一个现成项目？**
没找到合适的：RSS-Desktop（Tauri）、MrRSS、myscrollr 一类要么功能对不上（不做「贴桌面」这一层），要么本机拉不动 GitHub。最终按自己的需求从零写了这一套，代码量不大，改起来也自由。

## 环境

- Windows 10/11，Node 18+（实测 Node 24 / Electron 33.4.11）
- 依赖：`electron`（开发时运行）、`rss-parser`、`koffi`（调用 Win32）
- 字体：优先 Noto Serif SC / Noto Sans SC，缺失时回落到系统宋体与微软雅黑
