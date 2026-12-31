import { test } from 'node:test';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { checkFrame, checkTarget, inspectChart, waitStudies } from '../src/look.js';

function simulated({ status = 2, time = 100, hidden = false, labels = true, dialog = false, info = { description: 'Bitcoin' } } = {}, region = 'all') {
  const sources = ['趋势过滤器', '波段过滤器', '实盘100单训练器'].map((name, i) => ({
    isVisible: () => i !== 2 && !(i === 1 && hidden),
    metaInfo: () => ({ description: name + ' | 百万Eric | 1012' }),
    status: () => ({ type: [2, status, 0][i] }),
    _data: { _items: [{ index: 99, value: [i === 1 ? time : 100, 15, 32] }] },
    _graphics: labels ? {
      _indexes: [-2000000, 70, 99],
      _primitivesCollection: { dwglabels: new Map([['labels', new Map([[false, {
        _primitivesDataById: new Map([
          [1, { x: 0, t: '空' }], [2, { x: 1, t: '多1' }], [3, { x: 2, t: '-41' }],
        ]),
      }]])]]) },
    } : null,
  }));
  const panes = sources.slice(0, 2).map((source, i) => ({
    state: () => ({ dataSources: () => [source] }),
    getElement: () => ({
      innerText: 'B\nBitcoin\n4h\nBinance',
      getBoundingClientRect: () => ({
        left: 50, right: 950, width: 900, top: i ? 401 : 40, bottom: i ? 600 : 400, height: i ? 199 : 360,
      }),
    }),
  }));
  const model = {
    mainSeries: () => ({
      symbolInfo: () => info,
      bars: () => ({ lastIndex: () => 99, valueAt: i => [i + 1] }),
      isCompleted: () => true, isLoading: () => false, isFailed: () => false,
    }),
    dataSources: () => sources, crosshairSource: () => ({ index: NaN }),
    timeScale: () => ({ visibleBarsStrictRange: () => ({ contains: i => i >= 0 && i <= 99 }) }),
  };
  const chart = {
    symbol: () => 'BINANCE:BTCUSDT.P', resolution: () => '240',
    _chartWidget: { model: () => model, paneWidgets: () => panes },
  };
  const result = vm.runInNewContext('(' + inspectChart + ')(region)', {
    region, window: { TradingViewApi: { _activeChartWidgetWV: { value: () => chart } } },
    document: { querySelectorAll: () => dialog ? [{ clientHeight: 300 }] : [] },
    innerWidth: 1200, innerHeight: 800,
  });
  return structuredClone(result);
}

test('active chart bounds include both axes, with separate close-ups', () => {
  assert.deepEqual(simulated().clip, { x: 50, y: 40, width: 900, height: 560, scale: 1 });
  assert.equal(simulated({}, 'main').clip.height, 360);
  assert.equal(simulated({}, 'band').clip.y, 401);
});
test('only map actual labels through compressed indexes, never infer from shape slots', () => {
  assert.deepEqual(simulated().band_labels, [
    { text: '-41', bars_ago: 0, time: 100 }, { text: '多1', bars_ago: 29, time: 71 },
  ]);
  assert.equal(simulated({ labels: false }).band_labels, null);
});
test('ignore unrelated studies but reject hidden required pane or modal', () => {
  assert.equal(simulated().ready, true);
  assert.throws(() => simulated({ hidden: true }), /visible/);
  assert.throws(() => simulated({ dialog: true }), /dialog/);
});
test('wait for both studies and reject stale rows even with status 2', async () => {
  const frames = [simulated({ status: 1 }), simulated({ time: 90 }), simulated()];
  const result = await waitStudies(() => frames.shift(), 500, async () => {});
  assert.equal(frames.length, 0);
  assert.equal(result.ready, true);
});
test('timeout reports indicator diagnostics', async () => {
  let now = 0;
  await assert.rejects(waitStudies(() => simulated({ status: 1 }), 500, async ms => { now += ms; }, () => now), /"status":1/);
});
test('reject wrong symbol, period, crosshair, stale header and bar rollover', () => {
  const state = simulated();
  checkTarget(state, 'BINANCE:BTCUSDT.P', '4H');
  assert.throws(() => checkTarget(state, 'BINANCE:BTCUSDT', '4H'));
  assert.throws(() => checkTarget(state, state.symbol, 'D'));
  checkFrame(state, state);
  for (const change of [{ crosshair: true }, { legend_resolution: '1D' }, { title_matches: false },
    { symbol: 'OTHER' }, { last_bar_time: 101 }, { ready: false }, { clip: {} }])
    assert.throws(() => checkFrame(state, { ...state, ...change }));
});
test('vision stdio server exposes only chart_look and scan_signals and rejects invalid parameters offline', async () => {
  const client = new Client({ name: 'look-test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['TradingView_MCP_Chen0xA3.js'] }));
    const {version} = createRequire(import.meta.url)('../package.json');
    assert.equal(client.getServerVersion().version, version);
    const cli = execFileSync(process.execPath, ['TradingView_MCP_Chen0xA3.js', '--version'], {encoding:'utf8', timeout:10000});
    assert.equal(cli.trim(), 'v' + version);
    assert.deepEqual((await client.listTools()).tools.map(t => t.name), ['chart_look','scan_signals']);
    const response = await client.callTool({ name: 'chart_look', arguments: { bars: 1 } });
    assert.equal(response.isError, true);
    assert.equal(response.content.some(c => c.type === 'image'), false);
  } finally {
    await client.close();
  }
});

test('allow exact local and short legend titles but reject unrelated names', () => {
  for (const field of ['short_description', 'local_description'])
    checkFrame(simulated({ info: { description: 'Bitcoin perpetual', [field]: 'Bitcoin' } }));
  assert.throws(() => checkFrame(simulated({ info: { description: 'Bitcoin perpetual' } })), /Legend/);
});
