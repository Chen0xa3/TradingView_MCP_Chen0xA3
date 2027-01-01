import { setTimeout as sleep } from 'node:timers/promises';
import { claim } from './guard.js';
import { bounded, check, command, phase, cleanupFocus } from './deadline.js';
import { evaluate, getClient, port, pinChart, disconnect } from './connection.js';
import { matchSymbol, normalizeResolution, readSwitchState, waitForChartReady, setSymbol, setTimeframe } from './wait.js';

// Serialized into the chart page. Only inspect already rendered study outputs.
// Shape slots in this build can contain unrelated integers even when no signal fires.
export function inspectChart(region) {
  const chart = window.TradingViewApi._activeChartWidgetWV.value();
  const widget = chart._chartWidget;
  const model = widget.model();
  const series = model.mainSeries();
  const bars = series.bars();
  const last = bars.lastIndex();
  const time = bars.valueAt(last)?.[0];
  const panes = widget.paneWidgets();
  const studies = {};
  const elements = {};
  let band;
  for (const [key, title] of [['trend', '趋势过滤器'], ['band', '波段过滤器']]) {
    const name = title + ' | 百万Eric | 1012';
    const sources = model.dataSources().filter(d =>
      d.metaInfo?.().description === name && d.isVisible());
    if (sources.length !== 1) throw Error('Expected one visible ' + name);
    const source = sources[0];
    const pane = panes.find(x => x.state().dataSources().includes(source));
    if (!pane) throw Error('Pane unavailable: ' + name);
    elements[key] = pane.getElement();
    const rows = source._data?._items;
    const row = rows?.at(-1);
    studies[key] = {
      name, status: source.status()?.type ?? null, items: rows?.length ?? 0,
      aligned: !!row && row.index === last && row.value?.[0] === time,
    };
    if (key === 'band') band = source;
  }

  const main = elements.trend.getBoundingClientRect();
  const lower = elements.band.getBoundingClientRect();
  if (main.height < 60 || lower.height < 60 || main.bottom > lower.top + 1 ||
      Math.abs(main.left - lower.left) > 1 || Math.abs(main.right - lower.right) > 1)
    throw Error('Show the main chart and lower band pane together');
  const top = region === 'band' ? lower.top : main.top;
  const bottom = region === 'main' ? main.bottom : lower.bottom;
  if (main.left < 0 || top < 0 || main.right > innerWidth || bottom > innerHeight || main.width < 200)
    throw Error('Chart is clipped or too small');
  if ([...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].some(e => e.clientHeight))
    throw Error('Close the dialog covering TradingView');
  const clip = { x: main.left, y: top, width: main.width, height: bottom - top, scale: 1 };
  const ready = !!time && series.isCompleted() && !series.isLoading() && !series.isFailed()
    && Object.values(studies).every(x => x.status === 2 && x.aligned);
  const visible = model.timeScale().visibleBarsStrictRange();
  const inView = visible?.contains(last) ?? false;
  const header = elements.trend.innerText.split('\n').slice(0, 4);
  const info = series.symbolInfo();
  const titles = [info?.description, info?.short_description, info?.local_description, info?.name, chart.symbol()].filter(Boolean);
  // English legend names can also differ from all three metadata descriptions.
  const aliases = {
    'OANDA:XAUUSD': 'Gold Spot / U.S. Dollar',
    'BATS:AAPL': 'Apple Inc',
    'BATS:MSFT': 'Microsoft Corp.',
    'BATS:GOOGL': 'Alphabet Inc (Google) Class A',
  };
  if (Object.hasOwn(aliases, chart.symbol())) titles.push(aliases[chart.symbol()]);
  const titleIndex = header.findIndex(line => titles.includes(line));
  const title_matches = titleIndex >= 0;
  const legend_resolution = title_matches ? header[titleIndex + 1] : null;
  const labels = [];
  const graphics = band._graphics;
  const collection = graphics?._primitivesCollection?.dwglabels?.get('labels')?.get(false)?._primitivesDataById;
  const readable = !!(collection && graphics._indexes);
  if (readable && inView) {
    for (const label of collection.values()) {
      const index = graphics._indexes[label.x];
      const text = String(label.t ?? '').trim();
      if (!Number.isInteger(index) || index > last || !visible.contains(index)) continue;
      if (!/^[多空][1-3]?$/.test(text) && !(index === last && /^-?\d+(\.\d+)?$/.test(text))) continue;
      const barTime = bars.valueAt(index)?.[0];
      if (barTime) labels.push({ text, bars_ago: last - index, time: barTime });
    }
  }
  return {
    symbol: chart.symbol(), resolution: chart.resolution(), last_bar_time: time,
    studies, ready, header, title_matches, legend_resolution, clip, latest_visible: inView,
    crosshair: Number.isFinite(model.crosshairSource().index),
    band_labels: readable ? labels.sort((a, b) => a.bars_ago - b.bars_ago).slice(0, 6) : null,
  };
}

// Preserve bar spacing and right margin as well as manual price ranges (including log scales).
function view(action, value) {
  const chart = window.TradingViewApi._activeChartWidgetWV.value();
  const widget = chart._chartWidget;
  const model = widget.model();
  const ts = model.timeScale();
  const scales = widget.paneWidgets().map(p => p.state().defaultPriceScale());
  if (action === 'save') {
    return {
      symbol: chart.symbol(), resolution: chart.resolution(),
      spacing: ts.barSpacing(), offset: ts.rightOffset(), range: chart.getVisibleBarsRange(),
      latest: model.mainSeries().bars().valueAt(model.mainSeries().bars().lastIndex())?.[0],
      axes: scales.map(p => {
        const r = p.priceRange();
        return { auto: p.isAutoScale(), min: r.minValue(), max: r.maxValue() };
      }),
    };
  }
  if (action === 'fit') {
    ts.setBarSpacing(ts.width() / (value + 8));
    ts.setRightOffset(8);
    for (const p of scales) p.setMode({ autoScale: true });
  } else if (action === 'restore') {
    if (chart.symbol() !== value.symbol || chart.resolution() !== value.resolution ||
        scales.length !== value.axes.length) throw Error('Original chart changed');
    ts.setBarSpacing(value.spacing);
    ts.setRightOffset(value.offset);
    scales.forEach((p, i) => {
      const axis = value.axes[i];
      p.setMode({ autoScale: axis.auto });
      if (!axis.auto) {
        const range = p.priceRange().clone();
        range.setMinValue(axis.min);
        range.setMaxValue(axis.max);
        p.setPriceRange(range);
      }
    });
  }
  model.model().clearCurrentPosition();
  model.model().fullUpdate();
}

const inPage = (fn, ...args) => evaluate('(' + fn.toString() + ')(...' + JSON.stringify(args) + ')',
  {}, fn===inspectChart || (fn===view && args[0]==='save'));

export async function repaint() {
  const ok = await evaluate(`new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), 2500);
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => {
      clearTimeout(timer); resolve(true);
    })));
  })`, { awaitPromise: true }, true);
  if (!ok) throw Error('Chart did not repaint. Bring TradingView to the foreground.');
}

export function checkTarget(state, symbol, timeframe) {
  if (!matchSymbol(symbol, state) || normalizeResolution(state.resolution) !== normalizeResolution(timeframe))
    throw Error('Wrong chart: ' + state.symbol + ' / ' + state.resolution);
}

export async function waitStudies(read, timeout, pause = sleep, now = Date.now) {
  const start = now();
  while (true) {
    const state = await read();
    if (state.ready) return state;
    if (now() - start >= timeout) throw Error('Studies not ready: ' + JSON.stringify(state.studies));
    await pause(120);
  }
}

export function checkFrame(before, after = before) {
  for (const frame of [before, after]) {
    if (!frame.title_matches || normalizeResolution(frame.legend_resolution) !== normalizeResolution(frame.resolution))
      throw Error('Legend does not confirm chart symbol and timeframe ' + JSON.stringify(frame.header));
  }
  const identity = s => [s.symbol, s.resolution, s.last_bar_time, s.clip, s.latest_visible];
  if (!before.ready || !after.ready || before.crosshair || after.crosshair ||
      JSON.stringify(identity(before)) !== JSON.stringify(identity(after)))
    throw Error('Chart changed or crosshair present during capture. Retry.');
}

async function switchTo(symbol, resolution) {
  const state = await readSwitchState();
  if (state.pending_switch) throw Error('Previous chart switch still pending');
  if (state.symbol !== symbol || !state.loaded) {
    phase('symbol');
    const result = await setSymbol({ symbol });
    if (!result.success) throw Object.assign(Error(result.error),{code:result.reason});
  }
  const current = await readSwitchState();
  if (current.pending_switch) throw Error('Previous chart switch still pending');
  if (normalizeResolution(current.resolution) !== normalizeResolution(resolution)) {
    phase('timeframe');
    const result = await setTimeframe({ timeframe: normalizeResolution(resolution) });
    if (!result.success) throw Object.assign(Error(result.error),{code:result.reason});
  }
  const actual = await readSwitchState();
  if (actual.pending_switch) throw Error('Previous chart switch still pending');
  checkTarget(actual, symbol, resolution);
  if (!actual.loaded) throw Error('No loaded bars');
  return actual;
}

async function restore(saved) {
  await switchTo(saved.symbol, saved.resolution);
  await inPage(view, 'restore', saved);
  await repaint();
  const ready = await waitForChartReady(saved.symbol, saved.resolution);
  if (!ready.ready) throw Error(ready.error);
  await repaint();
  const actual = await inPage(view, 'save');
  // A live chart can advance one candle during the request.
  if (actual.latest === saved.latest && (actual.range.to !== saved.range.to || actual.range.from !== saved.range.from))
    throw Error('Visible time range changed');
  const close = (a, b) => Math.abs(a - b) < 1e-6;
  if (!close(actual.spacing, saved.spacing) || !close(actual.offset, saved.offset) ||
      saved.axes.some(({ auto, min, max }, i) => auto !== actual.axes[i].auto ||
        (!auto && (!close(min, actual.axes[i].min) || !close(max, actual.axes[i].max)))))
    throw Error('Original chart scale could not be verified');
  return actual.range;
}

let busy = false;
export async function withChart(temporary, run) {
  if (busy) throw Error('Another chart operation is running. Run sequentially.');
  const release = claim('chart-' + port());
  busy = true;
  let client, emulate, saved, result, failure;
  try {
    const {original,background} = await bounded(25000, async()=>{
      const current = await getClient();
      check();
      pinChart(true);
      client = current;
      const background = await evaluate('document.visibilityState !== "visible"');
      // Keep animation frames running even if the user changes apps mid-capture.
      await command(()=>client.Emulation.setFocusEmulationEnabled({ enabled: true }));
      emulate = true;
      await repaint();
      if (!(await waitForChartReady()).ready) throw Error('Start on a valid, loaded chart');
      if (await evaluate(`[...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].some(e => e.clientHeight)`))
        throw Error('Close the dialog covering TradingView');
      const original = await inPage(view, 'save');
      return {original,background};
    });
    if (temporary) saved = original;
    result = await run({ client, original, background });
  } catch (err) {
    failure = err;
  } finally {
    try {
      if (saved && !result?.unsafe && !failure?.unsafe) {
        const range = await bounded(25000,()=>restore(saved));
        if (result?.metadata) result.metadata.restored_range = range;
      }
    } catch (err) {
      if (result?.failures) {
        result.success = false;
        result.restore = {ok:false,error:'Restore failed: '+err.message};
      } else failure = Error((failure ? failure.message + '. ' : '') + 'Restore failed: ' + err.message);
    } finally {
      try {
        if (emulate) await cleanupFocus(()=>client.Emulation.setFocusEmulationEnabled({enabled:false}));
      } catch {
        if (result?.failures) {
          result.success = false;
          result.restore ??= {ok:false,error:'Focus cleanup failed'};
        } else failure ??= Error('Focus cleanup failed');
      } finally {
        pinChart(false);
        if (failure || result?.unsafe || result?.restore?.ok===false || result?.attempts?.some(a=>a.status==='timeout')) await disconnect();
        busy = false;
        release();
      }
    }
  }
  if (failure) throw failure;
  return result;
}

export async function prepareChart(symbol, resolution, bars, region, timeout) {
  phase('chart');
  const target = await switchTo(symbol, resolution);
  phase('studies');
  const read = async () => {
    const state = await inPage(inspectChart, region);
    checkTarget(state, target.symbol, target.resolution);
    return state;
  };
  await waitStudies(read, timeout);
  phase('layout');
  await inPage(view, bars ? 'fit' : 'clear', bars);
  await repaint();
  // A zoom can restore the cursor on a later paint. Clear it before the first
  // sample only. A cursor that appears during capture still invalidates it.
  let first = true;
  return async () => {
    const frame = await read();
    const clear = first && frame.crosshair;
    first = false;
    if (!clear) return frame;
    const client = await getClient();
    await command(()=>client.Input.dispatchMouseEvent({ type: 'mouseMoved', x: 0, y: 0 }));
    await inPage(view, 'clear');
    await repaint();
    return read();
  };
}

export async function chartLook({ symbol, timeframe, bars, region = 'all', timeout_ms = 25000 } = {}) {
  return withChart(symbol || timeframe || bars, async ({ client, original, background }) => {
    const read = await prepareChart(symbol || original.symbol, timeframe || original.resolution, bars, region, timeout_ms);
    const before = await read();
    if (bars && !before.latest_visible) throw Error('Latest bar outside chart');
    checkFrame(before);
    const { data } = await client.Page.captureScreenshot({ format: 'png', clip: before.clip });
    checkFrame(before, await read());
    if (!data) throw Error('Empty screenshot');
    return { data, metadata: { success: true, ...before, region, background } };
  });
}
