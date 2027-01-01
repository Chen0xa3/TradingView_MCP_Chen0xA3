import { attempt, readBatch } from './batch.js';
import { context, phase, guardScan, clockFault } from './deadline.js';
import { recordScan } from './health.js';
import { evaluate } from './connection.js';
import { prepareChart, withChart, checkFrame, repaint } from './look.js';

const trend = ['顺势多', '顺势空', '回调', '反弹', '区间反弹', '区间回落', '潜在顶部', '潜在底部'];
const secondary = ['二级超买', '二级超卖'];

// This runs inside the chart. Read only the two studies' rendered markers,
// step line and labels. The numeric "shapes" slots are not signal flags.
export function renderedSignals(frame, names, levels) {
  const c = window.TradingViewApi._activeChartWidgetWV.value();
  const m = c._chartWidget.model();
  const s = m.mainSeries();
  const bars = s.bars();
  const last = bars.lastIndex();
  const close = s.barCloseTime();
  const now = Date.now() / 1000;
  if (frame.symbol !== c.symbol() || frame.resolution !== c.resolution() ||
      bars.valueAt(last)[0] !== frame.last_bar_time || !frame.latest_visible)
    throw Error('Chart moved');
  if (!Number.isFinite(close) || close <= frame.last_bar_time || frame.last_bar_time > now)
    throw Error('Bar time unavailable');
  const sources = Object.values(frame.studies).map(info => {
    const src = m.dataSources().find(x => x.metaInfo?.().description === info.name && x.isVisible());
    if (!src || src.status()?.type !== 2 || src._data._items.at(-1)?.value[0] !== frame.last_bar_time)
      throw Error('Study not aligned');
    return src;
  });
  const [main, band] = sources;
  // Some sessions report the last second of the bar as its close time.
  const closeTime = close + (close % 60 === 59 ? 1 : 0);
  const closed = now >= closeTime;
  const rows = Array.from({length: closed ? 1 : 2}, (_, ago) => {
    const index = last - ago;
    const bar = bars.valueAt(index);
    if (!bar || !m.timeScale().visibleBarsStrictRange().contains(index)) throw Error('Bar missing');
    return { index, time: bar[0], confirmed: ago > 0 || closed, signals: [], high: bar[2], low: bar[3] };
  });
  for (const [src, titles] of [[main, names], [band, levels]]) {
    const styles = src.metaInfo().styles;
    for (const title of titles) {
      const views = src._paneViews.filter(v => v._plotName && styles[v._plotName]?.title === title);
      if (views.length !== 1 || views[0]._dataInvalidated) throw Error('Plot unavailable: ' + title);
      for (const row of rows) {
        const item = views[0]._items.findLast(i => i.timePointIndex === row.index);
        if (!item?.style || !Number.isFinite(item.y)) throw Error('Marker missing: ' + title);
        if (src === main && item.price !== row.high && item.price !== row.low)
          throw Error('Marker not on target candle');
        const { color, textColor } = item.style;
        const visible = x => /^rgba\(\s*\d+,\s*\d+,\s*\d+,\s*1\)$/.test(x);
        if (color === 'transparent' && (src === band || textColor === 'transparent')) continue;
        if (!visible(color) || (src === main && !visible(textColor))) throw Error('Unknown marker style');
        row.signals.push(title);
      }
    }
  }
  const g = band._graphics;
  const labels = g._primitivesCollection.dwglabels.get('labels')?.get(false)?._primitivesDataById;
  const lines = g._primitivesCollection.dwgpolylines.get('polylines')?.get(false)?._primitivesDataById;
  if (!labels || !lines || !g._indexes) throw Error('Band graphics missing');
  const current = [];
  for (const label of labels.values()) {
    const index = g._indexes[label.x];
    const row = rows[last - index];
    if (!row) continue;
    const text = String(label.t).trim();
    if (/^[多空][1-3]?$/.test(text)) row.signals.push(text[0] === '多' ? '底背离' : '顶背离');
    if (index === last && /^-?\d+(\.\d+)?$/.test(text)) current.push(label);
  }
  if (current.length !== 1 || Math.abs(Number(current[0].t) - current[0].y) > 0.51)
    throw Error('Latest band label unavailable');
  // Horizontal segment ending at the latest x belongs to the previous candle.
  // Equal consecutive values can be represented by one long segment.
  const tails = [...lines.values()].filter(l => g._indexes[l.points.at(-1)?.x] === last &&
    l.points.at(-1).y === current[0].y);
  if (tails.length !== 1) throw Error('Band line not aligned');
  rows[0].value = current[0].y;
  if (rows.length > 1) {
    const points = tails[0].points;
    const edge = points.findLastIndex(v => g._indexes[v.x] < last);
    if (edge < 0 || g._indexes[points[edge].x] < -1000000 ||
        points[edge].y !== points[edge + 1]?.y) throw Error('Previous band step missing');
    rows[1].value = points[edge].y;
  }
  return rows.map(({ time, confirmed, signals, value }, i) => {
    if (!Number.isFinite(value)) throw Error('Band unreadable');
    if (value <= -40) signals.push('超卖');
    if (value >= 40) signals.push('超买');
    return {time, confirmed, signals: [...new Set(signals)], value, ...(i === 0 ? {closeTime} : {})};
  });
}

// Standalone consumers also get a bounded read. The batch owns the only
// retry queue, so a direct read does not secretly repeat a scan.
export async function readSignals(symbol, timeframe, timeout = 25000) {
  if (!context()?.attempt) {
    const job = {symbol,timeframe,log:[]};
    await attempt(job,readSignals,timeout);
    if (!job.result) throw Object.assign(job.error,{unsafe:job.unsafe,diagnostics:job.log[0]});
    return {...job.result,diagnostics:job.log[0]};
  }
  const read = await prepareChart(symbol, timeframe, 60, 'all', timeout);
  phase('verify');
  const before = await read();
  checkFrame(before);
  const take = () => evaluate('(' + renderedSignals.toString() + ')(...' +
    JSON.stringify([before, trend, secondary]) + ')',{},true);
  const first = await take();
  await repaint();
  const second = await take();
  checkFrame(before, await read());
  const signature = rows => JSON.stringify(rows.map(r => [r.time, r.closeTime, r.confirmed, r.signals]));
  if (signature(first) !== signature(second)) throw Error('Signals changing');
  return { symbol: before.symbol, resolution: before.resolution, timeframe, rows: second };
}

const directions = [
  ['超卖', '顺势多', '底背离', '二级超卖', '区间反弹', '反弹', '潜在底部'],
  ['超买', '顺势空', '顶背离', '二级超买', '区间回落', '回调', '潜在顶部'],
];

// Never combine a historical label with a new extreme or mix provisional and closed bars.
export function summarize(results) {
  const hits = [];
  for (const {symbol, timeframe, rows} of results) {
    for (const row of rows.slice(0, rows[0].confirmed ? 1 : 2)) {
      if (!row.signals.length) continue;
      const stacked = directions.some(group => group.filter(x => row.signals.includes(x)).length >= 2);
      hits.push({ symbol, timeframe, time: row.time, confirmed: row.confirmed, signals: row.signals, stacked });
    }
  }
  for (const hit of hits) {
    hit.aligned = hits.some(other => other.symbol === hit.symbol && other.timeframe !== hit.timeframe &&
      other.confirmed === hit.confirmed && directions.some(group =>
        group.some(x => hit.signals.includes(x)) && group.some(x => other.signals.includes(x))));
  }
  const rank = h => (h.stacked ? 4 : 0) + (h.aligned ? 2 : 0) + Number(h.confirmed);
  return hits.sort((a,b) => rank(b) - rank(a));
}

const periodOrder = ['1H', '4H', 'D'];
const periodLabel = period => period === 'D' ? '1D' : period;
const shortName = symbol => symbol.split(':').at(-1).replace(/^(.+)USDT(?:\.P)?$/, '$1');

// Shorten display names only. Even a quiet or failed feed can make a name ambiguous.
function labels(rows) {
  const owners = new Map();
  for (const {symbol} of rows) {
    const name = shortName(symbol);
    if (!owners.has(name)) owners.set(name, symbol);
    else if (owners.get(name) !== symbol) owners.set(name, null);
  }
  return symbol => owners.get(shortName(symbol)) ? shortName(symbol) : symbol;
}

// Compress matching periods, but never imply that a 4H signal also fired on 1H.
function describe(periods) {
  const parts = new Map();
  for (const period of periodOrder) {
    const signals = periods.get(period);
    if (!signals) continue;
    const key = [...signals].sort().join('＋');
    if (!parts.has(key)) parts.set(key, {text: signals.join('＋'), signalCount: signals.length, frames: []});
    parts.get(key).frames.push(periodLabel(period));
  }
  return [...parts.values()]
    .sort((a, b) => b.signalCount - a.signalCount)
    .map(({text, frames}) => frames.join('＋') + ' ' + text).join('｜');
}

export function brief({hits, failures, candles = [], restore, unsafe, interrupted, code}) {
  if (interrupted && code==='SLOT_EXPIRED') return '⚠️ 本轮已过期，信号已作废。';
  if (interrupted) return '⚠️ 系统时间跳变，本批已中止，信号已作废。请检查图表状态。';
  const label = labels([...candles, ...hits, ...failures]);
  const groups = new Map();
  for (const {symbol, confirmed, signals, timeframe} of hits) {
    for (const [side, direction] of directions.entries()) {
      const matches = signals.filter(signal => direction.includes(signal));
      if (!matches.length) continue;
      const key = JSON.stringify([symbol, confirmed, side]);
      if (!groups.has(key)) groups.set(key, {symbol, confirmed, side, periods: new Map()});
      groups.get(key).periods.set(timeframe, matches);
    }
  }

  const featured = new Map(), multiple = new Map(), single = new Map(), open = new Map();
  for (const {symbol, confirmed, side, periods} of groups.values()) {
    const stacked = [...periods.values()].some(signals => signals.length > 1);
    const target = !confirmed ? open : stacked ? featured : periods.size > 1 ? multiple : single;
    const text = describe(periods);
    if (!target.has(text)) {
      const first = periodOrder.findIndex(t => stacked ? periods.get(t)?.length > 1 : periods.has(t));
      target.set(text, {text, side, first, frames: periods.size, stacked, names: []});
    }
    target.get(text).names.push(label(symbol));
  }

  const sections = [];
  function add(title, lines) {
    if (lines.length) sections.push('**' + title + '**\n\n' + lines.join('  \n'));
  }
  function compact(rows, namesFirst = false) {
    const compare = (a, b) => {
      if (rows === featured) return a.first - b.first;
      if (rows === multiple) return b.frames - a.frames || b.side - a.side;
      return b.frames - a.frames || Number(b.stacked) - Number(a.stacked) ||
          a.first - b.first || a.side - b.side || b.text.includes('顺势') - a.text.includes('顺势');
    };
    return [...rows.values()].sort(compare).map(({side, text, names}) => {
      const list = names.join(' · ');
      return (side === 0 ? '🟢 ' : '🔴 ') + (namesFirst ? '**' + list + '**　' + text : text + '｜' + list);
    });
  }
  if (hits.length) sections.push('📡 **全市场扫盘**');
  add('🔥 重点信号 · 已收盘', compact(featured, true));
  add('📌 多周期信号 · 已收盘', compact(multiple, true));
  add('✅ 单周期信号 · 已收盘', compact(single));
  add('⚠️ 盘中未确认', compact(open));
  add('⚠️ 读取失败', failures.filter(f=>f.stage!=='skipped').map(f => '- ' + label(f.symbol) + ' ' + periodLabel(f.timeframe) + '｜读取失败'));
  add('⚠️ 未扫描', failures.filter(f=>f.stage==='skipped').map(f => '- ' + label(f.symbol) + ' ' + periodLabel(f.timeframe)));
  if (unsafe) sections.push('⚠️ 图表状态未确认，已停止切图。请检查当前图表。');
  else if (restore?.ok===false) sections.push('⚠️ 原图表恢复未确认，请检查。');
  return sections.join('\n\n') || '无信号';
}

// Never mix pre-suspension and post-resume data in a notification.
// Earlier reads remain visible in attempts, but are no longer actionable.
function guarded(options, run) {
  return guardScan(async () => {
    const start = Date.now();
    let result;
    try {
      result = await run();
    } catch (error) {
      if (options.signal?.aborted || !clockFault()) throw error;
    }
    const fault = clockFault();
    if (!fault) return result;
    const attempts = result?.attempts ?? [];
    const failures = [];
    for (const timeframe of new Set(options.timeframes)) {
      for (const symbol of new Set(options.symbols)) {
        const count = attempts.filter(a=>a.symbol===symbol && a.timeframe===timeframe).length;
        failures.push({symbol,timeframe,attempts:count,stage:count?'invalidated':'skipped',error:fault.message});
      }
    }
    return {success:false, checked:0, elapsed_ms:Math.max(0,Date.now()-start), hits:[], candles:[], failures, attempts,
      interrupted:true, code:fault.code, drift_ms:fault.drift_ms, unsafe:true,
      restore:{ok:false,error:'Chart state unverified after clock discontinuity'}};
  });
}

export function scanSignals(options, read = readSignals) {
  return guarded(options,()=>collect(options,read));
}

async function collect(options, read) {
  const start = Date.now();
  const {results,failures,attempts,unsafe} = await readBatch(options,read);
  const hits = summarize(results);
  // Latest visible bar only. Do not infer the previous close across session gaps.
  const candles = results.map(({symbol, timeframe, rows: [latest]}) => ({
    symbol, timeframe, open_time: latest.time, close_time: latest.closeTime, confirmed: latest.confirmed,
  }));
  return { success: failures.length === 0, checked: results.length, elapsed_ms: Date.now() - start, hits, failures, candles, attempts,
    ...(unsafe ? {unsafe:true,restore:{ok:false,error:'Chart state unsafe, restore skipped'}} : {}) };
}

export function monitor(options) {
  return recordScan(options, opts=>guarded(opts,()=>runMonitor(opts)), process.env.TV_HEALTH_FILE);
}

async function runMonitor(options) {
  const start = Date.now();
  const result = await withChart(true, () => collect(options,readSignals));
  return {...result, elapsed_ms: Date.now() - start};
}
