import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,readFileSync,writeFileSync,existsSync,rmSync,statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn,spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { claim } from '../src/guard.js';
import { doctor,entry,foreground,manage,manager,plan,service } from '../src/service.js';
import { coverage,execute,incident,load,nextSlot,resumeSlot,notify,save,scanOnce,tick } from '../src/watch.js';

const temp=t=>{
  const dir=mkdtempSync(join(tmpdir(),'tv-watch-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
};
const config = plan({every:'60',offset:'30'},12345);
const iso = h=>Date.parse('2026-12-31T'+h+'-08:00');

test('boot at 06:24 and late boot at 07:34 select future slots without catch-up',()=>{
  assert.equal(nextSlot(iso('06:24'),60,30),iso('06:30:10'));
  assert.equal(nextSlot(iso('07:34'),60,30),iso('08:30:10'));
  assert.equal(nextSlot(iso('07:30:10'),60,30),iso('08:30:10'));
  assert.equal(nextSlot(iso('07:34'),240,0),iso('08:00:10'));
});
test('skip suspended hours, claim once before scan, never replay after a crash or clock rollback',async()=>{
  const state={next:iso('01:30:10'),nextCheck:0,failures:0};
  const saved=[],calls=[];
  let now=iso('07:34');
  const ops={now:()=>now,probe:async()=>true,commit:()=>saved.push({...state}),
    scan:async due=>{calls.push(due);throw Error('simulated crash');},alert:async()=>{}};
  await tick(config,state,ops);
  assert.equal(state.next,iso('08:30:10'));
  assert.equal(state.result,'skipped');
  assert.equal(calls.length,0);
  now=state.next;
  await tick(config,state,ops);
  assert.equal(saved.at(-2).result,'running');
  assert.equal(saved.at(-1).result,'failed');
  assert.equal(saved.at(-1).lastClaim,now);
  state.next=now;
  await tick(config,state,ops);
  assert.deepEqual(calls,[now]);
});
test('five-minute probes do not scan, login failure blocks the round until next scheduled scan',async()=>{
  let now=iso('07:20:10'), probes=0, scans=0;
  const state={next:iso('07:30:10'),nextCheck:0,failures:0};
  const alerts=[];
  const ops={now:()=>now,probe:async()=>++probes>3,commit:()=>{},
    scan:async()=>{scans++;return true;},alert:async(k,v)=>{if(v) alerts.push(k);}};
  for(let i=0;i<12;i++){await tick(config,state,ops);now+=60000;}
  assert.equal(probes,3);
  assert.equal(scans,0);
  assert.equal(state.result,'skipped');
  assert.ok(alerts.includes('browser_unavailable'));
  now=state.next;
  await tick(config,state,ops);
  assert.equal(scans,1);
  assert.equal(state.result,'complete');
});
test('each continuous outage sends only a type and time, even after restart',async t=>{
  const dir=temp(t),received=[];
  const send=event=>notify({notify:'/example'},event,async(cmd,args,opts)=>{
    assert.equal(cmd,'/example');
    received.push(JSON.parse(opts.input));
    return {ok:true};
  });
  for(const failed of [true,true,true,false,true]) await incident(dir,'worker_unstable',failed,send,0);
  assert.equal(received.length,2);
  assert.deepEqual(received[0],{type:'worker_unstable',at:new Date(0).toISOString()});
  assert.equal(load(join(dir,'alerts.json')).worker_unstable.notification,'submitted');
});
test('single CLI call, no exception text persisted and no change to user scan settings',async t=>{
  const dir=temp(t), seen=[];
  const run=async(cmd,args,opts)=>{
    seen.push(args);
    assert.equal(opts.env.TV_CDP_PORT,'12345');
    assert.equal(opts.env.TV_HEALTH_FILE,join(dir,'scan.log'));
    return {ok:false,output:JSON.stringify({success:false,checked:1,hits:[],candles:[],
      failures:[{symbol:'TEST',timeframe:'1H',error:'DO_NOT_LOG'}]})};
  };
  assert.equal(await scanOnce(config,dir,123,run),false);
  assert.deepEqual(seen,[['TradingView_MCP_Chen0xA3.js','--scan','--json']]);
  const result=join(dir,'latest.json');
  assert.doesNotMatch(readFileSync(result,'utf8'),/DO_NOT_LOG/);
  assert.equal(statSync(result).mode & 0o777,0o600);
  assert.match(load(result).brief,/读取失败/);
});
test('fixed-interval watch records a clock interruption without posting signals',async t=>{
  const dir=temp(t);
  const data={success:false,checked:0,unsafe:true,hits:[],candles:[],failures:[],
    interrupted:true,code:'CLOCK_DISCONTINUITY',drift_ms:3407268};
  assert.equal(await scanOnce({every:60,port:12345},dir,123,
    async()=>({ok:false,output:JSON.stringify(data)})),false);
  const saved=load(join(dir,'latest.json'));
  assert.equal(saved.complete,false);
  assert.equal(saved.code,data.code);
  assert.equal(saved.drift_ms,data.drift_ms);
  assert.match(saved.brief,/已作废/);
});
test('worker and interval are exclusive, no implicit backfill or unsupported platform',()=>{
  for (const opts of [{},{every:1},{every:60,offset:60},{worker:process.execPath},
      {worker:process.execPath,every:60,'next-only':true}]) assert.throws(()=>plan(opts,12345));
  assert.equal(plan({worker:process.execPath,'next-only':true},12345).worker,process.execPath);
  assert.throws(()=>service(12345,'win32'));
});
test('service arguments survive special paths, no environment dump, boot and restart policies',t=>{
  const dir=temp(t);
  const linux=service(12345,'linux',dir,'/bin/node','/x a%$"/watch.js');
  assert.match(linux.content,/Restart=always/);
  assert.match(linux.content,/WantedBy=default.target/);
  assert.match(linux.content,/a%%\$\$/);
  assert.doesNotMatch(linux.content,/Environment|TOKEN/);
  const mac=service(12345,'darwin',dir,'/bin/node','/x & b/watch.js');
  assert.match(mac.content,/KeepAlive/);
  assert.match(mac.content,/x &amp; b/);
  if(process.platform==='darwin'){
    writeFileSync(join(dir,'test.plist'),mac.content);
    assert.equal(spawnSync('/usr/bin/plutil',['-lint',join(dir,'test.plist')]).status,0);
  }
  const seen=[];
  const ctl=manager(linux,(...args)=>{seen.push(args);return true;});
  ctl.start();ctl.stop();
  assert.deepEqual(seen[1],['systemctl','--user','enable','--now',linux.name]);
  assert.deepEqual(seen[2],['systemctl','--user','disable','--now',linux.name]);
});
test('one registration, explicit disable, no changes to conflicting services or unsupported hosts',t=>{
  const dir=temp(t),unit=service(12345,'darwin',dir);
  let active=false,count=0;
  const ctl={available:()=>true,active:()=>active,enabled:()=>active,
    start:()=>{count++;return active=true;},stop:()=>{active=false;return true;},reload:()=>true};
  const doIt=(action,opts=config)=>manage(action,opts,dir,unit,ctl);
  assert.throws(()=>manage('enable',config,dir,unit,{available:()=>false}));
  assert.equal(existsSync(unit.file),false);
  doIt('enable');doIt('enable');
  assert.equal(count,1);
  assert.equal(doIt('status').active,true);
  assert.throws(()=>doIt('enable',{...config,every:240}));
  doIt('disable');
  assert.equal(active,false);
  assert.equal(existsSync(unit.file),false);
  ctl.start=()=>false;
  assert.throws(()=>doIt('enable'),/撤销/);
  assert.equal(existsSync(unit.file),false);
  writeFileSync(unit.file,'other');
  assert.throws(()=>doIt('enable'),/已存在/);
  assert.equal(readFileSync(unit.file,'utf8'),'other');
});
test('two processes cannot own one chart, crash does not leave a permanent lock',async t=>{
  const dir=temp(t);
  const child=spawn(process.execPath,['--input-type=module','-e',
    "import {claim} from './src/guard.js'; claim('chart',process.argv[1]);console.log('ok');setInterval(()=>{},5000)",dir]);
  t.after(()=>child.kill());
  await once(child.stdout,'data');
  assert.throws(()=>claim('chart',dir),/Another/);
  const done=once(child,'exit');
  child.kill('SIGKILL');
  await done;
  claim('chart',dir)();
});
test('hung subprocess times out without a second invocation',async()=>{
  assert.equal((await execute(process.execPath,['-e','setInterval(()=>{},1000)'],{timeout:200})).ok,false);
});
test('supervisor restart preserves a single failure event across crashes', {timeout:20000,skip:process.platform==='win32'},async t=>{
  const dir=temp(t);
  const path=join(dir,'.tradingview-mcp-chen0xa3','watch-12345');
  const release=claim('init',path);
  release();
  const worker=join(dir,'fake-watch'),notify=join(dir,'fake-notifier');
  writeFileSync(worker,'#!/bin/sh\necho "$TV_SKIP_BACKFILL" >> attempts\nexit 1\n',{mode:0o700});
  writeFileSync(notify,'#!/bin/sh\ncat >> "$HOME"/events\n',{mode:0o700});
  save(join(path,'plan.json'),{port:12345,entry,worker,notify});
  save(join(path,'worker.json'),{failures:2});
  const child=spawn(process.execPath,[entry,'serve','12345'],{env:{...process.env,HOME:dir}});
  t.after(()=>child.kill('SIGKILL'));
  const attempts=()=>existsSync(join(dir,'attempts'))?readFileSync(join(dir,'attempts'),'utf8'):'';
  // Shell redirection creates the file before cat has written the event.
  const eventReady=()=>existsSync(join(dir,'events')) && readFileSync(join(dir,'events'),'utf8').endsWith('\n');
  for(let i=0;i<100 && !eventReady();i++) await sleep(30);
  assert.equal(attempts(),'1\n');
  assert.equal(load(join(dir,'events')).type,'worker_unstable');
  const done=once(child,'exit');
  child.kill('SIGKILL');
  await done;
  const next=spawn(process.execPath,[entry,'serve','12345'],{env:{...process.env,HOME:dir}});
  t.after(()=>next.kill('SIGKILL'));
  for(let i=0;i<100 && attempts()==='1\n';i++) await sleep(30);
  assert.equal(attempts(),'1\n1\n');
  assert.equal(readFileSync(join(dir,'events'),'utf8').trim().split('\n').length,1);
  const ended=once(next,'exit');
  next.kill('SIGKILL');
  await ended;
});

test('a short-lived worker is actually restarted by the same supervisor after backoff', {timeout:20000,skip:process.platform==='win32'},async t=>{
  const dir=temp(t);
  const path=join(dir,'.tradingview-mcp-chen0xa3','watch-12345');
  claim('init',path)();
  const worker=join(dir,'mock');
  writeFileSync(worker,'#!/bin/sh\necho run >> attempts\nexit 2\n',{mode:0o700});
  save(join(path,'plan.json'),{port:12345,entry,worker,notify:worker});
  const child=spawn(process.execPath,[entry,'serve','12345'],{env:{...process.env,HOME:dir}});
  t.after(()=>child.kill('SIGKILL'));
  for(let i=0;i<150 && load(join(path,'worker.json')).failures!==2;i++) await sleep(100);
  assert.equal(readFileSync(join(dir,'attempts'),'utf8'),'run\nrun\n');
  assert.equal(load(join(path,'worker.json')).failures,2);
  const done=once(child,'exit');
  child.kill('SIGTERM');
  await done;
});

test('scheduled checks show overnight gaps and never treat a corrupt log as clean',t=>{
  const dir=temp(t), state={every:60,first:iso('01:30:10')};
  assert.equal(coverage(dir,state,iso('01:20')).status,'pending');
  assert.equal(coverage(dir,state,iso('06:24')).issues.length,5);
  writeFileSync(join(dir,'scan.log'),'broken');
  assert.equal(coverage(dir,state,iso('06:24')).status,'unknown');
});

test('refuse foreground launch on an existing service or unsupported scan plan',async t=>{
  const dir=temp(t), unit=service(12345,'darwin',dir);
  const ctl={available:()=>false};
  await assert.rejects(foreground(config,dir,unit,ctl),/常驻/);
  save(join(dir,'plan.json'),config);
  await assert.rejects(foreground({worker:process.execPath,port:12345},dir,unit,ctl),/已有服务/);
  assert.deepEqual(load(join(dir,'plan.json')),config);
  assert.equal(existsSync(join(dir,'worker.json')),false);
});

test('platform foreground host needs no user service, prevents a second owner and forwards stop',
  {timeout:15000,skip:process.platform==='win32'},async t=>{
    const dir=temp(t), worker=join(dir,'watch'), path=join(dir,'.tradingview-mcp-chen0xa3','watch-12345');
    const env={HOME:dir,TV_CDP_PORT:'12345',PATH:dir,XDG_CONFIG_HOME:dir};
    const args=[entry,'run','--worker',worker,'--next-only'];
    writeFileSync(worker,'#!'+process.execPath+'\n'+
      "require('node:fs').appendFileSync('started',process.env.TV_SKIP_BACKFILL);setInterval(()=>{},1000);",
      {mode:0o700});
    const child=spawn(process.execPath,args,{env});
    const exit=once(child,'exit');
    t.after(()=>{ if (child.exitCode===null && !child.signalCode) child.kill('SIGTERM'); });
    for(let i=0;i<100 && !existsSync(join(dir,'started'));i++) await sleep(50);
    const status=()=>JSON.parse(spawnSync(process.execPath,[entry,'status'],{env,encoding:'utf8',timeout:3000}).stdout);
    const current=status();
    assert.equal(current.managerAvailable,false);
    assert.equal(current.installed,false);
    assert.equal(current.supervisorPresent,true);
    assert.equal(current.lastState.launch,'foreground');
    assert.equal(current.lastState.result,'worker_running');
    assert.equal(existsSync(join(path,'plan.json')),false);
    const second=spawnSync(process.execPath,args,{env,encoding:'utf8',timeout:3000});
    assert.equal(second.status,1);
    assert.match(second.stderr,/已有守护/);
    assert.equal(readFileSync(join(dir,'started'),'utf8'),'1');
    child.kill('SIGINT');
    assert.deepEqual(await exit,[0,null]);
    assert.equal(status().supervisorPresent,false);
    assert.equal(load(join(path,'status.json')).result,'stopped');
    assert.equal(load(join(path,'worker.json')).pid,undefined);
  });


test('doctor is read-only and leaves external schedules and delivery unverified',t=>{
  const dir=temp(t);
  const probe=spawnSync(process.execPath,[entry,'doctor'],{
    env:{HOME:dir,TV_CDP_PORT:'12345',PATH:dir,XDG_CONFIG_HOME:dir,DISPLAY:'PRIVATE'},
    encoding:'utf8',timeout:3000,
  });
  assert.equal(probe.status,0);
  const report=JSON.parse(probe.stdout);
  assert.equal(report.managerAvailable,false);
  assert.equal(report.externalWatch,'unknown');
  assert.equal(report.restartAfterReboot,'unverified');
  assert.equal(report.chatDelivery,'unverified');
  assert.doesNotMatch(probe.stdout,/PRIVATE/);
  assert.equal(existsSync(join(dir,'.tradingview-mcp-chen0xa3')),false);
  const calls=[];
  const linux=doctor(12345,'linux',(...args)=>{calls.push(args);return args[0]==='pgrep';});
  assert.equal(linux.cronDaemonHint,'detected');
  assert.equal(linux.unitActive,null);
  assert.deepEqual(calls,[['systemctl','--user','show','--property=Version'],['pgrep','-x','cron|crond']]);
});

for (const scenario of ['failed','threw','probe failed','old cursor','expired','late return']) {
  test('next scheduled slot runs once without replay after '+scenario,async()=>{
    const hour=plan({every:60},12345);
    const eleven=iso('11:00:10'), noon=iso('12:00:10');
    let now=eleven;
    const state={next:eleven,nextCheck:0,failures:0};
    const calls=[];
    const ops={now:()=>now,commit:()=>{},alert:async()=>{},
      probe:async()=>{if(now===eleven && scenario==='probe failed') throw Error('offline');return true;},
      scan:async due=>{
        calls.push(due);
        if(due===eleven && scenario==='threw') throw Error('simulated failure');
        if(due===eleven && scenario==='late return') now=noon+1000;
        return due===noon;
      }};
    if (!['old cursor','expired'].includes(scenario)) await tick(hour,state,ops);
    now=noon+(scenario==='expired'?60000:12000);
    await tick(hour,state,ops);
    await tick(hour,state,ops);
    assert.deepEqual(calls,scenario==='expired'?[]:
      ['old cursor','probe failed'].includes(scenario)?[noon]:[eleven,noon]);
    assert.equal(state.result,scenario==='expired'?'skipped':'complete');
    assert.equal(state.next,iso('13:00:10'));
  });
}

test('expired child is reaped before another round, no stale output', {timeout:5000},async t=>{
  let child;
  const now=Date.now;
  let step=0;
  t.mock.method(Date,'now',()=>now()+step);
  const r=await execute(process.execPath,['-e',"console.log('old');setInterval(()=>{},10000)"],{
    capture:true,timeout:3000,expiresAt:now()+60000,onStart:p=>{child=p;step=3407268;}});
  assert.equal(r.interrupted,true);
  assert.equal(r.code,'CLOCK_DISCONTINUITY');
  assert.equal(r.output,'');
  assert.ok(child.signalCode || child.exitCode!==null);
  assert.equal((await execute(process.execPath,['-e',''],{expiresAt:Date.now()+5000})).ok,true);
});

test('expired slot cannot launch a child, no signal carried into latest result',async t=>{
  const dir=temp(t);
  const r=await execute(process.execPath,['-e',''],{expiresAt:Date.now()-1,onStart:()=>assert.fail()});
  assert.equal(r.code,'SLOT_EXPIRED');
  save(join(dir,'latest.json'),{complete:true,hits:[{symbol:'OLD'}]});
  assert.equal(await scanOnce(config,dir,123,async()=>r),false);
  assert.deepEqual(load(join(dir,'latest.json')).hits,[]);
});

test('restart uses only an unclaimed current slot of the same plan within grace',()=>{
  const hour={every:60,offset:0};
  const noon=iso('12:00:10'),later=iso('13:00:10');
  const prev={...hour,next:noon,lastClaim:iso('11:00:10')};
  assert.equal(resumeSlot(noon+59999,hour,prev),noon);
  assert.equal(resumeSlot(noon+60000,hour,prev),later);
  assert.equal(resumeSlot(noon+1,hour,{...prev,lastClaim:noon}),later);
  assert.equal(resumeSlot(noon+1,hour,{...prev,offset:30}),later);
  assert.equal(resumeSlot(noon+1,hour,{}),later);
});
