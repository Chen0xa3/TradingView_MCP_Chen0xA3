# TradingView_MCP_Chen0xA3

供已获授权的「趋势过滤器 | 百万Eric | 1012」和「波段过滤器 | 百万Eric | 1012」图表使用。只提供两个 MCP 工具。

- `scan_signals` 读取图表已绘制的信号。已收盘与盘中未确认分开，同向叠加置顶。日常扫描不截图，不调用大模型。
- `chart_look` 按需返回图表 PNG，供人工或视觉模型核对。

## 安装和启动

安装 Node.js 20 或更高版本，推荐 Node.js 24。在克隆或解压后的项目目录运行 `npm ci`。本机已有依赖时无需重复安装。运行 `npm test` 可离线验证，不切换真实图表。

在本机已登录的 TradingView 图表上显示以上两个指标，保持主图、波段副图、图例和价格轴可见。正常退出桌面版后，macOS 可以用以下命令启动。

```sh
open -a TradingView --args --remote-debugging-port=9222
```

默认只连接 localhost 的 9222 端口。若使用其他本地端口，给 MCP 进程设置环境变量 `TV_CDP_PORT`。请勿把调试端口暴露到外网。建议只开一个用于扫描的图表标签页，多个标签页时程序使用第一个匹配的 TradingView 图表。

## 配置 Agent

把下面的入口文件路径换成实际绝对路径。客户端找不到 node 时，将 command 改为 node 的绝对路径。使用 stdio，建议工具调用超时至少 120 秒。

```json
{
  "mcpServers": {
    "TradingView_MCP_Chen0xA3": {
      "command": "node",
      "args": ["/absolute/path/TradingView_MCP_Chen0xA3/TradingView_MCP_Chen0xA3.js"]
    }
  }
}
```

## 自定义标的

默认扫描 BTC、ETH、SOL 的 Binance USDT 永续合约，周期为 1H 和 4H。要自定义清单，可以把 [config.json](config.json) 复制为同目录下的 `config.local.json`。本地文件已加入 .gitignore，避免把个人清单提交到仓库。

```json
{
  "symbols": [
    "BINANCE:BTCUSDT.P",
    "BINANCE:ETHUSDT.P",
    "BINANCE:SOLUSDT.P"
  ],
  "timeframes": ["1H", "4H"]
}
```

在 `symbols` 数组中添加或删除 TradingView 完整代码，用英文逗号分隔。现货和永续合约是不同标的，例如 `BINANCE:BTCUSDT` 是现货，`BINANCE:BTCUSDT.P` 是永续。每次最多 50 个标的。周期支持 `1H`、`4H`、`D`。

每次扫描都会重新读取清单。若存在 `config.local.json`，它会完整替代默认配置。也可以在单次调用中传入标的或周期，覆盖该次扫描的对应设置。

## 扫描

| 工具 | 参数 | 用途 |
|---|---|---|
| scan_signals | `{}` | 返回信号简报 |
| scan_signals | `{"symbols":["BINANCE:BTCUSDT.P","BINANCE:ETHUSDT.P"],"timeframes":["1H"]}` | 只扫指定标的和周期 |
| scan_signals | `{"details":true}` | 返回含实际代码、K 线起始时间、收盘状态、耗时及失败原因的 JSON |
| chart_look | `{"symbol":"BINANCE:SOLUSDT.P","timeframe":"4H","bars":60}` | 临时切换后核图。region 可选 all、main 或 band |

也可直接在终端使用，无需 MCP 客户端。

```sh
node TradingView_MCP_Chen0xA3.js --scan
node TradingView_MCP_Chen0xA3.js --scan 1H --json
```

## 判定与限制

- 核对实际品种、周期、主图 K 线和两项指标的时间，等待指标就绪再对比两帧。主图按标签所在 K 线读取。副图以阶梯线未取整值判断 ≤ −40 超卖、≥ +40 超买，结合图上多空标签识别底背离、顶背离。
- 最新已收盘与当前形成中的 K 线分别报告。🔥 表示同根同向叠加，或收盘状态相同的多个周期同向。休市时最近已收盘 K 线可能属于上个交易日。每次返回当前快照，不跨次去重，不自动定时或发送通知。
- 扫描临时切图，结束时恢复原品种、周期、缩放与价格轴。同一图表只运行一个任务，期间避免手动切图。断线、强制终止可能中断恢复。读取失败单列，不能当作没有信号。
- 已在 macOS 英文图例环境测试。图表内部结构、指标版本或显示语言变化可能导致读取失败。结果仅代表当前图表数据源。账号授权不会随项目迁移。仅向可信任的 Agent 提供图表或信号。

## 许可

代码采用 [MIT 许可证](LICENSE)。本项目与 TradingView 无官方关联，不提供私有指标源码、账号或指标授权。
