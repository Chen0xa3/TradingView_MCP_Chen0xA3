import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { clock } from './deadline.js';
import { bootId, claim, occupied } from './guard.js';
import { readPush, send } from './push.js';
import { MINUTE, fresh, nextRound, readWatch, roundAt, stamp } from './schedule.js';
import { brief } from './signals.js';
import { execute, incident, load, notify, save } from './watch.js';

// Calendar mode. One cursor (`judged`) walks forward over minutes: every round
// is either run once on time or recorded as missed. Nothing is ever replayed.
const SETTLE = 10000;          // let the new candle appear before reading
const LATE = 90000;            // a round may start this late at most
const BUDGET = 12*MINUTE;      // reading and sending must finish within this
const GAP = 2*MINUTE;          // waking this late means the host was suspended
const REALERT = 360*MINUTE;
const KEEP = 21*1440*MINUTE;
const floor = time => Math.floor(time/MINUTE)*MINUTE;
const object = value => Boolean(value) && typeof value==='object' && !Array.isArray(value);

export const files = dir => ({state:join(dir,'rounds.json'),log:join(dir,'watch.log'),messages:join(dir,'messages.jsonl'),status:join(dir,'status.json')});
export const reasons = {
  not_running:'盯盘程序没有运行',paused:'电脑睡眠或被平台暂停',state:'状态文件损坏',config:'设置文件有误',busy:'上一轮还没结束',
};

export function readState(file,now) {
  if (!existsSync(file)) return {judged:floor(now)+MINUTE,seen:{},failures:{},history:[]};
  const state = JSON.parse(readFileSync(file,'utf8'));
  if (!Number.isSafeInteger(state?.judged) || !object(state.seen) || !object(state.failures) || !Array.isArray(state.history))
    throw Error('Invalid state');
  return state;
}

// Known errors only. Anything else stays generic, raw texts may hold page data.
const causes = [
  [/Another (chart )?operation/,'图表正被其他操作占用'],
  [/Expected one visible|Pane unavailable/,'没有找到两个 1012 指标，请确认已登录、有权限，并且各显示一个'],
  [/Close the dialog/,'有弹窗挡住图表，请关掉'],
  [/clipped or too small|lower band pane/,'图表窗口太小或指标窗格没有显示完整'],
  [/No TradingView chart target|CDP|ECONNREFUSED|fetch failed/,'没有连上浏览器里的 TradingView 图表'],
  [/valid, loaded chart|did not repaint/,'图表没有加载好'],
  [/Restore failed|Original chart|Focus cleanup/,'没能还原到原来的图表'],
  [/Studies not ready|READ_TIMEOUT|Timed out/,'指标加载太慢'],
  [/symbol|resolution|switch/i,'切换标的没有成功，请检查代码是否正确'],
];
export const explain = error => causes.find(([pattern])=>pattern.test(String(error)))?.[1] ?? '读取失败，原因不明';

// Decide what is new. Pure: the caller stores `seen` and `failures`.
export function settle(state,round,data,now) {
  const keep = (rows,age)=>Object.fromEntries(Object.entries(rows).filter(([,at])=>now-at<age));
  const seen = keep(state.seen,KEEP), failures = keep(state.failures,REALERT);
  const hits = [];
  let old = 0;
  for (const hit of data.hits) {
    if (!fresh(hit,data.candles,now)) { old++; continue; }
    const signals = hit.signals.filter(signal=>{
      const key = [hit.symbol,hit.timeframe,hit.time,signal,hit.confirmed ? 'closed' : 'forming'].join('|');
      if (Object.hasOwn(seen,key)) return false;
      seen[key] = now;
      return true;
    });
    if (signals.length) hits.push({...hit,signals});
  }
  const failed = new Set(data.failures.map(f=>f.symbol+'|'+f.timeframe));
  for (const {tf,symbols} of round.groups) for (const symbol of symbols)
    if (!failed.has(symbol+'|'+tf)) delete failures[symbol+'|'+tf];
  const news = data.failures.filter(f=>{
    const key = f.symbol+'|'+f.timeframe;
    if (Object.hasOwn(failures,key)) return false;
    failures[key] = now;
    return true;
  });
  return {hits,old,failures:news,seen,failed:failures};
}

export function compose(round,data,result) {
  const reason = [...new Set(data.failures.filter(f=>f.stage!=='skipped').map(f=>explain(f.error)))];
  // A whole round that failed for one reason needs one line, not one per symbol.
  if (!result.hits.length && result.failures.length && data.failures.length===round.expected && reason.length===1)
    return '⚠️ '+round.names.join('、')+' 全部读取失败：'+reason[0]+'。';
  const text = brief({hits:result.hits,candles:data.candles,failures:result.failures,restore:data.restore,unsafe:data.unsafe});
  return text==='无信号' ? '' : text;
}

// ops: now, clock, sleep, stopping, watch, busy, probe, scan, push, local, log, status
export async function keepRounds(ops,dir) {
  const {state:file} = files(dir);
  const started = ops.now();
  let watch = null, state = null, wake = started, broken = null, misconfigured = false, halted = false, lastVoid = false;
  let ready = null, reason = '', nextProbe = 0;
  const line = (text,data)=>ops.log(text,data);
  const alert = (kind,failed,text)=>incident(dir,kind,failed,async event=>{
    if (watch?.push.type!=='none' && watch && (await ops.push(watch,{kind:'problem',brief:text,label:kind})).state!=='failed') return true;
    return ops.local(event);
  },ops.now());
  const probe = async()=>{
    let result;
    try { result = await ops.probe(watch); } catch { result = {ready:false}; }
    ({ready,reason='图表没有准备好'} = result);
    nextProbe = ops.now()+5*MINUTE;
    return ready;
  };
  const record = entry=>{ state.history = [...state.history,entry].slice(-300); };

  async function run(round) {
    const begin = ops.now(), wall = begin, mono = ops.clock();
    const expiresAt = Math.min(round.time+BUDGET,nextRound(watch,round.time,1)?.time ?? Infinity);
    const fault = ()=>Math.abs(ops.now()-wall-(ops.clock()-mono))>=5000 ? 'CLOCK_DISCONTINUITY' : ops.now()>=expiresAt ? 'SLOT_EXPIRED' : null;
    const entry = {time:round.time,names:round.names,expected:round.expected,checked:0,signals:0,status:'failed'};
    const close = text=>{
      entry.ms = ops.now()-begin;
      record(entry);
      save(file,state);
      line('round '+entry.status,{time:stamp(round.time,watch.timezone),checked:entry.checked+'/'+entry.expected,signals:entry.signals,
        seconds:Math.round(entry.ms/1000),...(entry.push ? {push:entry.push} : {}),...(entry.reason ? {reason:entry.reason} : {}),...(text ? {note:text} : {})});
    };
    const spoiled = async code=>{
      // Where the timer clock also runs during sleep, only the long overrun shows.
      lastVoid = code==='CLOCK_DISCONTINUITY' || ops.now()>expiresAt+GAP;
      Object.assign(entry,{status:'void',checked:0,signals:0,reason:lastVoid ? reasons.paused : '超过这一轮的时限'});
      if (watch.interrupted_alerts) entry.push = (await ops.push(watch,{kind:'problem',label:round.names.join('、'),
        brief:'⚠️ '+stamp(round.time,watch.timezone).slice(5)+' 这一轮作废：'+entry.reason+'。信号不发送，等下一轮。'})).state;
      close();
    };
    // Someone may be using the chart by hand or through MCP. Give way briefly.
    while (ops.busy() && ops.now()<round.time+3*MINUTE) await ops.sleep(2000);
    if (!ready) await probe();
    if (fault()) return spoiled(fault());
    if (!ready) {
      entry.reason = reason;
      await alert('browser_unavailable',true,'⚠️ 扫描停下了：'+reason);
      return close();
    }
    const data = await ops.scan(round,expiresAt);
    if (ops.stopping() && !data?.checked) { entry.status='stopped'; return close(); }
    const code = data?.interrupted ? data.code : fault();
    if (code) return spoiled(code);
    if (!data) {
      entry.reason = '扫描程序异常退出';
      await alert('scan_incomplete',true,'⚠️ '+round.names.join('、')+' 没有扫完：扫描程序异常退出。');
      return close();
    }
    await alert('scan_incomplete',false);
    const result = settle(state,round,data,ops.now());
    const text = compose(round,data,result);
    const before = {seen:state.seen,failures:state.failures};
    Object.assign(entry,{checked:data.checked,signals:result.hits.length,
      status:data.checked===round.expected && data.restore?.ok!==false ? 'ok' : data.checked ? 'partial' : 'failed',
      ...(result.old ? {old:result.old} : {}),
      ...(data.failures.length ? {reason:[...new Set(data.failures.map(f=>explain(f.error)))].join('；'),
        failed:data.failures.map(f=>f.symbol+' '+f.timeframe)} : {})});
    if (data.unsafe || data.restore?.ok===false || data.checked===0) ready = null;
    // Store first: a crash while sending must not repeat a signal.
    Object.assign(state,{seen:result.seen,failures:result.failed});
    save(file,state);
    if (text) {
      const late = fault();
      if (late) {
        Object.assign(state,before);
        return spoiled(late);
      }
      const sent = await ops.push(watch,{kind:result.hits.length ? 'signals' : 'problem',label:round.names.join('、'),brief:text},()=>!fault());
      entry.push = sent.state;
      if (sent.state==='failed') Object.assign(state,before);
      if (watch.push.type!=='none') await alert('push_failed',sent.state==='failed','⚠️ 推送没有发出去，请运行 npm run watch -- check');
    }
    close();
  }

  while (!ops.stopping()) {
    const now = ops.now();
    const suspended = now-wake>GAP;
    if (suspended) line('clock gap',{minutes:Math.round((now-wake)/MINUTE)});
    wake = now;
    try {
      watch = ops.watch();
      if (misconfigured) line('config ok');
      misconfigured = false;
      await alert('config_invalid',false);
    } catch (error) {
      if (!misconfigured) {
        misconfigured = true;
        line('config invalid');
        await alert('config_invalid',true,'⚠️ 设置文件有误，'+(watch ? '先按原来的设置继续。' : '已停止扫描。')+'请运行 npm run watch -- check');
      }
      if (!watch) { halted = true; ops.status({result:'config_invalid'}); wake=ops.now()+30000; await ops.sleep(30000); continue; }
    }
    try { state = readState(file,now); }
    catch {
      // Without it a scan could repeat old alerts. Stay alive, say so once.
      if (broken===null) {
        broken = now;
        line('state unreadable, scanning stopped');
        await alert('journal_invalid',true,'⚠️ 扫描记录文件损坏，已停止扫描，请运行 npm run watch -- check');
      }
      ops.status({result:'state_invalid'});
      wake = ops.now()+30000;
      await ops.sleep(30000);
      continue;
    }
    if (broken!==null) { line('state readable again'); await alert('journal_invalid',false); }
    // The clock had been far ahead and was corrected: do not wait for that date.
    if (state.judged-now>10*MINUTE) { line('clock moved back'); state.judged = floor(now)+MINUTE; }

    const missed = [];
    let due = null;
    for (let time=Math.max(state.judged,floor(now)-1440*MINUTE); time<=now-SETTLE; time+=MINUTE) {
      const round = roundAt(watch,time);
      state.judged = time+MINUTE;
      if (!round) continue;
      if (now-time<LATE) { due=round; break; }
      const why = time<started ? 'not_running' : broken!==null && time>=floor(broken)-MINUTE ? 'state'
        : halted ? 'config'
        : suspended || lastVoid ? 'paused' : 'busy';
      missed.push({time,names:round.names,expected:round.expected,checked:0,signals:0,status:'missed',reason:reasons[why]});
    }
    broken = null; halted = false; lastVoid = false;
    missed.forEach(record);
    save(file,state);
    if (missed.length) line('rounds missed',missed.map(m=>({time:stamp(m.time,watch.timezone),reason:m.reason})));
    if (due) {
      ops.status({result:'running',next:due.time});
      try { await run(due); }
      catch (error) { line('round error',{code:error?.code ?? error?.name ?? 'Error'}); await alert('scan_incomplete',true,'⚠️ 扫描出错，请运行 npm run watch -- check'); }
    }
    if (missed.length && watch.interrupted_alerts) await ops.push(watch,{kind:'problem',label:'missed',brief:missedText(missed,watch.timezone)});
    if (due) {
      // Time spent in a round is not a suspension. A void round is already marked.
      wake = ops.now();
      continue;
    }

    const next = nextRound(watch,Math.max(now-SETTLE,state.judged-MINUTE));
    const soon = next && next.time-now<=2*MINUTE && nextProbe-now>3*MINUTE;
    if (now>=nextProbe || soon) {
      const was = ready;
      await probe();
      if (ready) await alert('browser_unavailable',false);
      else if (was===false) await alert('browser_unavailable',true,'⚠️ 图表连不上：'+reason);
      if (soon) nextProbe = Math.max(nextProbe,next.time+5*MINUTE);
      if (ready!==was) line(ready ? 'chart ready' : 'chart not ready',ready ? undefined : {reason});
    }
    ops.status({result:'waiting',ready,...(ready ? {} : {reason}),next:next?.time});
    const rest = Math.max(200,Math.min(30000,next ? next.time+SETTLE-ops.now() : 30000));
    wake = ops.now()+rest;
    await ops.sleep(rest);
  }
}

export function missedText(missed,timezone) {
  const times = missed.map(m=>stamp(m.time,timezone).slice(5));
  const shown = times.length>6 ? [...times.slice(0,3),'…',...times.slice(-2)] : times;
  return '⚠️ 漏扫 '+times.length+' 轮：'+shown.join('、')+'\n原因：'+[...new Set(missed.map(m=>m.reason))].join('、')+'。不补扫，等下一轮。';
}

// Small private text files. Keep one older copy, never grow without limit.
function append(path,text) {
  try { if (statSync(path).size>2000000) renameSync(path,path+'.1'); } catch {}
  appendFileSync(path,text+'\n',{mode:0o600});
}

const child = (port,args,options)=>execute(process.execPath,args,{env:{...process.env,TV_CDP_PORT:String(port)},capture:true,...options});
export async function probeChart(port,open) {
  const {output} = await child(port,['setup.js','--probe',...(open ? ['--open'] : [])],{timeout:60000});
  try {
    const {ready,reason} = JSON.parse(output.trim().split('\n').at(-1));
    return {ready:ready===true,reason};
  } catch { return {ready:false,reason:'图表检查没有回应'}; }
}
export async function scanRound(port,round,expiresAt,onStart) {
  const result = await child(port,['src/round-worker.js'],{input:JSON.stringify({groups:round.groups,expiresAt}),expiresAt,
    timeout:Math.max(1,expiresAt-Date.now()),onStart});
  if (result.interrupted) return {interrupted:true,code:result.code};
  try { return result.ok ? JSON.parse(result.output.trim().split('\n').at(-1)) : null; } catch { return null; }
}
export async function deliver(watch,dir,message,valid) {
  let result;
  try { result = await send(readPush(watch,dir),{...message,at:stamp(Date.now(),watch.timezone)},{valid}); }
  catch { result = {state:'failed',reason:'推送设置有误'}; }
  append(files(dir).messages,JSON.stringify({at:Date.now(),kind:message.kind,...result,brief:message.brief}));
  return result;
}

// The process itself. `mode` is how it was launched: service, background or foreground.
export async function serve({port,notify:notifier},dir,mode) {
  const release = claim('owner',dir);
  const paths = files(dir), stop = new AbortController();
  const quit = ()=>stop.abort();
  process.on('SIGTERM',quit);
  process.on('SIGINT',quit);
  const base = {pid:process.pid,boot:bootId(),started:Date.now(),launch:mode,calendar:true,...(notifier ? {notify:notifier} : {})};
  const status = extra=>save(paths.status,{...base,...extra,at:Date.now()});
  const log = (text,data)=>{
    try { append(paths.log,new Date().toISOString()+' '+text+(data===undefined ? '' : ' '+JSON.stringify(data))); } catch {}
  };
  try {
    status({result:'starting'});
    log('start',{mode});
    while (!stop.signal.aborted) {
      try {
        await keepRounds({
          now:Date.now,clock,log,status,stopping:()=>stop.signal.aborted,
          sleep:ms=>pause(ms,undefined,{signal:stop.signal}).catch(()=>{}),
          watch:()=>readWatch(),busy:()=>occupied('chart-'+port),
          probe:watch=>probeChart(port,watch.open),
          scan:(round,expiresAt)=>scanRound(port,round,expiresAt),
          push:(watch,message,valid)=>deliver(watch,dir,message,valid),
          local:event=>notify({notify:notifier},event),
        },dir);
      } catch (error) {
        // A full disk or a similar fault must not end the watch for good.
        log('unexpected error, retrying',{code:error?.code ?? error?.name});
        await pause(30000,undefined,{signal:stop.signal}).catch(()=>{});
      }
    }
    log('stop');
    status({result:'stopped'});
  } finally {
    process.removeListener('SIGTERM',quit);
    process.removeListener('SIGINT',quit);
    release();
  }
}

export const history = dir => { try { return readState(files(dir).state,Date.now()).history; } catch { return null; } };
export const lastStatus = dir => { try { return load(files(dir).status); } catch { return {}; } };
