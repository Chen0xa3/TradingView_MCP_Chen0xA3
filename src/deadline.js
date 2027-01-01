import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

const storage = new AsyncLocalStorage();
export const context = () => storage.getStore();
export const clock = () => performance.now();

// A suspended VM can advance wall time without advancing the timer clock.
// Keep the same reference across setup, reads, recovery and restore. A large
// clock correction also makes time-sensitive signals untrustworthy.
const scans = new AsyncLocalStorage();
export function guardScan(run) {
  if (scans.getStore()) return run();
  return scans.run({wall:Date.now(), mono:clock()}, run);
}

// Disabling the focus override is cleanup only. It must remain possible
// even after the scan has been invalidated. Never use this for chart edits.
export const cleanupFocus = run => scans.exit(() => bounded(1500,run));

export function clockFault(reference = scans.getStore()) {
  if (!reference) return;
  if (reference.fault) return reference.fault;
  const drift = Math.round(Date.now() - reference.wall - (clock() - reference.mono));
  if (Math.abs(drift) >= 5000) {
    reference.fault = Object.assign(Error('Scan interrupted: system clock discontinuity'),
      {code:'CLOCK_DISCONTINUITY', drift_ms:drift, unsafe:true});
    return reference.fault;
  }
}

export function check() {
  const scope = context();
  if (!scope) return;
  if (scope.closed) throw scope.timeout;
  const fault = clockFault(scope.reference);
  if (fault) throw fault;
  if (clock() >= scope.end) throw scope.timeout;
  scope.signal?.throwIfAborted();
}

// A late continuation must never issue another browser command. Track the
// actual in-flight command separately from the caller's deadline.
export async function command(send, readOnly = false) {
  check();
  const scope = context();
  if (!scope) return send();
  const pending = Promise.resolve(send());
  scope.pending = pending;
  scope.readOnly = readOnly;
  try {
    const result = await pending;
    check();
    return result;
  } finally {
    if (scope.pending === pending) scope.pending = null;
  }
}

export function phase(name) {
  check();
  const s = context();
  if (!s) return;
  const now = clock();
  if (s.stage) s.times[s.stage] = (s.times[s.stage] || 0) + now - s.since;
  s.stage = name;
  s.since = now;
}

export async function bounded(ms, run, scope = {}) {
  if (!Number.isFinite(ms) || ms <= 0 || ms > 2147483647) throw Error('Invalid read deadline');
  const start = clock();
  const wall = Date.now();
  scope.reference = scans.getStore() ?? {wall, mono:start};
  const timeout = Object.assign(Error('Timed out after '+ms+'ms'),{code:'READ_TIMEOUT'});
  Object.assign(scope,{end:start+ms,timeout,times:{},closed:false});
  let timer, abort;
  try {
    scope.signal?.throwIfAborted();
    const stop = new Promise((_,reject)=>{
      timer = setTimeout(()=>reject(timeout),ms);
      if (scope.signal) {
        abort = ()=>reject(scope.signal.reason);
        scope.signal.addEventListener('abort',abort,{once:true});
      }
    });
    const task = storage.run(scope,async()=>{
      phase('read');
      const value = await run();
      check();
      return value;
    });
    const value = await Promise.race([task,stop]);
    const fault = clockFault(scope.reference);
    if (fault) throw fault;
    return value;
  } catch (error) {
    if (scope.signal?.aborted) throw error;
    throw clockFault(scope.reference) ?? error;
  } finally {
    clearTimeout(timer);
    if (abort) scope.signal.removeEventListener('abort',abort);
    scope.closed = true;
    const now = clock();
    if (scope.stage) scope.times[scope.stage] = (scope.times[scope.stage] || 0) + now - scope.since;
    for (const key in scope.times) scope.times[key] = Math.round(scope.times[key]);
    scope.ms = Math.round(now-start);
    scope.wall_ms = Date.now()-wall;
  }
}
