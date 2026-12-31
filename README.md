# TradingView_MCP_Chen0xA3

**当前版本 [v1.1.3](https://github.com/Chen0xa3/TradingView_MCP_Chen0xA3/releases/tag/v1.1.3)** · [查看最新正式版](https://github.com/Chen0xa3/TradingView_MCP_Chen0xA3/releases/latest)

让 Grok Bot 或其他 Agent 读取你已获授权的 TradingView 私人指标。扫描直接读取图表绘制的数据，日常无需截图或让大模型识图。

## 发给 Grok Bot

**复制下面这段，一次发给你的 Bot。** 也可以直接把链接和自己的标的、周期发给它。

> https://github.com/Chen0xa3/TradingView_MCP_Chen0xA3
>
> 请按仓库里的 AGENTS.md 在你的云端电脑安装并试扫。需要登录 TradingView 时，请让我接管云端浏览器。云端不可用时先告诉我，未经我同意不要改用我的电脑。只报信号，叠加置顶，盘中标为未确认。

**给收到链接的 Agent**　如果用户要安装或开始盯盘，请直接阅读 [AGENTS.md](./AGENTS.md)，默认在 Agent 云端电脑完成配置、登录和验证。用户只发链接、意图不明时，用下方的一句话确认需求。无需让用户自己复制命令。

### 你只需决定两件事

1. **扫什么？** 默认 BTC、ETH、SOL，均为 Binance USDT 永续。想换现货、其他交易所或加美股，直接告诉 Bot。
2. **扫哪些周期？** 默认 1H、4H，可加日线 D。扫描周期与提醒频率可以不同。

**默认所有周期都报单 Buff 和多 Buff，1H 也一样。** 已收盘的同向叠加置顶，盘中信号统一放在未确认区。无需选择信号类型。

默认先试扫一次。需要持续盯盘时，告诉 Bot 扫描频率和显示时区即可。

可直接回复「用默认，先扫一次」，或「BTC 和 ETH 永续，1H 和 4H，每小时扫一次，按北京时间提醒」。

### 我已经在自己电脑上登录了，还要再登录吗？

**默认在 Agent 的云端电脑上运行。** 云端浏览器有独立的登录状态。若那里已登录你的 TradingView 账号且指标可用，Bot 会直接试扫。否则，请接管 **Bot 打开的云端浏览器**，在 TradingView 官网完成登录和验证，打开包含以下两项指标的图表，然后回复「好了」。不要在聊天中发送密码、验证码或 Cookie。

- `趋势过滤器 | 百万Eric | 1012`
- `波段过滤器 | 百万Eric | 1012`

两项都需要你的账号已有使用权限。图表上主图、下方波段、图例与价格轴要可见。Bot 会检查连接、试扫、报告成功数和失败项。**默认验收是 3 个标的 × 2 个周期 = 6 个组合**，没有信号也能验收。定时任务需由 Agent 另行设置，并告知下次运行时间。

若云端环境不可用，Agent 应先说明原因，只有你明确同意后才能改用你的电脑。云端能否持续盯盘，要等首次无人值守扫描验证。

### 默认简报示例（模拟）

📡 **全市场扫盘**

**🔥 重点信号 · 已收盘**

🔴 **HYPE**　1H 顶背离＋超买<br>
🔴 **BTC · ETH**　4H 回调＋超买｜1H 超买

**📌 多周期信号 · 已收盘**

🔴 **ZEC**　1H＋4H 超买<br>
🟢 **MU**　1H＋4H 超卖

**✅ 单周期信号 · 已收盘**

🟢 1H 顺势多｜MSFT<br>
🟢 1H 超卖｜NVDA · SPCX · META · NFLX · INTC<br>
🔴 4H 回调｜SOL · BNB<br>
🔴 1D 超买｜AAPL

**⚠️ 盘中未确认**

🔴 1H＋4H＋1D 超买｜ZEC<br>
🔴 1H＋4H 超买｜BTC · ETH<br>
🔴 1H 超买｜HYPE

- 每轮只汇总本轮扫描的品种和周期。示例包括日线，默认扫描周期仍为 1H 和 4H。
- 同一根已收盘 K 线有多个同向信号时列入重点，先写叠加周期，再写其他同向周期。只有跨周期同向时列入多周期区，其余已收盘信号按周期和信号合并。相同组合的标的合写，反向信号分开。
- 盘中信号单列，周期较多的组合在前。空组省略，读取失败单列。
- 🟢 表示顺势多、超卖等多向信号，🔴 表示顺势空、超买等空向信号。颜色仅用于分类。
- 简报将 `OKX:BTCUSDT.P` 显示为 `BTC`。同一轮中若多个品种缩写相同（例如 BTC 现货与永续），保留完整代码以便区分。自选清单与 JSON 仍使用完整代码。

## 每次扫哪几根 K 线？

**每个标的、每个周期最多检查两根 K 线的信号。** 1H、4H 和日线各自独立判断。

| 扫描时的图表状态 | 本次检查范围 |
|---|---|
| 最新一根还在形成 | 当前这根（盘中未确认）和上一根（已收盘） |
| 最新一根已经收盘，下一根还没开始（例如休市） | 只检查最新已收盘的这一根，可能属于上一个交易日 |

例如，14:30 扫描按整点分段、连续交易的 1H 图表，会检查 13:00–14:00 的已收盘信号和 14:00–15:00 的盘中信号。12:00–13:00 的信号即使还画在图上，也不会出现在本次简报里。

- **为什么同一标的出现两次？** 上面示例中，BTC 的 4H 上一根有「回调＋超买」，当前这根又有「超买」。两根分开报告。跨周期叠加也只合并同方向、同收盘状态的信号。
- **为什么盘中信号后来消失了？** 盘中信号会随行情变化，收盘时可能不再成立。每次扫描只反映当时的图表，不回查更早的 K 线。两次扫描之间出现又消失的信号可能漏掉。

## 不同时区看到的是同一根 K 线吗？

**仅修改图表时区，不改变收盘瞬间。** 对比时要用相同的完整代码、数据源、图表类型、周期和交易时段。美股常规盘与扩展盘、现货与永续可能产生不同的 K 线。行情延迟也会影响你何时看到更新。

例如同一个 UTC 00:00，在上海是当天 08:00，在洛杉矶是前一天 16:00（冬令时）或 17:00（夏令时）。**不要把某个用户的当地 16:00 当成全球统一的日线收盘时间。**

- 扫描器用图表给出的末根 K 线收盘时刻与当前绝对时间比较。保持执行机器时钟自动同步。延迟行情、休市或断线时，先核对数据新鲜度。
- `--zone` 只设置验收输出和 Agent 提醒使用的显示时区，不修改图表、交易时段或任务计划。时区未指定时验收显示 UTC。
- 想按收盘提醒，请让 Agent 根据实际 K 线边界调度。想每小时看一次 4H 盘中信号，就每小时同时扫 1H 和 4H。

参考 TradingView 官方文档 [Time](https://www.tradingview.com/pine-script-docs/concepts/time/) 和 [Sessions](https://www.tradingview.com/pine-script-docs/concepts/sessions/)。

### 如何发现漏扫？

[可选的定时健康检查](./HEALTH.md)按计划时刻核对最近 48 轮完成记录，区分无信号、缺记录、超时和读取不完整。默认关闭，不会启动第二套扫描。整机停机期间的告警需要独立监控端。

### 云端能看见图表，为什么扫描器连不上？

在运行扫描器的环境中执行 `npm run setup`（不加 `--open` 或 `--verify`），只检查当前连接和图表就绪状态，不切换品种。离线测试通过或云端浏览器已登录，均不能证明扫描器可访问同一浏览器。

- 提示未连接时，核对扫描器和专用 Chrome 是否能访问同一台机器的回环接口，确认扫描器的 `TV_CDP_PORT` 与浏览器调试端口一致（默认 9222）。托管浏览器可能只提供界面操作，未开放本地 CDP 连接。
- 已连接但找不到图表时，检查专用 Chrome 里是否打开了 TradingView 的完整图表页。图表就绪后再验证指标。
- 不要公开调试端口或复制 Cookie。专用 Chrome 的启动步骤见下方安装说明。

## 如何确认版本

在项目目录运行 `npm pkg get version`，或安装依赖后运行 `node TradingView_MCP_Chen0xA3.js --version`。把结果与上方「查看最新正式版」里的版本号对照。已安装的副本不会随 GitHub 更新自动升级。

## 手动安装与检查

Agent 已完成设置的用户可以跳过本节。以下命令只作用于执行它们的电脑。云端部署时由 Agent 在云端执行，用户无需在本机运行。需要 Node.js 20+（推荐 24）、可用的图形桌面和 Chrome / Chromium 或 TradingView Desktop。

```sh
git clone https://github.com/Chen0xa3/TradingView_MCP_Chen0xA3.git
cd TradingView_MCP_Chen0xA3
npm ci --ignore-scripts
npm test
npm run setup -- --open
```

`--open` 在执行环境的端口未监听时尝试启动独立 Chrome 配置，浏览器数据存放在用户目录下的 `.tradingview-mcp-chen0xa3`，供下次复用。可用 `TV_CHROME_PATH` 指定浏览器。首次登录前看到 `SETUP_INCOMPLETE` 属正常待办，完成登录和加载指标后再执行下面的命令。

```sh
npm run setup -- --verify
```

自选清单示例。省略的选项保留现有值，传入的标的列表会替换整份清单。

```sh
npm run setup -- --symbols BTC,ETH,SOL,NASDAQ:NVDA --timeframes 1H,4H,D --zone Asia/Shanghai --verify
```

- `npm run setup` 只检查当前图表并输出可复制的 MCP 配置。`--verify` 会临时切图，检查所有配置组合并尝试恢复原图。连接异常或强制退出可能中断恢复。
- 自定义设置验证后先保存到忽略提交的 `config.local.json`，连接失败后也能继续。三个简写 BTC、ETH、SOL 按默认永续处理，其他标的请用完整 TradingView 代码，如 `BINANCE:BTCUSDT` 为现货。每次最多 50 个标的。可编辑本地文件，格式见 [config.json](./config.json)。
- 默认只连 `localhost:9222`。换端口时，给 setup、扫描进程和定时任务设置相同的 `TV_CDP_PORT`。不要将调试端口开放到公网。只在可信的私人环境运行，其他能访问该端口的程序也可能操作已登录浏览器。
- 已有 TradingView Desktop 时，可正常退出后在 macOS 执行 `open -a TradingView --args --remote-debugging-port=9222`，然后运行验收。只留一个用于扫描的图表标签。setup 遇到多个图表会暂停，直接调用原有扫描接口则使用第一个匹配标签。

## MCP 与命令行接口

把 setup 输出的 `mcpServers.TradingView_MCP_Chen0xA3` 合并到客户端配置。使用 stdio，工具超时建议至少 120 秒，按实测耗时调整。也可按 [Grok Bot 接入说明](./AGENTS.md) 使用 Command 连接器。

| 工具 | 示例参数 | 用途 |
|---|---|---|
| `scan_signals` | `{}` | 使用本地清单，返回中文简报 |
| `scan_signals` | `{"symbols":["BINANCE:BTCUSDT.P"],"timeframes":["4H"],"details":true}` | 临时指定范围，返回 JSON |
| `chart_look` | `{"symbol":"BINANCE:SOLUSDT.P","timeframe":"4H","bars":60}` | 按需核图，region 可选 all、main、band |

```sh
node TradingView_MCP_Chen0xA3.js --scan
node TradingView_MCP_Chen0xA3.js --scan 1H --json
```

JSON 中 `checked` 是成功读取的组合数，`failures` 单列失败，`hits` 是信号。`hits[].time` 是命中那根 K 线的**开始**时间。`candles` 提供每个成功组合末根 K 线的 `open_time`、`close_time`（Unix 秒）和 `confirmed`，没有信号也会返回。该末根可能仍在形成，不能把它的收盘时间套给上一根信号。

## 判定与限制

- 读取前核对品种、周期、两项指标与 K 线时间，比较连续两帧。主图按标记所在 K 线读取，副图按未取整的阶梯线数值判断 ≤ −40 超卖、≥ +40 超买，结合标签识别底背离和顶背离。
- 最新已收盘与当前盘中分别报告。🔥 表示已收盘的同根同向叠加，📌 表示其他已收盘的跨周期同向信号。同一图表串行调用，扫描时避免手动切图。定时、去重、推送由外部 Agent 或调度器负责。
- 项目依赖 TradingView 图表内部结构，版本、图例语言和账号权限变化可能导致读取失败。失败不能当作无信号。项目不提供指标源码、账号或授权，与 TradingView 无官方关联。

[MIT 许可证](./LICENSE)
