import test from 'node:test';
import assert from 'node:assert/strict';
import { fresh,nextRound,parseWatch,preset,roundAt,stamp } from '../src/schedule.js';

const at = text=>Date.parse(text);
const list = (config,from,hours)=>{
  const out=[];
  for (let t=at(from);t<at(from)+hours*3600000;t+=60000) { const r=roundAt(config,t); if (r) out.push(r); }
  return out;
};

test('crypto runs every UTC hour, 4H joins the same round without duplicate pairs',()=>{
  const c=parseWatch(preset('crypto','Asia/Shanghai'));
  const day=list(c,'2027-01-02T00:00:00Z',24);
  assert.equal(day.length,24);
  assert.deepEqual(day.filter(r=>r.groups.length===2).map(r=>new Date(r.time).getUTCHours()),[0,4,8,12,16,20]);
  assert.equal(day[0].expected,6);
  const twice=parseWatch({jobs:[{name:'a',symbols:['X:A','X:B'],timeframes:['1H'],every:'1h'},{name:'b',symbols:['X:B'],timeframes:['1H'],every:'1h'}]});
  assert.equal(roundAt(twice,at('2027-01-02T00:00:00Z')).expected,2);
});
test('stock times follow New York through daylight saving, weekdays only',()=>{
  const c=parseWatch(preset('stocks','Asia/Shanghai'));
  const utc=from=>list(c,from,24).map(r=>new Date(r.time).toISOString().slice(11,16));
  assert.deepEqual(utc('2027-01-04T05:00:00Z'),['15:30','16:30','17:30','18:30','19:30','20:30','21:00']);
  assert.deepEqual(utc('2027-07-05T04:00:00Z'),['14:30','15:30','16:30','17:30','18:30','19:30','20:00']);
  assert.equal(list(c,'2027-01-02T05:00:00Z',48).length,0);
});
test('a repeated local hour runs once, a skipped one not at all',()=>{
  const c=parseWatch({timezone:'America/New_York',jobs:[{name:'a',symbols:['X:A'],timeframes:['D'],at:['01:30','02:30']}]});
  const times=from=>list(c,from,24).map(r=>stamp(r.time,'America/New_York').slice(11));
  assert.deepEqual(times('2027-11-07T04:00:00Z'),['01:30','02:30']);
  assert.deepEqual(times('2027-03-14T05:00:00Z'),['01:30']);
});
test('the next round skips a weekend and is null when nothing is due',()=>{
  const c=parseWatch(preset('stocks','UTC'));
  assert.equal(new Date(nextRound(c,at('2027-01-01T21:00:00Z')).time).toISOString(),'2027-01-04T15:30:00.000Z');
  assert.equal(nextRound(c,at('2027-01-02T00:00:00Z'),1),null);
});
test('every mistake is named in plain words',()=>{
  const bad=(extra,pattern)=>assert.throws(()=>parseWatch({jobs:[{name:'甲',symbols:['X:A'],timeframes:['1H'],every:'1h',...extra}]}),pattern);
  bad({symbols:'没有'},/任务「甲」：找不到列表/);
  bad({symbols:['BTC']},/要带交易所/);
  bad({every:undefined},/every 和 at 要写一个/);
  bad({at:['07:30']},/every 和 at 要写一个/);
  bad({every:'7m'},/整除一天/);
  bad({every:'3m'},/至少 5m/);
  bad({days:'weekdays'},/days 只能和 at/);
  bad({every:undefined,at:['7:30']},/07:30/);
  bad({timeframes:['2H']},/jobs\[1\]\.timeframes\[1\].*1H/);
  bad({timezone:'PST'},/城市时区/);
  bad({symbol:'x'},/不认识的设置 symbol/);
  assert.throws(()=>parseWatch({}),/至少写一个扫描任务/);
});
test('old candles are not news, a session close counts by its real end',()=>{
  const now=at('2027-01-04T21:00:10Z'), hit={symbol:'X:A',timeframe:'1H',confirmed:true};
  const open=at('2027-01-04T20:30:00Z')/1000;
  assert.equal(fresh({...hit,time:open},[{symbol:'X:A',timeframe:'1H',open_time:open,close_time:at('2027-01-04T21:00:00Z')/1000}],now),true);
  assert.equal(fresh({...hit,time:at('2026-12-31T20:30:00Z')/1000},[],now),false);
  assert.equal(fresh({...hit,time:0,confirmed:false},[],now),true);
});
