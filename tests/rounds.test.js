import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorGroups,isolate } from '../src/groups.js';
import { check,render } from '../src/check.js';
import { compose,explain,files,keepRounds,settle } from '../src/rounds.js';
import { parseWatch } from '../src/schedule.js';

const MIN=60000, at=text=>Date.parse('2027-01-02T'+text+'Z');
const config=(extra={})=>parseWatch({jobs:[{name:'币 1H',symbols:['X:A','X:B'],timeframes:['1H'],every:'1h'}],push:{type:'webhook'},...extra});
const good=(round,hits=[])=>({hits,candles:[],failures:[],attempts:[],checked:round.expected,success:true});

// Virtual time: sleeping moves both clocks, a suspension moves only the wall.
function world(t,start,extra={}) {
  const dir=mkdtempSync(join(tmpdir(),'tv-rounds-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const w={dir,wall:at(start),mono:0,end:0,scans:[],sent:[],local:[],logs:[],probes:0,watch:config(),
    ready:true,reply:round=>good(round),pushed:'sent',busy:false,events:[],
    pass:ms=>{w.wall+=ms;w.mono+=ms;},suspend:ms=>{w.wall+=ms;},
    state:()=>JSON.parse(readFileSync(files(dir).state,'utf8')),...extra};
  const ops={now:()=>w.wall,clock:()=>w.mono,stopping:()=>w.wall>=w.end,
    sleep:async ms=>{
      w.pass(ms);
      while (w.events.length && w.wall>=w.events[0][0]) w.events.shift()[1]();
    },
    watch:()=>{ if (w.watch instanceof Error) throw w.watch; return w.watch; },
    busy:()=>w.busy,status:s=>{w.status=s;},log:(text,data)=>w.logs.push([text,data]),
    probe:async()=>{w.probes++;w.pass(1000);return {ready:w.ready,reason:'请先登录'};},
    scan:async(round,expiresAt)=>{w.scans.push(new Date(w.wall).toISOString().slice(11,19));w.expiresAt=expiresAt;w.pass(20000);return w.reply(round);},
    push:async(_,m)=>{w.sent.push(m);return {state:w.pushed};},local:async e=>{w.local.push(e.type);return true;}};
  w.run=async until=>{w.end=at(until);await keepRounds(ops,dir);return w;};
  return w;
}
const hit=(time,more={})=>({symbol:'X:A',timeframe:'1H',time:at(time)/1000,confirmed:true,signals:['顺势多'],...more});
const states=w=>w.state().history.map(h=>new Date(h.time).toISOString().slice(11,16)+' '+h.status);

test('every round runs once on time, a fresh start never looks back',async t=>{
  const w=await world(t,'10:00:20').run('13:30:00');
  assert.deepEqual(w.scans.map(s=>s.slice(0,7)),['11:00:1','12:00:1','13:00:1']);
  assert.deepEqual(states(w),['11:00 ok','12:00 ok','13:00 ok']);
  assert.equal(w.sent.length,0);
});
test('a pause across rounds: none replayed, one notice with the reason, next round runs',async t=>{
  const w=world(t,'10:30:00');
  w.events.push([at('10:40:00'),()=>w.suspend(155*MIN)]);
  await w.run('14:30:00');
  assert.deepEqual(w.scans.map(s=>s.slice(0,5)),['14:00']);
  assert.deepEqual(states(w),['11:00 missed','12:00 missed','13:00 missed','14:00 ok']);
  assert.equal(w.sent.length,1);
  assert.match(w.sent[0].brief,/漏扫 3 轮：01-02 11:00、01-02 12:00、01-02 13:00\n原因：电脑睡眠或被平台暂停。不补扫/);
});
test('a pause inside a round voids it once, the round due on waking still runs',async t=>{
  const w=world(t,'10:30:00');
  w.reply=round=>{
    if (w.scans.length>1) return good(round);
    w.suspend(60*MIN);
    return {interrupted:true,code:'CLOCK_DISCONTINUITY'};
  };
  await w.run('12:30:00');
  assert.deepEqual(states(w),['11:00 void','12:00 ok']);
  assert.match(w.sent[0].brief,/11:00 这一轮作废：电脑睡眠/);
  assert.equal(w.sent.length,1);
});
test('a pause after reading drops the signals and does not mark them as sent',async t=>{
  const w=world(t,'10:30:00');
  w.reply=round=>{ w.suspend(6000); return good(round,[hit('10:00')]); };
  await w.run('11:30:00');
  assert.deepEqual(states(w),['11:00 void']);
  assert.deepEqual(w.state().seen,{});
  assert.ok(w.sent.every(m=>m.kind==='problem'));
});
test('notices about pauses can be turned off, records stay',async t=>{
  const w=world(t,'10:30:00',{watch:config({interrupted_alerts:false})});
  w.events.push([at('10:40:00'),()=>w.suspend(50*MIN)]);
  await w.run('11:45:00');
  assert.deepEqual(states(w),['11:00 missed']);
  assert.equal(w.sent.length,0);
});
test('downtime is recorded on the next start, a restart in time keeps its round',async t=>{
  const w=world(t,'10:30:00');
  await w.run('10:50:00');
  w.wall=at('12:00:30');
  await w.run('12:30:00');
  assert.deepEqual(states(w),['11:00 missed','12:00 ok']);
  assert.match(w.sent[0].brief,/没有运行/);
  w.wall=at('12:00:40');
  await w.run('12:10:00');
  assert.equal(w.scans.length,1);
});
test('the same signal is sent once, a later one on that candle is still sent',async t=>{
  const w=world(t,'10:30:00');
  w.reply=round=>good(round,[hit('10:00',{signals:w.scans.length>1 ? ['顺势多','超卖'] : ['顺势多']})]);
  await w.run('12:30:00');
  assert.equal(w.sent.length,2);
  assert.match(w.sent[0].brief,/顺势多/);
  assert.doesNotMatch(w.sent[1].brief,/顺势多/);
  assert.match(w.sent[1].brief,/超卖/);
});
test('a signal that was certainly not delivered is offered again, a doubtful one is not',async t=>{
  for (const [pushed,count] of [['failed',2],['unknown',1]]) {
    const w=world(t,'10:30:00',{pushed});
    w.reply=round=>good(round,[hit('10:00')]);
    await w.run('12:30:00');
    assert.equal(w.sent.filter(m=>m.kind==='signals').length,count);
    assert.deepEqual(w.local,pushed==='failed' ? ['push_failed'] : []);
  }
});
test('a chart that is not ready is never switched, one notice with what to do',async t=>{
  const w=world(t,'10:30:00',{ready:false});
  w.events.push([at('12:30:00'),()=>{w.ready=true;}]);
  await w.run('13:30:00');
  assert.deepEqual(states(w),['11:00 failed','12:00 failed','13:00 ok']);
  assert.equal(w.scans.length,1);
  assert.equal(w.sent.length,1);
  assert.match(w.sent[0].brief,/请先登录/);
});
test('a damaged record stops scanning without ending the program, and is left untouched',async t=>{
  const w=world(t,'10:30:00');
  writeFileSync(files(w.dir).state,'{bad');
  w.events.push([at('11:30:00'),()=>{
    assert.equal(readFileSync(files(w.dir).state,'utf8'),'{bad');
    writeFileSync(files(w.dir).state,JSON.stringify({judged:at('10:31:00'),seen:{},failures:{},history:[]}));
  }]);
  await w.run('12:30:00');
  assert.equal(w.scans.length,1);
  assert.deepEqual(states(w),['11:00 missed','12:00 ok']);
  assert.match(w.sent[0].brief,/损坏/);
  assert.match(w.sent[1].brief,/状态文件损坏/);
});
test('a bad edit keeps the last good settings and warns once',async t=>{
  const w=world(t,'10:30:00');
  w.events.push([at('10:40:00'),()=>{w.watch=Error('bad');}]);
  await w.run('12:30:00');
  assert.deepEqual(states(w),['11:00 ok','12:00 ok']);
  assert.equal(w.sent.length,1);
  assert.equal(w.logs.filter(l=>l[0]==='config invalid').length,1);
});
test('a round must end before the next one, and waits for a chart in use',async t=>{
  const quick=parseWatch({jobs:[{name:'q',symbols:['X:A'],timeframes:['1H'],every:'5m'}]});
  const w=world(t,'10:57:00',{watch:quick,busy:true});
  w.events.push([at('11:01:00'),()=>{w.busy=false;}]);
  await w.run('11:04:00');
  assert.equal(w.expiresAt,at('11:05:00'));
  assert.ok(w.scans[0]>='11:01:00');
});
test('a clock that was far ahead does not stop the watch',async t=>{
  const w=world(t,'10:30:00');
  writeFileSync(files(w.dir).state,JSON.stringify({judged:at('10:31:00')+9e9,seen:{},failures:{},history:[]}));
  await w.run('11:30:00');
  assert.deepEqual(states(w),['11:00 ok']);
});
test('a crashed scan is a recorded failure, not an exit',async t=>{
  const w=world(t,'10:30:00');
  w.reply=round=>{ if (w.scans.length===1) return null; if (w.scans.length===2) throw Error('x'); return good(round); };
  await w.run('13:30:00');
  assert.equal(w.scans.length,3);
  assert.equal(states(w)[0],'11:00 failed');
  assert.equal(states(w).at(-1),'13:00 ok');
});

const round={names:['币 1H'],groups:[{tf:'1H',symbols:['X:A','X:B']}],expected:2};
test('a repeated failure is reported once per six hours, recovery resets it',()=>{
  const state={seen:{},failures:{}}, data={hits:[],candles:[],checked:1,failures:[{symbol:'X:B',timeframe:'1H',error:'x'}]};
  const one=settle(state,round,data,0);
  assert.equal(one.failures.length,1);
  assert.equal(settle({seen:{},failures:one.failed},round,data,60*MIN).failures.length,0);
  assert.equal(settle({seen:{},failures:one.failed},round,data,361*MIN).failures.length,1);
  assert.deepEqual(settle({seen:{},failures:one.failed},round,{...data,failures:[]},MIN).failed,{});
});
test('a whole round lost to one cause is one plain line',()=>{
  const failures=['X:A','X:B'].map(symbol=>({symbol,timeframe:'1H',error:'Expected one visible 趋势过滤器'}));
  const text=compose(round,{failures,candles:[]},{hits:[],failures});
  assert.match(text,/^⚠️ 币 1H 全部读取失败：没有找到两个 1012 指标/);
  assert.doesNotMatch(text,/\n/);
  assert.equal(explain('token=abc'),'读取失败，原因不明');
  assert.equal(compose(round,{failures:[],candles:[]},{hits:[],failures:[]}),'');
});
test('one timeframe that cannot start leaves the others intact, a failed restore stops them',async()=>{
  const groups=['1H','4H','D'].map(tf=>({tf,symbols:['X:A']}));
  const scan=message=>{ let n=0; return options=>isolate(options,async()=>{
    if (++n===2) throw Error(message);
    return {hits:[{symbol:'X:A',timeframe:options.timeframes[0]}],candles:[],failures:[],attempts:[],checked:1,success:true};
  }); };
  const soft=await monitorGroups(groups,{expiresAt:Date.now()+MIN,run:scan('Start on a valid, loaded chart')});
  assert.deepEqual([soft.hits.map(h=>h.timeframe),soft.checked,soft.unsafe],[['1H','D'],2,undefined]);
  const hard=await monitorGroups(groups,{expiresAt:Date.now()+MIN,run:scan('Restore failed: x')});
  assert.equal(hard.unsafe,true);
  assert.deepEqual(hard.failures.map(f=>f.stage),['start','skipped']);
});
test('check says what is wrong and what to do, and leaks no settings',async t=>{
  const w=world(t,'10:30:00'), file=join(w.dir,'watch.local.json');
  const look=async(ready=true)=>{ const r=await check(12345,w.dir,{now:at('13:30:00'),file,host:()=>({unitActive:false}),
    chart:async()=>ready ? {ready} : {ready,reason:'请先登录'}}); return {...r,text:render(r)}; };
  const none=await look(false);
  assert.equal(none.ok,false);
  assert.match(none.text,/还没有盯盘设置。\n {3}→ 运行 npm run watch -- init/);
  assert.match(none.text,/图表有问题：请先登录/);
  assert.match(none.text,/盯盘没有运行/);
  assert.equal(existsSync(files(w.dir).state),false);
  writeFileSync(file,JSON.stringify({jobs:[{name:'币 1H',symbols:['X:A'],timeframes:['1H'],every:'1h'}],push:{type:'webhook'}}));
  writeFileSync(join(w.dir,'push.env'),'PUSH_URL=https://private.test/hook\n',{mode:0o600});
  w.events.push([at('10:40:00'),()=>w.suspend(90*MIN)]);
  await w.run('13:30:00');
  const some=await look();
  assert.match(some.text,/完成 1 轮.*漏扫 2 轮/);
  assert.match(some.text,/没法阻止电脑暂停/);
  assert.doesNotMatch(some.text,/private/);
});
