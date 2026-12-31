import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

const storage = new AsyncLocalStorage();
export const context = () => storage.getStore();
export const clock = () => performance.now();

export function check() {
  const scope = context();
  if (!scope) return;
  if (scope.closed || clock() >= scope.end) throw scope.timeout;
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
    return await Promise.race([task,stop]);
  } finally {
    clearTimeout(timer);
    if (abort) scope.signal.removeEventListener('abort',abort);
    scope.closed = true;
    const now = clock();
    if (scope.stage) scope.times[scope.stage] = (scope.times[scope.stage] || 0) + now - scope.since;
    for (const key in scope.times) scope.times[key] = Math.round(scope.times[key]);
    scope.ms = Math.round(now-start);
  }
}
