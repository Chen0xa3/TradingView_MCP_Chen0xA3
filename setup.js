import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { join, delimiter } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { configure, readConfig, saveConfig } from './src/config.js';
import { chartTargets, disconnect, evaluate, port } from './src/connection.js';
import { inspectChart } from './src/look.js';
import { monitor } from './src/signals.js';
import { manage, plan } from './src/service.js';

function openChrome() {
  const paths = [
    process.env.TV_CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ...[process.env.PROGRAMFILES, process.env.LOCALAPPDATA, process.env['PROGRAMFILES(X86)']]
      .filter(Boolean).map(base => join(base, 'Google', 'Chrome', 'Application', 'chrome.exe')),
    ...(process.env.PATH || '').split(delimiter).filter(Boolean)
      .flatMap(dir => ['google-chrome','chromium','chromium-browser'].map(name => join(dir, name))),
  ];
  const chrome = paths.find(p => p && existsSync(p));
  if (!chrome) throw Error('找不到 Chrome / Chromium。安装后重试，或指定 TV_CHROME_PATH。');
  const dir = join(homedir(), '.tradingview-mcp-chen0xa3', 'chrome-' + port());
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const child = spawn(chrome, [
    '--user-data-dir=' + dir, '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=' + port(), '--no-first-run', '--no-default-browser-check',
    'https://www.tradingview.com/chart/',
  ], { detached: true, stdio: 'ignore' });
  child.unref();
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
}

async function findCharts(open) {
  try { return await chartTargets(); }
  catch (err) {
    // Never launch another browser on top of a service already using this port.
    if (err.cause?.code !== 'ECONNREFUSED') throw Error('本地端口未返回有效的浏览器标签列表，请检查 TV_CDP_PORT。');
    if (!open) throw Error('未连接浏览器。可用 npm run setup -- --open 启动专用 Chrome。');
  }
  await openChrome();
  for (let i = 0; i < 24; i++) {
    await sleep(500);
    try {
      const charts = await chartTargets();
      if (charts.length) return charts;
    } catch { /* Chrome is starting */ }
  }
  throw Error('未找到图表。检查图形桌面与专用 Chrome 是否启动，请用户接管登录并打开图表后重试。');
}

async function setup() {
  const {values} = parseArgs({options:{
    symbols:{type:'string'}, timeframes:{type:'string'}, zone:{type:'string'},
    every:{type:'string'}, offset:{type:'string'}, notify:{type:'string'},
    open:{type:'boolean'}, verify:{type:'boolean'}, probe:{type:'boolean'}, help:{type:'boolean'},
  }});
  if (values.help) {
    console.log('npm run setup -- [--symbols BTC,ETH,SOL] [--timeframes 1H,4H,D] [--zone Asia/Shanghai] [--open] [--verify] [--every 60 [--offset 0] [--notify /path]]');
    return;
  }
  if ((values.notify || values.offset) && !values.every) throw Error('定时选项需要 --every');
  const schedule = values.every !== undefined ? plan(values,port()) : null;
  if (schedule) {
    const existing = manage('status',schedule);
    if (existing.supervisorPresent || existing.chartBusy || existing.installed || existing.registered || existing.active || existing.enabled)
      throw Error('已有服务，请先核对 watch status，不重复验收或修改计划');
    if (!existing.managerAvailable) throw Error('用户服务管理器不可用，未启用定时。可单独使用 --verify 试扫');
  }
  const current = readConfig();
  const config = configure(current, values);
  const endpoint = port();
  const custom = ['symbols', 'timeframes', 'zone'].some(key => values[key] !== undefined);
  if (custom && JSON.stringify(config) !== JSON.stringify(current)) saveConfig(config);
  const {symbols, timeframes, timezone} = config;
  const server = {
    command: process.execPath,
    args: [fileURLToPath(new URL('./TradingView_MCP_Chen0xA3.js', import.meta.url))],
    env: { TV_CDP_PORT: String(endpoint) },
  };
  if (!values.probe) console.log(JSON.stringify({symbols, timeframes, timezone: timezone || 'UTC', port:endpoint,
    mcpServers: {TradingView_MCP_Chen0xA3: server}}, null, 2));
  const charts = await findCharts(values.open);
  if (!charts.length) throw Error('浏览器已连接。请在这个浏览器登录 TradingView，打开 https://www.tradingview.com/chart/ 并显示两个 1012 指标。');
  if (charts.length > 1) throw Error('检测到多个 TradingView 图表标签。请使用单图专用浏览器或另选 TV_CDP_PORT，不自动关闭标签。');
  // Readiness check only: no changes to chart, no screenshots or account data.
  for (let i = 0; i < 20; i++) {
    if (await evaluate('!!window.TradingViewApi?._activeChartWidgetWV?.value?.()?._chartWidget')) break;
    if (i === 19) throw Error('图表还未初始化。请检查网络，接管专用浏览器登录 TradingView 并打开完整图表，再运行 setup。');
    await sleep(500);
  }
  let state;
  try {
    state = await evaluate('(' + inspectChart + ')("all")');
  } catch (error) {
    if (error.message.includes('Expected one visible'))
      throw Error('请确认已登录且拥有授权，并在同一图表各显示一个 1012 趋势过滤器和波段过滤器。');
    if (error.message.includes('Close the dialog')) throw Error('请先关闭遮挡图表的弹窗。');
    throw error;
  }
  if (!state?.ready) throw Error('图表或指标未加载完成。检查登录、指标授权和行情连接，加载完成后重试。');
  if (values.probe) return console.log(JSON.stringify({ready:true,symbol:state.symbol,resolution:state.resolution}));
  console.log('图表就绪：' + state.symbol + ' / ' + state.resolution);
  if (!values.verify && !schedule) {
    console.log('尚未实扫。运行 npm run setup -- --verify 验证全部组合。');
    return;
  }
  const result = await monitor({symbols, timeframes});
  const zone = timezone || 'UTC';
  const format = new Intl.DateTimeFormat('zh-CN', {
    timeZone: zone, dateStyle:'short', timeStyle:'medium', hourCycle:'h23',
  });
  console.log(JSON.stringify(result));
  for (const bar of result.candles)
    console.log([bar.symbol, bar.timeframe, bar.confirmed ? '已收盘' : '盘中未确认',
      '图表末根收盘时刻', format.format(bar.close_time * 1000), zone].join(' | '));
  const expected = symbols.length * timeframes.length;
  if (result.unsafe || result.restore?.ok===false)
    throw Error('图表状态或恢复未确认。已保留结果，请先核对图表，勿重复启动扫描。');
  if (!result.success || result.checked !== expected)
    throw Error('实扫未全部通过 ' + result.checked + '/' + expected + '，检查 failures 后重试。');
  console.log('实扫通过 ' + result.checked + '/' + expected + '。');
  console.log(schedule ? manage('enable',schedule) : '未自动创建定时任务或推送。');
}

try { await setup(); }
catch (err) {
  const reason = err.message.split('\n')[0];
  // For the watch. Only our own Chinese texts are passed on.
  if (process.argv.includes('--probe'))
    console.log(JSON.stringify({ready:false,reason:/[\u4e00-\u9fff]/.test(reason) ? reason : '图表没有准备好'}));
  console.error('SETUP_INCOMPLETE: ' + reason);
  process.exitCode = 1;
} finally { await disconnect(); }
