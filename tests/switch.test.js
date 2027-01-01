/**
 * Symbol/timeframe switching tests. No TradingView needed: a fake CDP endpoint
 * runs the real in-page code against a simulated chart.
 *
 * Run: node --test tests/switch.test.js
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchSymbol, normalizeResolution, waitForChartReady } from '../src/wait.js';
import { monitor, scanSignals, readSignals } from '../src/signals.js';
import { prepareChart, withChart } from '../src/look.js';
import { disconnect } from '../src/connection.js';
import { readSwitchState, setSymbol, setTimeframe } from '../src/wait.js';

const require = createRequire(import.meta.url);
const WebSocket = createRequire(require.resolve('chrome-remote-interface'))('ws');
const protocol = require('chrome-remote-interface/lib/protocol.json');

describe('matchSymbol', () => {
  const on = (symbol, extra = {}) => ({ symbol, ...extra });
  it('accepts the same symbol', () => {
    assert.equal(matchSymbol('BINANCE:BTCUSDT.P', on('BINANCE:BTCUSDT.P')), 'exact');
    assert.equal(matchSymbol('binance:btcusdt.p', on('BINANCE:BTCUSDT.P')), 'exact');
  });
  it('never mixes spot and perpetual', () => {
    for (const [a, b] of [['BTCUSDT', 'BTCUSDT.P'], ['BTCUSDT.P', 'BTCUSDT']]) {
      assert.equal(matchSymbol(`BINANCE:${a}`, on(`BINANCE:${b}`, { listed_exchange: 'BINANCE' })), null);
      assert.equal(matchSymbol(a, on(`BINANCE:${b}`)), null);
    }
  });
  it('accepts a rewritten US feed prefix', () => {
    assert.equal(matchSymbol('NASDAQ:MSFT', on('BATS:MSFT', { listed_exchange: 'NASDAQ' })), 'alias');
    assert.equal(matchSymbol('NASDAQ:MSFT', on('BATS:MSFT')), 'alias');
    assert.equal(matchSymbol('BATS:NVDA', on('NASDAQ:NVDA', { listed_exchange: 'NASDAQ' })), 'alias');
  });
  it('rejects the same ticker on another venue', () => {
    assert.equal(matchSymbol('OKX:BTCUSDT.P', on('BINANCE:BTCUSDT.P', { listed_exchange: 'BINANCE' })), null);
    assert.equal(matchSymbol('OANDA:XAUUSD', on('FX:XAUUSD', { listed_exchange: 'FX' })), null);
    assert.equal(matchSymbol('NYSE:MSFT', on('BATS:MSFT', { listed_exchange: 'NASDAQ' })), null);
  });
  it('accepts a request without a prefix', () => {
    assert.equal(matchSymbol('AAPL', on('NASDAQ:AAPL')), 'alias');
  });
});

describe('normalizeResolution', () => {
  it('treats equivalent spellings as equal and different ones as different', () => {
    for (const [a, b] of [['D', '1D'], ['1H', '60'], ['4h', '240'], ['W', '1W'], ['M', '1M']]) {
      assert.equal(normalizeResolution(a), normalizeResolution(b));
    }
    assert.notEqual(normalizeResolution('1'), normalizeResolution('1D'));
    assert.notEqual(normalizeResolution('1M'), normalizeResolution('1m'));
    assert.notEqual(normalizeResolution('1S'), normalizeResolution('1'));
  });
});

describe('waitForChartReady', () => {
  const base = { symbol: 'A:X', resolution: '60', loaded: true, failed: false, settled: true };
  /** script(t) returns the chart state at simulated time t, or throws. */
  function wait(symbol, tf, script, opts = {}) {
    let t = 0;
    return waitForChartReady(symbol, tf, {
      switchId: 'id', timeout: 5000, now: () => t, sleep: async ms => { t += ms; },
      read: async () => ({ ...base, ...script(t) }), ...opts,
    });
  }

  it('returns immediately when already on target', async () => {
    const r = await wait('A:X', '60', () => ({}));
    assert.equal(r.ready, true);
    assert.equal(r.elapsed_ms, 0);
  });
  it('returns on the first poll after loading, without a fixed wait', async () => {
    const r = await wait('A:Y', null, t => t < 300 ? { settled: false } : { symbol: 'A:Y' });
    assert.equal(r.ready, true);
    assert.equal(r.elapsed_ms, 300);
  });
  it('does not accept the right symbol before its bars load', async () => {
    const r = await wait('A:Y', null, t => ({ symbol: 'A:Y', loaded: t >= 700, settled: t >= 700 }));
    assert.equal(r.elapsed_ms, 700);
  });
  it('does not accept a prefix-less match before the call settles', async () => {
    const r = await wait('X', null, t => t < 400 ? { settled: false } : { symbol: 'B:X' });
    assert.equal(r.elapsed_ms, 400);
    assert.equal(r.symbol, 'B:X');
  });
  it('accepts a steady exact match even if the call never settles', async () => {
    const r = await wait('A:Y', null, () => ({ symbol: 'A:Y', settled: false }));
    assert.equal(r.ready, true);
    assert.equal(r.elapsed_ms, 1000);
  });
  it('reports the actual chart when the switch did not happen', async () => {
    const r = await wait('A:Y', null, () => ({}));
    assert.deepEqual([r.ready, r.reason, r.symbol, r.resolution], [false, 'not_switched', 'A:X', '60']);
  });
  it('reports a wrong timeframe', async () => {
    const r = await wait(null, '240', () => ({}));
    assert.equal(r.reason, 'not_switched');
    assert.equal(r.resolution, '60');
  });
  it('reports an unknown symbol quickly', async () => {
    const r = await wait('A:BAD', null, () => ({ symbol: 'A:BAD', loaded: false, failed: true, invalid_symbol: true }));
    assert.equal(r.reason, 'invalid_symbol');
    assert.ok(r.elapsed_ms < 500);
  });
  it('does not blame a leftover error on the new symbol', async () => {
    const r = await wait('A:Y', null, t => t < 50
      ? { symbol: 'A:Y', loaded: false, failed: true, settled: false } : { symbol: 'A:Y' });
    assert.equal(r.ready, true);
  });
  it('times out when bars never load', async () => {
    const r = await wait('A:Y', null, () => ({ symbol: 'A:Y', loaded: false, settled: false }));
    assert.equal(r.reason, 'timeout');
    assert.equal(r.elapsed_ms, 5000);
  });
  it('survives a temporary read error and reports a permanent one', async () => {
    const fail = () => { throw new Error('page busy'); };
    assert.equal((await wait('A:X', null, t => t < 200 ? fail() : {})).ready, true);
    const r = await wait('A:X', null, fail);
    assert.equal(r.reason, 'timeout');
    assert.match(r.error, /page busy/);
  });
});

/** Simulated chart with TradingView's behaviour: async resolve, feed rewrite, invalid symbols. */
function fakeChart() {
  const known = {
    'BINANCE:BTCUSDT.P': {}, 'BINANCE:BTCUSDT': {}, 'BINANCE:ETHUSDT.P': {},
    'NASDAQ:MSFT': { symbol: 'BATS:MSFT', listed: 'NASDAQ' },
  };
  const c = { symbol: 'BINANCE:ETHUSDT.P', resolution: '15', info: { listed_exchange: 'BINANCE' }, done: true, invalid: false, ignore: false };
  const load = () => new Promise(r => setTimeout(r, 120));
  const series = {
    symbolInfo: () => c.info,
    bars: () => ({ size: () => (c.done ? 300 : 0) }),
    symbolSameAsResolved: s => s === c.symbol,
    symbolResolvingActive: () => ({ value: () => false }),
    isCompleted: () => c.done, isLoading: () => !c.done && !c.invalid,
    isFailed: () => c.invalid, isSymbolInvalid: () => c.invalid, seriesErrorMessage: () => null,
  };
  const chart = {
    symbol: () => c.symbol, resolution: () => c.resolution, chartType: () => 1, getAllStudies: () => [],
    _chartWidget: { model: () => ({ mainSeries: () => series }) },
    async setSymbol(s) {
      if (c.ignore) return false;
      if (s === c.symbol) return true;
      Object.assign(c, { symbol: s, info: null, done: false, invalid: false });
      await load();
      const k = known[s];
      if (!k) { c.invalid = true; return true; }
      Object.assign(c, { symbol: k.symbol ?? s, info: { listed_exchange: k.listed ?? s.split(':')[0] }, done: true });
      return true;
    },
    async setResolution(r) {
      if (c.ignore) return false;
      const n = { '1H': '60', '4H': '240', D: '1D' }[r] ?? r;
      if (!/^\d+[DWMS]?$/.test(n) || n === c.resolution) return true;
      Object.assign(c, { resolution: n, done: false });
      await load();
      c.done = true;
      return true;
    },
  };
  const window = { TradingViewApi: { _activeChartWidgetWV: { value: () => chart } } };
  return { c, context: vm.createContext({ window, setTimeout, Promise }) };
}

describe('switching through a simulated chart', () => {
  let fake, http, wss, port, home;
  const originalHome=process.env.HOME;

  before(async () => {
    home=mkdtempSync(join(tmpdir(),'chart-test-'));
    process.env.HOME=home;
    http = createServer((req, res) => {
      const target = { id: 'T', type: 'page', url: 'https://www.tradingview.com/chart/x/', webSocketDebuggerUrl: `ws://localhost:${port}/devtools/page/T` };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url.startsWith('/json/protocol') ? protocol : [target]));
    });
    wss = new WebSocket.Server({ server: http });
    wss.on('connection', ws => ws.on('message', async raw => {
      const { id, method, params } = JSON.parse(raw);
      let result = {};
      if (method === 'Runtime.evaluate') {
        try {
          if (fake.drop?.(params.expression)) return;
          let value = fake.stub?.(params.expression) ?? vm.runInContext(params.expression, fake.context);
          if (params.awaitPromise) value = await value;
          result = { result: { value } };
        } catch (e) { result = { result: {}, exceptionDetails: { text: e.message } }; }
      }
      ws.send(JSON.stringify({ id, result }));
    }));
    await new Promise(r => http.listen(0, 'localhost', r));
    port = http.address().port;
    // Set the port before the first lazy connection.
    process.env.TV_CDP_PORT = String(port);
  });
  after(async () => {
    await disconnect();
    wss.close();
    http.closeAllConnections();
    http.close();
    if (originalHome===undefined) delete process.env.HOME;
    else process.env.HOME=originalHome;
    rmSync(home,{recursive:true,force:true});
  });
  beforeEach(() => { fake = fakeChart(); });

  it('keeps the existing success fields and adds the actual state', async () => {
    const r = await setSymbol({ symbol: 'BINANCE:BTCUSDT.P' });
    assert.deepEqual([r.success, r.symbol, r.chart_ready, r.actual_symbol], [true, 'BINANCE:BTCUSDT.P', true, 'BINANCE:BTCUSDT.P']);
    const t = await setTimeframe({ timeframe: '4H' });
    assert.deepEqual([t.success, t.timeframe, t.chart_ready, t.actual_resolution], [true, '4H', true, '240']);
  });
  it('accepts NASDAQ rewritten to BATS and leaves state raw', async () => {
    const r = await setSymbol({ symbol: 'NASDAQ:MSFT' });
    assert.equal(r.success, true);
    assert.equal(r.actual_symbol, 'BATS:MSFT');
    await setTimeframe({ timeframe: 'D' });
    const s = await readSwitchState();
    assert.deepEqual([s.symbol, s.resolution], ['BATS:MSFT', '1D']);
  });
  it('switches between spot and perpetual', async () => {
    await setSymbol({ symbol: 'BINANCE:BTCUSDT' });
    const r = await setSymbol({ symbol: 'BINANCE:BTCUSDT.P' });
    assert.equal(r.actual_symbol, 'BINANCE:BTCUSDT.P');
  });
  it('succeeds when already on the target', async () => {
    assert.equal((await setSymbol({ symbol: 'BINANCE:ETHUSDT.P' })).success, true);
    assert.equal((await setTimeframe({ timeframe: '15' })).success, true);
  });
  it('handles quotes in the symbol as data', async () => {
    const r = await setSymbol({ symbol: "X'); window.hacked = true; ('" });
    assert.equal(r.success, false);
    assert.equal(fake.context.window.hacked, undefined);
  });

  it('recovers from a missing CDP state response and rejects the wrong period',async()=>{
    fake.c.symbol='DEMO:B';
    fake.c.resolution='60';
    const chart=fake.context.window.TradingViewApi._activeChartWidgetWV.value();
    const switches=[];
    chart.setResolution = async r=>{ switches.push(r); return true; };
    let lost=false;
    fake.drop=expr=>{
      if (!lost && switches.length && expr.includes('var mine = slot')) return lost=true;
      return false;
    };
    const result=await scanSignals({symbols:['DEMO:B','DEMO:C'],timeframes:['4H'],timeout_ms:300},
      async (symbol,tf,ms)=>{
        if (symbol==='DEMO:B') return readSignals(symbol,tf,ms);
        return {symbol,timeframe:tf,resolution:'240',rows:[{time:1,confirmed:true,signals:[]}]};
      });
    assert.equal(lost,true);
    assert.deepEqual(switches,['240','240']);
    assert.deepEqual(result.attempts.map(a=>a.symbol),['DEMO:B','DEMO:C','DEMO:B']);
    assert.equal(result.checked,1);
    assert.equal(result.hits.length,0);
    assert.equal(result.failures[0].symbol,'DEMO:B');
    assert.equal(result.attempts[0].actual.resolution,'60');
    assert.equal(result.attempts[0].stage,'timeframe');
    assert.equal(result.attempts[0].recovery,'ready');
    assert.ok(result.elapsed_ms<2500);
  });

  it('never switches again or restores over an unconfirmed browser operation', {timeout:7000},async()=>{
    const mutations=[];
    fake.c.symbol='DEMO:B';
    fake.c.resolution='60';
    const chart=fake.context.window.TradingViewApi._activeChartWidgetWV.value();
    chart.setResolution = r=>{mutations.push(r);return new Promise(()=>{});};
    fake.drop=expr=>false;
    const r=await scanSignals({symbols:['DEMO:B','DEMO:C'],timeframes:['4H'],timeout_ms:300});
    assert.equal(r.unsafe,true);
    assert.equal(r.restore.ok,false);
    assert.equal(r.checked,0);
    assert.deepEqual(r.failures.map(f=>f.attempts),[1,0]);
    assert.deepEqual(mutations,['240']);
    await assert.rejects(prepareChart('DEMO:C','4H',60,'all',100),/still pending/);
    assert.equal(fake.c.symbol,'DEMO:B');
  });

  it('retains results after restore failure, clears the lock and reconnects for the next batch',async()=>{
    let restoreCalls=0;
    fake.stub=expr=>{
      if (expr.includes('document.visibilityState') || expr.startsWith('[...document.querySelectorAll')) return false;
      if (expr.includes('requestAnimationFrame')) return true;
      if (expr.includes('function view(')) {
        if (expr.includes('...["restore"')) {
          restoreCalls++;
          throw Error('simulated restore failure');
        }
        return {symbol:fake.c.symbol,resolution:fake.c.resolution};
      }
    };
    const result=await withChart(true,async()=>({success:true,checked:1,failures:[],hits:[]}));
    assert.equal(result.checked,1);
    assert.equal(result.success,false);
    assert.equal(result.restore.ok,false);
    assert.equal(restoreCalls,1);
    await withChart(true,async()=>({unsafe:true,success:false,failures:[],hits:[]}));
    assert.equal(restoreCalls,1);
    assert.equal((await readSwitchState()).symbol,fake.c.symbol);
  });

  it('bounds a standalone worker read and reports its last stage without another switch',async()=>{
    fake.c.symbol='DEMO:B';
    fake.c.resolution='60';
    const chart=fake.context.window.TradingViewApi._activeChartWidgetWV.value();
    let switches=0;
    chart.setResolution=async()=>{ switches++; return true; };
    await assert.rejects(readSignals('DEMO:B','4H',200),err=>
      err.code==='READ_TIMEOUT' && err.diagnostics.stage==='timeframe' &&
      err.diagnostics.actual.resolution==='60' && err.diagnostics.recovery==='ready');
    assert.equal(switches,1);
  });

  for (const stage of ['save','restore']) {
    it('rejects a clock step during chart '+stage+' even outside a read',async t=>{
      const now=Date.now;
      let step=0, restored=0;
      t.mock.method(Date,'now',()=>now()+step);
      const original={symbol:fake.c.symbol,resolution:fake.c.resolution,latest:123,axes:[],
        range:{from:1,to:123},spacing:1,offset:0};
      fake.stub=expr=>{
        if (expr.includes('document.visibilityState') || expr.startsWith('[...document.querySelectorAll')) return false;
        if (expr.includes('requestAnimationFrame')) return true;
        if (expr.includes('function view(')) {
          if (expr.includes('...["restore"')) restored++;
          if (expr.includes('...["'+stage+'"')) step=3407268;
          return original;
        }
        if (expr.includes('function inspectChart(')) {
          return {symbol:fake.c.symbol,resolution:fake.c.resolution,legend_resolution:fake.c.resolution,
            ready:true,title_matches:true,last_bar_time:100,latest_visible:true};
        }
        if (expr.includes('function renderedSignals('))
          return [{time:100,closeTime:200,signals:['超卖'],confirmed:true}];
      };
      const r=await monitor({symbols:['BINANCE:BTCUSDT.P'],timeframes:['4H']});
      assert.equal(r.interrupted,true);
      assert.equal(r.success,false);
      assert.equal(r.restore.ok,false);
      assert.equal(r.hits.length,0);
      assert.equal(r.attempts.length,stage==='save'?0:1);
      assert.equal(restored,stage==='save'?0:1);
      assert.equal((await readSwitchState()).symbol,fake.c.symbol);
    });
  }

  it('runs a full monitor transaction, defers a lost study read and restores the original view once',async()=>{
    const original = {symbol:fake.c.symbol,resolution:fake.c.resolution,latest:123,axes:[],
      range:{from:1,to:123},spacing:1,offset:0};
    const readings=[];
    let restored=0, dropped=false;
    fake.drop=expr=>{
      if (!dropped && expr.includes('function inspectChart(')) return dropped=true;
      return false;
    };
    fake.stub=expr=>{
      if (expr.includes('document.visibilityState') || expr.startsWith('[...document.querySelectorAll')) return false;
      if (expr.includes('requestAnimationFrame')) return true;
      if (expr.includes('function view(')) {
        if (expr.includes('...["restore"')) restored++;
        return original;
      }
      if (expr.includes('function inspectChart(')) {
        return {symbol:fake.c.symbol,resolution:fake.c.resolution,legend_resolution:fake.c.resolution,
          ready:true,title_matches:true,last_bar_time:100,latest_visible:true};
      }
      if (expr.includes('function renderedSignals(')) {
        readings.push([fake.c.symbol,fake.c.resolution]);
        return [{time:100,closeTime:200,signals:['超卖'],confirmed:true}];
      }
    };
    const symbols=['BINANCE:BTCUSDT.P','BINANCE:ETHUSDT.P'];
    const data=await monitor({symbols,timeframes:['4H'],timeout_ms:1000});
    assert.equal(data.success,true,JSON.stringify(data));
    assert.equal(data.checked,2);
    assert.equal(data.hits.length,2);
    assert.deepEqual(data.attempts.map(a=>[a.symbol,a.status]),[
      [symbols[0],'timeout'],[symbols[1],'ok'],[symbols[0],'ok']]);
    assert.equal(data.attempts[0].stage,'studies');
    assert.equal(data.attempts[0].recovery,'ready');
    assert.deepEqual(readings,[symbols[1],symbols[1],symbols[0],symbols[0]].map(s=>[s,'240']));
    assert.equal(restored,1);
    assert.deepEqual([fake.c.symbol,fake.c.resolution],[original.symbol,original.resolution]);
  });

});
