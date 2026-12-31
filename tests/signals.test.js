import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { brief, renderedSignals, summarize, scanSignals } from '../src/signals.js';

function fixture({value = -40, previous = -39.9, close = 1100, style = 'transparent', missing = false, mismatch = false} = {}) {
  const color = 'rgba(66,189,168,1)';
  const items = [9,10].map(index => {
    const fill = index === 9 ? color : style;
    return { timePointIndex:index, price:5, y:1, style:{color:fill,textColor:fill} };
  });
  const sources = ['trend','band'].map(description => ({
    metaInfo: () => ({description, styles:{plot_0:{title:'顺势多'}}}),
    status: () => ({type:2}), isVisible: () => true,
    _data: {_items:[{value:[960, 14, 33]}]},
    _paneViews: [{_plotName:'plot_0', _items:missing ? [] : items}],
  }));
  const collection = (key, values) => new Map([[key,new Map([[false,{
    _primitivesDataById:new Map(values.map((v,i) => [i,v])),
  }]])]]);
  sources[1]._graphics = {
    _indexes:[-2000000, 7, 9, 10],
    _primitivesCollection:{
      dwglabels:collection('labels', [{x:1,t:'空'},{x:2,t:'多1'},{x:3,t:String(Math.round(value)),y:value}]),
      dwgpolylines:collection('polylines',[{points:[
        {x:2,y:previous},{x:3,y:previous},{x:3,y:mismatch ? 0 : value},
      ]}]),
    },
  };
  const series = {
    barCloseTime: () => close,
    bars: () => ({ lastIndex:()=>10, valueAt:i=>[960-(10-i)*60,6,7,5,6] }),
  };
  const model = {
    mainSeries:()=>series, dataSources:()=>sources,
    timeScale:()=>({visibleBarsStrictRange:()=>({contains:()=>true})}),
  };
  const c = {symbol:()=>'X',resolution:()=>'60',_chartWidget:{model:()=>model}};
  const frame = {symbol:'X',resolution:'60',last_bar_time:960,latest_visible:true,studies:[{name:'trend'},{name:'band'}]};
  return structuredClone(vm.runInNewContext('('+renderedSignals+')(frame, ["顺势多"], [])',{
    window:{TradingViewApi:{_activeChartWidgetWV:{value:()=>c}}}, Date:{now:()=>1000000},frame,
  }));
}

test('closed and open candles remain distinct despite compressed label indexes', () => {
  const [open,closed] = fixture();
  assert.deepEqual(open.signals,['超卖']);
  assert.equal(open.confirmed,false);
  assert.deepEqual(closed.signals,['顺势多','底背离']);
  assert.equal(closed.confirmed,true);
  assert.equal(closed.value,-39.9);
});
test('thresholds use drawn line, not rounded label or shape slot', () => {
  assert.deepEqual(fixture({value:39.99})[0].signals,[]);
  assert.deepEqual(fixture({value:40})[0].signals,['超买']);
  assert.deepEqual(fixture({value:-39.99})[0].signals,[]);
  assert.deepEqual(fixture({value:-50,previous:-50})[1].signals,['顺势多','底背离','超卖']);
});
test('closed market uses latest candle only', () => {
  const rows=fixture({close:999});
  assert.equal(rows.length,1);
  assert.equal(rows[0].confirmed,true);
});
test('unreadable markers and conflicting values fail closed', () => {
  for (const arg of [{style:'unexpected'},{missing:true},{mismatch:true}]) assert.throws(()=>fixture(arg));
});
const result = (symbol,timeframe,signals,confirmed=true) => ({
  symbol,timeframe,resolution:timeframe,rows:[{time:900,signals,confirmed}],
});
test('prioritize same direction stacks, never mix periods across confirmation states', () => {
  const hits=summarize([
    result('A','1H',['超卖','顺势空']),
    result('A','4H',['超卖'],false),
    result('B','1H',['顺势多','超卖']),
    result('C','4H',['超买']),
    result('C','1H',['超买']),
  ]);
  assert.equal(hits[0].symbol,'B');
  assert.ok(hits.filter(x=>x.symbol==='A').every(x=>!x.stacked&&!x.aligned));
  assert.ok(hits.filter(x=>x.symbol==='C').every(x=>x.aligned));
  assert.match(brief({hits,failures:[]}),/盘中未确认/);
  assert.match(brief({hits,failures:[]}),/\*\*C\*\*　1H＋4H 超买/);
});
test('retry unstable frames, skip wrong chart, keep failures and silence distinct', async () => {
  let attempts=0;
  const r=await scanSignals({symbols:['A','B','C'],timeframes:['4H']},async (s,t)=>{
    if (!attempts++) throw Error('Chart changed');
    return result(s==='B'?'WRONG':s,t,s==='C'?['顺势多']:[]);
  });
  assert.equal(attempts,4);
  assert.equal(r.checked,2);
  assert.equal(r.failures.length,1);
  assert.match(brief(r),/B 4H｜读取失败/);
  assert.equal(brief({hits:[],failures:[]}),'无信号');
});

test('latest bar records an absolute close even without a hit and only corrects last-second timestamps once', async () => {
  const rows=fixture({close:1019,value:0});
  assert.equal(rows[0].closeTime,1020);
  assert.equal(rows[1].closeTime,undefined);
  assert.equal(fixture({close:1020})[0].closeTime,1020);
  const result=await scanSignals({symbols:['X'],timeframes:['1H']},async () =>
    ({symbol:'X',timeframe:'1H',resolution:'60',rows:[rows[0]]}));
  assert.deepEqual(result.hits,[]);
  assert.deepEqual(result.candles,[{symbol:'X',timeframe:'1H',open_time:960,close_time:1020,confirmed:false}]);
});

function report(results, failures = [], candles = []) {
  const hits = summarize(results);
  const saved = structuredClone(hits);
  const text = brief({hits, failures, candles});
  assert.deepEqual(hits, saved);
  return text.replaceAll('  \n', '\n');
}

test('one brief for all three periods, grouped by complete signal pattern and confirmation', () => {
  const btc = 'OKX:BTCUSDT.P', eth = 'BINANCE:ETHUSDT.P';
  assert.equal(report([
    result('HYPE','1H',['顶背离','超买']),
    result('MSFT','1H',['顺势多']),
    ...['MU','NVDA','SPCX','META','NFLX','INTC'].map(s => result(s,'1H',['超卖'])),
    ...[btc,eth,'ZEC'].map(s => result(s,'1H',['超买'])),
    ...[btc,eth].map(s => result(s,'4H',['回调','超买'])),
    result('MU','4H',['超卖']),
    ...['SOL','BNB'].map(s => result(s,'4H',['回调'])),
    result('ZEC','4H',['超买']),
    result('AAPL','D',['超买']),
    ...[btc,eth,'ZEC'].flatMap(s => ['4H','1H'].map(t => result(s,t,['超买'],false))),
    result('ZEC','D',['超买'],false),
    result('HYPE','1H',['超买'],false),
  ]), [
    '📡 **全市场扫盘**','',
    '**🔥 重点信号 · 已收盘**','',
    '🔴 **HYPE**　1H 顶背离＋超买',
    '🔴 **BTC · ETH**　4H 回调＋超买｜1H 超买','',
    '**📌 多周期信号 · 已收盘**','',
    '🔴 **ZEC**　1H＋4H 超买',
    '🟢 **MU**　1H＋4H 超卖','',
    '**✅ 单周期信号 · 已收盘**','',
    '🟢 1H 顺势多｜MSFT',
    '🟢 1H 超卖｜NVDA · SPCX · META · NFLX · INTC',
    '🔴 4H 回调｜SOL · BNB',
    '🔴 1D 超买｜AAPL','',
    '**⚠️ 盘中未确认**','',
    '🔴 1H＋4H＋1D 超买｜ZEC',
    '🔴 1H＋4H 超买｜BTC · ETH',
    '🔴 1H 超买｜HYPE',
  ].join('\n'));
});

test('opposing signals stay separate and open stacks never appear as confirmed', () => {
  assert.equal(report([
    result('X','1H',['顺势多','超买']),
    result('X','4H',['超卖'],false),
    result('X','D',['超卖'],false),
    result('Y','4H',['顶背离','超买'],false),
  ]), [
    '📡 **全市场扫盘**','',
    '**✅ 单周期信号 · 已收盘**','',
    '🟢 1H 顺势多｜X',
    '🔴 1H 超买｜X','',
    '**⚠️ 盘中未确认**','',
    '🟢 4H＋1D 超卖｜X',
    '🔴 4H 顶背离＋超买｜Y',
  ].join('\n'));
});

test('preserve full identity for colliding spot, perpetual and quiet feeds', () => {
  const spot = 'BINANCE:BTCUSDT', perp = 'BINANCE:BTCUSDT.P';
  assert.equal(report([
    result(spot,'1H',['超买']),
    result(perp,'4H',['超买']),
  ]), '📡 **全市场扫盘**\n\n**✅ 单周期信号 · 已收盘**\n\n🔴 1H 超买｜BINANCE:BTCUSDT\n🔴 4H 超买｜BINANCE:BTCUSDT.P');
  assert.equal(report([result(perp,'1H',['超卖'])],[],[{symbol:'OKX:BTCUSDT.P'}]),
    '📡 **全市场扫盘**\n\n**✅ 单周期信号 · 已收盘**\n\n🟢 1H 超卖｜BINANCE:BTCUSDT.P');
  assert.equal(report([result('A:XYZ','1H',['超卖'])],[{symbol:'B:XYZ',timeframe:'D'}]),
    '📡 **全市场扫盘**\n\n**✅ 单周期信号 · 已收盘**\n\n🟢 1H 超卖｜A:XYZ\n\n**⚠️ 读取失败**\n\n- B:XYZ 1D｜读取失败');
});

test('a single-candle stack takes priority over three aligned periods', () => {
  assert.equal(report([
    result('OANDA:XAUUSD','1H',['顶背离','超买']),
    ...['D','4H','1H'].map(t => result('X:AAA',t,['超买'])),
  ]), '📡 **全市场扫盘**\n\n**🔥 重点信号 · 已收盘**\n\n🔴 **XAUUSD**　1H 顶背离＋超买\n\n**📌 多周期信号 · 已收盘**\n\n🔴 **AAA**　1H＋4H＋1D 超买');
});
