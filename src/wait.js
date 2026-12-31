/**
 * Chart switching: start a symbol/timeframe change, then confirm it from the
 * chart's own state (never from the legend text).
 */
import { check, context } from './deadline.js';
import { evaluate } from './connection.js';

const DEFAULT_TIMEOUT = 15000;
const POLL_INTERVAL = 50;
// The chart's own call normally settles once the series has loaded. If it never
// settles, accept an exact match that has stayed loaded for this long.
const UNSETTLED_GRACE = 1000;
// After the call settles, how long a wrong symbol/timeframe may persist.
const MISMATCH_GRACE = 1000;
// Consecutive failed reads needed, so a leftover error is not blamed on the new symbol.
const FAILED_READS = 3;

const CHART_API = 'window.TradingViewApi._activeChartWidgetWV.value()';
const SWITCH_SLOT = 'window.__tvMcpSwitch';

// BATS (Cboe) is the feed TradingView substitutes for US listings.
const US_FEEDS = new Set(['BATS', 'CBOE']);
const US_EXCHANGES = new Set(['NASDAQ', 'NYSE', 'AMEX', 'ARCA', 'NYSEARCA', 'BATS', 'CBOE']);

function splitSymbol(symbol) {
  const s = String(symbol ?? '').trim().toUpperCase();
  const i = s.indexOf(':');
  return i < 0 ? { exchange: '', ticker: s } : { exchange: s.slice(0, i), ticker: s.slice(i + 1) };
}

/**
 * Compare the requested symbol with what the chart reports.
 * Returns 'exact', 'alias' (same instrument, rewritten or omitted prefix) or null.
 * The ticker must always be identical, so BTCUSDT never matches BTCUSDT.P.
 */
export function matchSymbol(requested, state) {
  if (!requested || !state?.symbol) return null;
  const want = splitSymbol(requested);
  const actual = splitSymbol(state.symbol);
  if (want.exchange === actual.exchange && want.ticker === actual.ticker) return 'exact';
  if (state.same_as_resolved) return 'exact';
  if (want.ticker !== actual.ticker) return null;
  if (!want.exchange) return 'alias';
  const listed = String(state.listed_exchange ?? '').toUpperCase();
  if (listed && want.exchange === listed) return 'alias';
  const usRewrite = US_EXCHANGES.has(want.exchange) && US_EXCHANGES.has(actual.exchange)
    && (US_FEEDS.has(want.exchange) || US_FEEDS.has(actual.exchange));
  // A known listing on another US exchange means it is not the instrument asked for.
  if (usRewrite && (US_FEEDS.has(want.exchange) || !listed)) return 'alias';
  return null;
}

/** Canonical form used only for comparison: D = 1D, 1H = 60, 4H = 240. */
export function normalizeResolution(resolution) {
  const s = String(resolution ?? '').trim();
  const m = /^(\d*)([A-Za-z]*)$/.exec(s);
  if (!m || !s) return s;
  const n = m[1] === '' ? 1 : Number(m[1]);
  const unit = m[2] === 'm' ? 'm' : m[2].toUpperCase();
  if (unit === '') return String(n);
  if (unit === 'H') return String(n * 60);
  return `${n}${unit}`;
}

/** Read the active chart's real state. Raw symbol and resolution are never rewritten. */
export async function readSwitchState(requestedSymbol = null, switchId = null) {
  const state = await evaluate(`
    (function() {
      function unwrap(v) { return v && typeof v === 'object' && typeof v.value === 'function' ? v.value() : v; }
      var chart = ${CHART_API};
      var series = chart._chartWidget.model().mainSeries();
      var info = series.symbolInfo();
      var bars = series.bars();
      var requested = ${JSON.stringify(requestedSymbol)};
      var slot = ${SWITCH_SLOT};
      var mine = slot && slot.id === ${JSON.stringify(switchId)} ? slot : null;
      return {
        symbol: chart.symbol(),
        resolution: chart.resolution(),
        listed_exchange: info ? info.listed_exchange || null : null,
        same_as_resolved: !!(requested && info && series.symbolSameAsResolved(requested)),
        loaded: !!info && !unwrap(series.symbolResolvingActive()) && series.isCompleted() === true
          && !series.isLoading() && !series.isFailed() && bars.size() > 0,
        idle: !unwrap(series.symbolResolvingActive()) && !series.isLoading(),
        failed: series.isFailed(),
        invalid_symbol: series.isSymbolInvalid(),
        series_error: series.seriesErrorMessage() || null,
        pending_switch: !!(slot && !slot.settled),
        settled: !!(mine && mine.settled),
        refused: !!(mine && mine.settled && mine.result === false),
        call_error: mine ? mine.error : null,
      };
    })()
  `,{},true);
  const scope = context();
  if (scope) scope.actual = {symbol:state.symbol,resolution:state.resolution};
  return state;
}

let switchCounter = 0;

/** Start a change on the active chart without waiting for it. Returns an id for waitForChartReady. */
export async function startSwitch(method, value) {
  if (method !== 'setSymbol' && method !== 'setResolution') throw new Error(`Unsupported switch: ${method}`);
  const id = `${process.pid}-${Date.now()}-${++switchCounter}`;
  const scope = context();
  if (scope) scope.switchId = id;
  await evaluate(`
    (function() {
      var slot = ${SWITCH_SLOT} = { id: ${JSON.stringify(id)}, settled: false, result: null, error: null };
      function done(result, error) { slot.settled = true; slot.result = result; slot.error = error; }
      try {
        Promise.resolve(${CHART_API}.${method}(${JSON.stringify(String(value))}, {})).then(
          function(r) { done(r === false ? false : true, null); },
          function(e) { done(false, String(e && e.message || e)); }
        );
      } catch (e) { done(false, String(e && e.message || e)); }
    })()
  `);
  return id;
}

/**
 * Wait until the chart really shows the expected symbol/timeframe with bars loaded.
 * Returns as soon as that is confirmed, or as soon as failure is certain:
 * { ready, reason, error, symbol, resolution, elapsed_ms } with the chart's raw values.
 */
export async function waitForChartReady(expectedSymbol = null, expectedTf = null, {
  switchId = null,
  timeout = DEFAULT_TIMEOUT,
  read = readSwitchState,
  now = Date.now,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
} = {}) {
  const start = now();
  let state = null;
  let readError = null;
  let readySince = null;
  let mismatchSince = null;
  let failedReads = 0;

  const finish = (ready, reason, error) => ({
    ready, reason, error,
    symbol: state?.symbol ?? null,
    resolution: state?.resolution ?? null,
    elapsed_ms: now() - start,
  });

  while (true) {
    check();
    const scope = context();
    const remaining = timeout - (now()-start);
    if (remaining<=0) break;
    let timer;
    try {
      const expired = new Promise((_,reject)=>{
        timer = setTimeout(()=>reject(Error('Chart state did not respond')),remaining);
        if (scope) timer.unref();
      });
      state = await Promise.race([read(expectedSymbol,switchId),expired]);
      readError = null;
    } catch (err) {
      state = null;
      readError = err;
    } finally { clearTimeout(timer); }

    check();
    if (state && now()-start < timeout) {
      const settled = switchId === null || state.settled;
      const match = expectedSymbol ? matchSymbol(expectedSymbol, state) : 'exact';
      const tfOk = !expectedTf || normalizeResolution(expectedTf) === normalizeResolution(state.resolution);
      const onTarget = !!match && tfOk;
      const t = now();

      if (onTarget && state.loaded) {
        readySince ??= t;
        // An alias could still describe the previous chart, so it needs a settled call.
        if (settled || (match === 'exact' && t - readySince >= UNSETTLED_GRACE)) return finish(true, null, null);
      } else {
        readySince = null;
      }

      failedReads = onTarget && state.failed ? failedReads + 1 : 0;
      if (failedReads >= FAILED_READS) {
        return state.invalid_symbol
          ? finish(false, 'invalid_symbol', `Symbol not found: ${expectedSymbol ?? state.symbol}`)
          : finish(false, 'series_error', `Chart could not load data: ${state.series_error || 'unknown error'}`);
      }

      if (settled && !onTarget) {
        mismatchSince ??= t;
        if (t - mismatchSince >= MISMATCH_GRACE) {
          const why = state.call_error ? ` (${state.call_error})` : state.refused ? ' (refused by TradingView)' : '';
          return finish(false, 'not_switched', `Chart did not switch${why}`);
        }
      } else {
        mismatchSince = null;
      }
    }

    const left = timeout - (now()-start);
    if (left<=0) break;
    await sleep(Math.min(POLL_INTERVAL,left));
  }
  return finish(false, 'timeout', readError
    ? `Timed out after ${timeout}ms; chart state unreadable: ${readError.message}`
    : `Timed out after ${timeout}ms waiting for the chart to load`);
}

function switchResult(requested, wait) {
  const result = {
    success: wait.ready,
    ...requested,
    chart_ready: wait.ready,
    actual_symbol: wait.symbol,
    actual_resolution: wait.resolution,
    elapsed_ms: wait.elapsed_ms,
  };
  if (!wait.ready) {
    result.reason = wait.reason;
    result.error = `${wait.error}. Chart is on ${wait.symbol ?? 'unknown'} / ${wait.resolution ?? 'unknown'}`;
  }
  return result;
}

export async function setSymbol({ symbol }) {
  const switchId = await startSwitch('setSymbol', symbol);
  return switchResult({ symbol }, await waitForChartReady(symbol, null, { switchId }));
}

export async function setTimeframe({ timeframe }) {
  const switchId = await startSwitch('setResolution', timeframe);
  return switchResult({ timeframe }, await waitForChartReady(null, timeframe, { switchId }));
}
