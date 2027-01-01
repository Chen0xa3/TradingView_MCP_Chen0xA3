import test from 'node:test';
import assert from 'node:assert/strict';
import { monitorGroups } from '../src/groups.js';
import { scanSignals } from '../src/signals.js';
import { recordScan, readJournal, checkSlots } from '../src/health.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const groups=[{tf:'1H',symbols:['TEST:A','TEST:B']},{tf:'4H',symbols:['TEST:B']},
  {tf:'1H',symbols:['TEST:B']},{tf:'D',symbols:['TEST:C']}];
const good=async options=>scanSignals(options,async(symbol,timeframe)=>({
  symbol,timeframe,resolution:timeframe,rows:[{time:1,closeTime:2,confirmed:true,signals:['超卖']}]}));

test('external groups preserve exact pairs, no cross product, no duplicate attempts',async()=>{
  const data=await monitorGroups(groups,{run:good,expiresAt:Date.now()+30000});
  assert.equal(data.success,true);
  assert.deepEqual(data.attempts.map(a=>a.symbol+'/'+a.timeframe),['TEST:A/1H','TEST:B/1H','TEST:B/4H','TEST:C/D']);
});

test('external round discards earlier groups after pause, following slot is independent',async t=>{
  const now=Date.now;
  let offset=0,calls=0;
  t.mock.method(Date,'now',()=>now()+offset);
  const run=async opts=>{
    if (++calls===2) offset=3407268;
    return good(opts);
  };
  const r=await monitorGroups(groups,{run,expiresAt:Date.now()+720000});
  assert.equal(calls,2);
  assert.equal(r.code,'CLOCK_DISCONTINUITY');
  assert.equal(r.hits.length+r.candles.length+r.checked,0);
  assert.equal(r.failures.length,4);
  assert.equal(r.failures.at(-1).stage,'skipped');
  offset=3600000;
  const next=await monitorGroups(groups,{run,expiresAt:Date.now()+720000});
  assert.equal(next.success,true);
  assert.equal(next.checked,4);
  assert.equal(calls,5);
});

test('external deadline rejects a stale final response even without detectable clock step',async t=>{
  let delta=0;
  const now=Date.now;
  t.mock.method(Date,'now',()=>now()+delta);
  const run=async opts=>{ const result=await good(opts);delta+=2000;return result; };
  const r=await monitorGroups(groups,{run,expiresAt:Date.now()+1500});
  assert.equal(r.code,'SLOT_EXPIRED');
  assert.equal(r.hits.length,0);
  assert.equal(r.attempts.length,2);
  const stale=await monitorGroups(groups,{run,expiresAt:Date.now()-1});
  assert.equal(stale.attempts.length,0);
});

test('unsafe or failed restoration blocks later groups without running a second scan',async()=>{
  for (const fault of [{unsafe:true},{restore:{ok:false}}]) {
    let calls=0;
    const run=async opts=>{calls++;return {...await good(opts),...fault,success:false};};
    const r=await monitorGroups(groups,{run,expiresAt:Date.now()+30000});
    assert.equal(r.success,false);
    assert.equal(r.unsafe,true);
    assert.equal(r.restore.ok,false);
    assert.equal(calls,1);
    assert.deepEqual(r.failures.map(f=>f.stage),['skipped','skipped']);
  }
});

test('a clock rollback cannot invalidate the journal for future checks',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'tv-journal-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'journal');
  let now=1000000;
  await recordScan({symbols:['TEST:A'],timeframes:['1H']},async()=>{
    now-=60000;
    return {success:false,checked:0};
  },file,()=>now);
  const r=checkSlots(readJournal(file),{first:1000000,interval:3600000,grace:60000,now:1060000});
  assert.equal(r.issues[0].status,'incomplete');
});
