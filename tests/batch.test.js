import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { scanSignals, brief } from '../src/signals.js';
import { command, context, phase } from '../src/deadline.js';
import { readBatch, recoverChart } from '../src/batch.js';
import { waitForChartReady } from '../src/wait.js';

const plan = {symbols:['DEMO:A','DEMO:B','DEMO:C'],timeframes:['4H'],timeout_ms:100};
const success = (symbol,timeframe)=>({symbol,timeframe,resolution:timeframe,
  rows:[{time:100,closeTime:200,confirmed:true,signals:['超卖']}]});
const stuck = ()=>new Promise(()=>{});

test('stalled state reads obey the switch deadline even with no response', {timeout:2000},async()=>{
  const outcome=await waitForChartReady('DEMO:B','240',{read:stuck,timeout:40});
  assert.equal(outcome.reason,'timeout');
  assert.equal(outcome.ready,false);
  assert.ok(outcome.elapsed_ms<1000);
});

test('15 symbols x 2 periods, slow responses are retried once after healthy jobs, ordered and unique',async()=>{
  const symbols=Array.from({length:15},(_,i)=>'DEMO:S'+i);
  const calls=[];
  const data=await scanSignals({symbols:[...symbols,symbols[0]],timeframes:['1H','4H','4H'],timeout_ms:60},async(s,t)=>{
    calls.push(s+'/'+t);
    if (t==='4H' && s===symbols[2] && calls.length<=30) {
      phase('symbol');
      return stuck();
    }
    if (t==='4H' && s===symbols[3]) {
      phase('timeframe');
      context().actual={symbol:s,resolution:'60'};
      throw Object.assign(Error('Timed out waiting for chart'),{code:'timeout'});
    }
    return success(s,t);
  });
  assert.deepEqual(calls.slice(0,30),['1H','4H'].flatMap(t=>symbols.map(s=>s+'/'+t)));
  assert.deepEqual(calls.slice(30),['DEMO:S2/4H','DEMO:S3/4H']);
  assert.equal(data.failures.length,1);
  assert.equal(data.failures[0].attempts,2);
  assert.equal(data.checked,29);
  assert.equal(data.hits.length,29);
  assert.equal(data.candles.length,29);
  assert.deepEqual(data.hits.filter(h=>h.symbol===symbols[3]).map(h=>h.timeframe),['1H']);
  assert.equal(data.attempts[17].stage,'symbol');
  assert.equal(data.attempts[18].actual.resolution,'60');
  assert.equal(data.attempts[18].stage,'timeframe');
  assert.equal(data.attempts[30].status,'ok');
  assert.match(brief(data),/S3 4H｜读取失败/);
});

test('unconfirmed browser state stops the batch and retains earlier verified results',async()=>{
  const calls=[];
  const r=await readBatch(plan,async(s,t)=>{
    calls.push(s);
    if(s===plan.symbols[1]) {
      Object.assign(context(),{browser:true,switchId:'pending'});
      throw Error('Chart changed');
    }
    return success(s,t);
  },scope=>recoverChart(scope,async()=>({symbol:'DEMO:B',resolution:'60',loaded:true,settled:false}),150));
  assert.deepEqual(calls,plan.symbols.slice(0,2));
  assert.equal(r.unsafe,true);
  assert.equal(r.results.length,1);
  assert.deepEqual(r.failures.map(f=>f.attempts),[1,0]);
  assert.equal(r.attempts[1].recovery,'unsafe');
  assert.match(brief({hits:[],failures:r.failures,unsafe:true}),/已停止切图/);
});

test('never issue a second mutation from an expired continuation', async()=>{
  let resume,mutations=0;
  const pending = new Promise(r=>{resume=r;});
  let pass=0;
  const data=await scanSignals(plan,async(s,t)=>{
    if (!pass++) {
      await pending;
      await command(()=>{mutations++;});
    }
    return success(s,t);
  });
  resume();
  await sleep(10);
  assert.equal(mutations,0);
  assert.equal(data.checked,3);
  assert.equal(data.attempts.length,4);
  assert.equal(data.attempts[0].status,'timeout');
});

test('do not probe past an outstanding mutation, require two stable samples after acknowledgement',async()=>{
  let probes=0;
  const probe=async()=>({symbol:'DEMO:B',resolution:++probes===1?'60':'240',loaded:true,settled:true});
  assert.equal(await recoverChart({pending:stuck(),switchId:'id'},probe,50),false);
  assert.equal(probes,0);
  assert.equal(await recoverChart({pending:Promise.resolve(),switchId:'id'},probe,1000),true);
  assert.equal(probes,3);
});

test('only one retry across multiple transient error types and no retry on denied or unknown symbols',async()=>{
  const r=await scanSignals(plan,async s=>{
    if (s===plan.symbols[0]) throw Error('Permission denied while loading Marker');
    if (s===plan.symbols[1]) throw Object.assign(Error('Symbol not found'),{code:'invalid_symbol'});
    throw Error('Signals changing');
  });
  assert.deepEqual(r.failures.map(f=>f.attempts),[1,1,2]);
  assert.equal(r.checked,0);
  assert.doesNotMatch(brief(r),/无信号/);
});

test('cancellation interrupts a hung read and never runs the retry queue',async()=>{
  const controller=new AbortController();
  const calls=[];
  const task=scanSignals({...plan,signal:controller.signal},async s=>{
    calls.push(s);
    if(calls.length===1) throw Error('Chart changed');
    setTimeout(()=>controller.abort(),10);
    return stuck();
  });
  await assert.rejects(task,/cancelled/);
  assert.deepEqual(calls,plan.symbols.slice(0,2));
});

test('external scheduler can own retries without a nested second pass',async()=>{
  const r=await scanSignals({...plan,retry:false},async()=>{throw Error('Chart changed');});
  assert.deepEqual(r.failures.map(f=>f.attempts),[1,1,1]);
  assert.equal(r.attempts.length,3);
});

for (const jump of [3407268,-60000]) {
  test('wall clock step invalidates earlier hits and prevents retries: '+jump,async t=>{
    const now=Date.now;
    let step=0, mutations=0;
    t.mock.method(Date,'now',()=>now()+step);
    const r=await scanSignals(plan,async(s,tf)=>{
      if(s===plan.symbols[1]) {
        context().browser=true;
        step=jump;
        await command(()=>mutations++);
      }
      return success(s,tf);
    });
    assert.equal(mutations,0);
    assert.equal(r.interrupted,true);
    assert.equal(r.unsafe,true);
    assert.equal(r.success,false);
    assert.equal(r.checked,0);
    assert.equal(r.hits.length+r.candles.length,0);
    assert.deepEqual(r.failures.map(f=>f.stage),['invalidated','invalidated','skipped']);
    assert.deepEqual(r.attempts.map(a=>a.status),['ok','interrupted']);
    assert.ok(Math.abs(r.drift_ms-jump)<100);
    assert.match(brief(r),/已作废/);
    assert.doesNotMatch(brief(r),/无信号|超卖/);
  });
}

test('both a delayed success and a transient error after clock jump invalidate the scan',async t=>{
  const now=Date.now;
  let step=0;
  t.mock.method(Date,'now',()=>now()+step);
  for (const fails of [false,true]) {
    const r=await scanSignals(plan,async(s,tf)=>{
      step+=3407268;
      if (fails) throw Error('Timed out waiting for chart');
      return success(s,tf);
    });
    assert.equal(r.code,'CLOCK_DISCONTINUITY');
    assert.equal(r.hits.length,0);
    assert.equal(r.attempts.length,1);
    assert.ok(r.attempts[0].wall_ms>=3407268);
  }
  const next=await scanSignals(plan,success);
  assert.equal(next.success,true);
  assert.equal(next.checked,3);
});
