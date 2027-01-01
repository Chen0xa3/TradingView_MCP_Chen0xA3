import { setTimeout as sleep } from 'node:timers/promises';
import { bounded, check, clock, clockFault } from './deadline.js';
import { readSwitchState } from './wait.js';
import { checkTarget } from './look.js';

// A lost read reply does not itself mutate the page. For a pending mutation,
// first require its acknowledgement, then verify the same switch has settled
// and two fresh samples agree on a loaded chart or a terminal series failure.
export async function recoverChart(scope, read = readSwitchState, timeout = 3000) {
  try {
    return await bounded(timeout,async()=>{
      if (scope.pending && !scope.readOnly) await scope.pending;
      let previous;
      while (true) {
        check();
        const state = await read(null,scope.switchId);
        const idle = state.loaded || (state.idle && state.failed);
        const safe = idle && !state.pending_switch && (!scope.switchId || state.settled);
        const key = safe && state.symbol && state.resolution && JSON.stringify([state.symbol,state.resolution,state.loaded,state.failed]);
        if (key && key===previous) return true;
        previous = key;
        await sleep(100);
      }
    });
  } catch { return false; }
}

function transient(error) {
  if (error.code==='invalid_symbol' || /denied|permission|unauthorized|forbidden|refused|not entitled|login|sign in/i.test(error.message))
    return false;
  return ['READ_TIMEOUT','timeout','not_switched'].includes(error.code) ||
    /Timed out|Previous chart switch still pending|Chart changed|Chart moved|Marker|Plot unavailable|Band line|Signals changing|Latest band|Previous band|Legend|Studies not ready|Study not aligned|Chart did not repaint|No loaded bars/.test(error.message);
}

export async function attempt(job, read, timeout, signal, recover = recoverChart) {
  const {symbol,timeframe} = job;
  const scope = {signal,attempt:true};
  const log = {symbol,timeframe,attempt:job.log.length+1,started_at:Date.now()};
  job.log.push(log);
  try {
    const result = await bounded(timeout,()=>read(symbol,timeframe,timeout),scope);
    checkTarget(result,symbol,timeframe);
    job.result = result;
    log.status = 'ok';
  } catch (error) {
    error = error instanceof Error ? error : Error('Read failed');
    job.error = error;
    const timedOut = error.code==='READ_TIMEOUT' || error.code==='timeout' || /^Timed out/.test(error.message);
    log.status = signal?.aborted ? 'cancelled' : timedOut ? 'timeout' : 'failed';
    if (error.code==='CLOCK_DISCONTINUITY') {
      job.unsafe = true;
      log.status = 'interrupted';
      log.drift_ms = error.drift_ms;
    } else if (scope.browser) {
      const start = clock();
      job.unsafe = !await recover(scope);
      log.recovery = job.unsafe ? 'unsafe' : 'ready';
      log.recovery_ms = Math.round(clock()-start);
    }
    if (signal?.aborted) {
      const cancelled = new Error('Scan cancelled',{cause:signal.reason});
      cancelled.unsafe = job.unsafe;
      throw cancelled;
    }
    job.retry = !job.unsafe && log.attempt===1 && transient(error);
  } finally {
    Object.assign(log,{elapsed_ms:scope.ms,wall_ms:scope.wall_ms,stage:scope.stage,stages_ms:scope.times,actual:scope.actual});
  }
}

export async function readBatch({symbols,timeframes,signal,timeout_ms=25000,retry=true},read,recover) {
  if (!Number.isFinite(timeout_ms) || timeout_ms<=0 || timeout_ms>2147483647)
    throw Error('Invalid read deadline');
  const jobs = [];
  for (const timeframe of new Set(timeframes)) {
    for (const symbol of new Set(symbols)) jobs.push({symbol,timeframe,log:[]});
  }
  const queue = [...jobs], attempts = [];
  let unsafe = false;
  for (const job of queue) {
    signal?.throwIfAborted();
    await attempt(job,read,timeout_ms,signal,recover);
    attempts.push(job.log.at(-1));
    if (job.unsafe || clockFault()) { unsafe=true; break; }
    if (retry && !job.result && job.retry) queue.push(job);
  }
  const results = [], failures = [];
  for (const {symbol,timeframe,log,result,error} of jobs) {
    if (result) results.push(result);
    else failures.push({symbol,timeframe,error:error?.message || 'Skipped: chart state unsafe',
      stage:log.at(-1)?.stage ?? 'skipped',attempts:log.length});
  }
  return {results,failures,attempts,unsafe};
}
