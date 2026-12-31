import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { recordScan, checkSlots, readJournal } from '../src/health.js';

const first = Date.parse('2026-12-31T00:00:00-08:00');
const minute = 60000, hour = 60 * minute;
const plan = {first, interval: hour, grace: 10 * minute};
const options = {symbols:['PRIVATE','PRIVATE'], timeframes:['1H','4H']};
const success = {success:true, checked:2, failures:[], hits:[]};
function journal(t) {
  const dir = mkdtempSync(join(tmpdir(),'scan-health-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return join(dir,'status.log');
}
function scan(file, at, result = success) {
  return recordScan(options, async () => result, file, () => at);
}

test('after an overnight shutdown the next success does not erase six missing hourly scans', async t => {
  const file = journal(t);
  await scan(file, first);
  const now = first + 7*hour + 34*minute;
  await scan(file,first+7*hour+4*minute);
  const report = checkSlots(readJournal(file), {...plan, now});
  assert.equal(report.due,8);
  assert.equal(report.issues.length,6);
  assert.ok(report.issues.every(x=>x.status==='missing'));
  assert.equal(report.issues[0].due,'2026-12-31T09:00:00.000Z');
  assert.equal(report.issues.at(-1).due,'2026-12-31T14:00:00.000Z');
  // A separate 07:30 schedule with a 4-minute startup delay is within its grace.
  const halfHourFile = journal(t);
  await scan(halfHourFile, now);
  assert.equal(checkSlots(readJournal(halfHourFile), {...plan, first:now-4*minute, now:now+7*minute}).status,'ok');
  assert.equal(checkSlots(readJournal(halfHourFile), {...plan, first:first+7*hour, now}).issues[0].status,'late');
});

test('empty hits can succeed, but failures, partial coverage and interrupted runs are observable', async t => {
  const file = journal(t);
  assert.equal(await scan(file,first),success);
  await scan(file,first+hour,{...success, checked:1});
  await assert.rejects(recordScan(options,async()=>{throw Error('sensitive')},file,()=>first+2*hour),/sensitive/);
  const rows=readJournal(file);
  rows.push({...rows[0],started:first+3*hour,at:first+3*hour});
  assert.deepEqual(checkSlots(rows,{...plan,now:first+4*hour}).issues.map(i=>i.status),
    ['incomplete','failed','unfinished']);
  assert.doesNotMatch(readFileSync(file,'utf8'),/PRIVATE|sensitive/);
});

test('a scan that finishes after the deadline is late and cannot satisfy the next slot', async t => {
  const file = journal(t);
  let n = 0;
  await recordScan(options, async()=>success, file, ()=>first+(n++ < 2 ? 0 : 61*minute));
  const rows = readJournal(file);
  assert.equal(checkSlots(rows,{...plan,now:first-minute}).status,'pending');
  assert.equal(checkSlots(rows,{...plan,now:first+minute}).status,'pending');
  assert.deepEqual(checkSlots(rows,{...plan,now:first+2*hour}).issues.map(i=>i.status),['late','missing']);
  assert.equal(checkSlots(rows,{...plan,now:first+200*hour}).due,48);
});

test('a same-slot retry resolves a failed attempt and a disabled journal has no side effects', async t => {
  const file=journal(t);
  await scan(file,first,{...success,success:false,failures:[{}]});
  await scan(file,first+minute);
  assert.equal(checkSlots(readJournal(file),{...plan,now:first+hour}).status,'ok');
  assert.equal(await recordScan(options,async()=>success,undefined,()=>assert.fail()),success);
});

test('standalone checker fails closed for a missing or corrupt file and reports a missed slot offline', async t => {
  const file = journal(t);
  const start = Date.now()-75*minute;
  const run = () => spawnSync(process.execPath,['health.js','--first',new Date(start).toISOString(),
    '--every','60','--grace','10'],{env:{...process.env,TV_HEALTH_FILE:file},encoding:'utf8'});
  assert.equal(run().status,2);
  writeFileSync(file,'broken');
  assert.equal(JSON.parse(run().stdout).status,'unknown');
  writeFileSync(file,'');
  await scan(file,start);
  const report=run();
  assert.equal(report.status,1);
  assert.equal(JSON.parse(report.stdout).issues[0].status,'missing');
});
