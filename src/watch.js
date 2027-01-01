import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { alive, bootId, claim } from './guard.js';
import { checkSlots, readJournal } from './health.js';
import { brief } from './signals.js';
import { clock, clockFault } from './deadline.js';

const root = fileURLToPath(new URL('../',import.meta.url));
const minute = 60000;
export function nextSlot(now, every, offset) {
  const step = every * minute;
  const anchor = offset * minute + 10000;
  return anchor + (Math.floor((now - anchor) / step) + 1) * step;
}
// Reuse only a persisted, still valid and unclaimed slot for this plan.
// A fresh install or changed schedule always starts in the future.
export function resumeSlot(started,{every,offset},prev) {
  const next = nextSlot(started,every,offset);
  const current = next-every*minute;
  if (prev.every===every && prev.offset===offset && prev.next<=current &&
      current>(prev.lastClaim ?? -1) && started-current<minute) return current;
  return next;
}

export function save(path, data) {
  const tmp = path + '.' + process.pid + '.' + Date.now() + '.tmp';
  writeFileSync(tmp, JSON.stringify(data)+'\n', {mode:0o600, flag:'wx'});
  renameSync(tmp,path);
}
export function load(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) : {};
}

// No shell or copied terminal environment in the service definition. Do not
// include child output in errors, logs, or recovery notifications.
export function execute(command,args,{cwd=root,env=process.env,input='',timeout,capture=false,onStart,expiresAt}={}) {
  // Only a one-shot chart child can have a wall deadline. Never terminate
  // the supervisor, a long-running external daemon, or a peer's process.
  const reference = {wall:Date.now(),mono:clock()};
  if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || reference.wall>=expiresAt))
    return Promise.resolve({ok:false,interrupted:true,code:'SLOT_EXPIRED',output:''});
  return new Promise(resolve=>{
    const child = spawn(command,args,{cwd,env,stdio:['pipe',capture?'pipe':'ignore','ignore'],
      timeout,killSignal:'SIGKILL'});
    let output = '', overflow = false;
    child.stdin.on('error',()=>{});
    child.stdin.end(input);
    child.stdout?.setEncoding('utf8').on('data',chunk=>{
      if (output.length + chunk.length > 4000000) overflow = true;
      else output += chunk;
    });
    let expiry, fault;
    function expired() {
      if (expiresAt===undefined) return false;
      fault ??= clockFault(reference)?.code ?? (Date.now()>=expiresAt ? 'SLOT_EXPIRED' : undefined);
      return Boolean(fault);
    }
    if (expiresAt!==undefined && child.pid) {
      expiry=setInterval(()=>{
        if (!expired()) return;
        clearInterval(expiry);
        if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
      },500);
      expiry.unref();
    }
    child.once('error',()=>{ if (!child.pid) resolve({ok:false,output:''}); });
    child.once('close',code=>{
      clearInterval(expiry);
      if (expired()) return resolve({ok:false,interrupted:true,code:fault,output:''});
      resolve({ok:code===0 && !overflow,output:overflow?'':output});
    });
    if (child.pid && onStart) {
      try { onStart(child); }
      catch (err) { child.kill('SIGTERM'); throw err; }
    }
  });
}

export async function notify(config,event,run=execute) {
  if (config.notify) return (await run(config.notify,[],{
    input:JSON.stringify(event)+'\n',timeout:15000,
  })).ok;
  if (process.platform==='darwin')
    return (await run('/usr/bin/osascript',['-e',
      'display notification "自动恢复遇到问题，请检查 watch status" with title "TradingView MCP"'],{timeout:15000})).ok;
  return (await run('notify-send',['TradingView MCP','自动恢复遇到问题，请检查 watch status'],{timeout:15000})).ok;
}

// One notification per continuous incident. Persist before dispatch to avoid
// duplicate sends on crashes. A successful check clears the matching incident.
export async function incident(dir,kind,failed,send,now=Date.now()) {
  const file = join(dir,'alerts.json');
  const alerts = load(file);
  if (Boolean(alerts[kind]) === failed) return;
  if (!failed) {
    delete alerts[kind];
  } else {
    const event = {type:kind,at:new Date(now).toISOString()};
    alerts[kind] = {...event,notification:'pending'};
    save(file,alerts);
    let ok = false;
    try { ok = await send(event); } catch {}
    alerts[kind].notification = ok ? 'submitted' : 'failed';
    if (!ok) console.error('TV_WATCH_ALERT_FAILED',kind);
  }
  save(file,alerts);
}

export async function scanOnce(config,dir,due,run=execute) {
  const env = {...process.env,TV_CDP_PORT:String(config.port),TV_HEALTH_FILE:join(dir,'scan.log')};
  const budget=Math.min(config.every*minute-10000,30*minute);
  const {ok,output,interrupted,code} = await run(process.execPath,['TradingView_MCP_Chen0xA3.js','--scan','--json'],{
    env, capture:true, timeout:budget, expiresAt:Math.min(Date.now()+budget,due+config.every*minute),
  });
  if (interrupted) {
    save(join(dir,'latest.json'),{due,at:Date.now(),complete:false,checked:0,hits:[],candles:[],
      attempts:[],failures:[],unsafe:true,interrupted:true,code,
      brief:'⚠️ 本轮已中断或过期，信号已作废。'});
    return false;
  }
  let data;
  try { data = JSON.parse(output); } catch { return false; }
  const {success,checked,hits,candles,failures,attempts,unsafe} = data;
  const complete = Boolean(ok && success && !unsafe && !data.interrupted && data.restore?.ok!==false && checked>0 && !failures.length);
  // Keep only the latest local result, never store raw exception text.
  save(join(dir,'latest.json'),{due,at:Date.now(),complete,checked,hits,candles,attempts,unsafe,
    ...(data.interrupted ? {interrupted:true,code:'CLOCK_DISCONTINUITY',drift_ms:data.drift_ms} : {}),
    restore:data.restore && {ok:data.restore.ok},
    failures:failures.map(({symbol,timeframe,stage,attempts})=>({symbol,timeframe,stage,attempts})),brief:brief(data)});
  return complete;
}

export function coverage(dir,state,now) {
  const interval = state.every*minute;
  const grace = Math.min(10*minute,interval-10000);
  const file = join(dir,'scan.log');
  try {
    return checkSlots(existsSync(file) ? readJournal(file) : [],{first:state.first,interval,grace,now});
  } catch { return {status:'unknown'}; }
}

export async function tick(config,state,ops) {
  const {now,probe,scan,alert,commit} = ops;
  const at = now();
  if (at >= state.nextCheck || at >= state.next) {
    try { state.ready = await probe(); } catch { state.ready = false; }
    state.nextCheck = now() + 5*minute;
    state.failures = state.ready ? 0 : state.failures+1;
    if (state.ready || state.failures >= 2 || now() >= state.next) await alert('browser_unavailable',!state.ready);
  }
  const observed = now();
  if (observed < state.next) return;
  // On resume an old cursor must not consume the current on-time slot.
  const next = nextSlot(observed,config.every,config.offset);
  const due = Math.max(state.next,next-config.every*minute);
  // Advance the cursor durably BEFORE touching the chart. No replay on crash,
  // late wake, backward clock step or an overlong previous scan.
  state.next = next;
  if (due <= (state.lastClaim ?? -1)) return;
  state.lastClaim = due;
  const eligible = state.ready && observed-due < minute;
  state.result = eligible ? 'running' : 'skipped';
  commit();
  let ok = false;
  if (eligible) {
    try { ok = await scan(due); } catch { ok = false; }
  }
  if (eligible) state.result = ok ? 'complete' : 'failed';
  commit();
  if (state.ready) await alert('scan_incomplete',!ok);
}

export async function supervise(config,dir) {
  const release = claim('owner',dir);
  const status = join(dir,'status.json');
  try {
    const prev = load(status);
    const started = Date.now();
    const rapid = started-prev.started < 5*minute ? (prev.rapid || 0)+1 : 0;
    const state = {pid:process.pid,started,rapid,lastClaim:prev.lastClaim,
      launch:config.foreground?'foreground':'service',
      failures:prev.failures || 0,nextCheck:0};
    const commit = ()=>save(status,{...state,at:Date.now()});
    const alert = (kind,failed)=>incident(dir,kind,failed,event=>notify(config,event));
    if (!config.worker) {
      state.next = resumeSlot(started,config,prev);
      state.first = prev.every===config.every && prev.offset===config.offset ? prev.first ?? state.next : state.next;
      state.every = config.every;
      state.offset = config.offset;
    }
    commit();
    if (rapid>=3) await alert('service_unstable',true);
    if (config.worker) {
      // An orphaned foreground worker must finish before it can be replaced.
      const childFile = join(dir,'worker.json');
      let {pid,boot,failures=0} = load(childFile);
      while (pid && (!boot || boot==='unknown' || bootId()==='unknown' || boot===bootId()) && alive(pid)) {
        state.result = 'existing_worker';
        commit();
        await sleep(30000);
      }
      while (true) {
        const start = Date.now();
        state.result = 'starting';
        commit();
        let child;
        let stopping = false;
        const forward = ()=>{ stopping = true; child?.kill('SIGTERM'); };
        process.once('SIGTERM',forward);
        process.once('SIGINT',forward);
        const running = execute(config.worker,[],{
          cwd:dirname(config.worker),env:{...process.env,TV_CDP_PORT:String(config.port),TV_SKIP_BACKFILL:'1'},
          onStart:p=>{
            child = p;
            save(childFile,{boot:bootId(),pid:p.pid,failures});
            state.result = 'worker_running';
            commit();
          },
        });
        const stable = setTimeout(()=>{
          if (!child) return;
          failures = 0;
          save(childFile,{boot:bootId(),pid:child.pid,failures});
          alert('worker_unstable',false).then(()=>alert('service_unstable',false))
            .catch(()=>console.error('TV_WATCH_ALERT_STATE_FAILED'));
        },5*minute);
        await running;
        clearTimeout(stable);
        process.removeListener('SIGTERM',forward);
        process.removeListener('SIGINT',forward);
        if (stopping) {
          save(childFile,{failures:0});
          state.result='stopped';
          commit();
          return;
        }
        failures = Date.now()-start >= 5*minute ? 1 : failures+1;
        save(childFile,{failures});
        state.result = 'restart_wait';
        commit();
        if (failures>=3) await alert('worker_unstable',true);
        await sleep(Math.min(300000,10000 * 2**Math.min(5,failures-1)));
      }
    }
    if (prev.result==='running' ||
        (prev.every===config.every && prev.offset===config.offset && prev.next<state.next && prev.next<started))
      await alert('scan_incomplete',true);
    const ops = {
      now:Date.now,alert,commit,scan:due=>scanOnce(config,dir,due),
      probe:async()=> (await execute(process.execPath,['setup.js',...(config.open?['--open']:[])],{
        env:{...process.env,TV_CDP_PORT:String(config.port)},timeout:45000,
      })).ok,
    };
    while (true) {
      if (Date.now()-started>=5*minute && !state.stable) {
        state.stable=true;
        state.rapid=0;
        await alert('service_unstable',false);
      }
      const prior = state.nextCheck;
      await tick(config,state,ops);
      if (prior!==state.nextCheck) {
        state.coverage = coverage(dir,state,Date.now());
        await alert('journal_invalid',state.coverage.status==='unknown');
      }
      commit();
      await sleep(Math.max(100,Math.min(30000,state.nextCheck-Date.now(),state.next-Date.now())));
    }
  } finally { release(); }
}
