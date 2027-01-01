import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chunks,readPush,send } from '../src/push.js';

const temp=t=>{ const dir=mkdtempSync(join(tmpdir(),'tv-push-')); t.after(()=>rmSync(dir,{recursive:true,force:true})); return dir; };
const message={kind:'signals',label:'币 1H',at:'2027-01-01 12:00',brief:'**重点**  \n🟢 BTC'};
const reply=(status,body={})=>({status,ok:status<300,json:async()=>body});
const wait=async()=>{};
const hook={type:'webhook',url:'https://example.test/x',secret:'k',header:'X-TV-Watch-Signature'};

test('settings are read privately, problems never show a value',t=>{
  const dir=temp(t), file=join(dir,'push.env'), config=type=>({push:{type}});
  assert.equal(readPush(config('none'),dir),null);
  assert.throws(()=>readPush(config('webhook'),dir),/缺少推送设置文件/);
  writeFileSync(file,'PUSH_TOKEN=private\nPUSH_CHAT_ID=\n',{mode:0o600});
  assert.throws(()=>readPush(config('telegram'),dir),e=>/PUSH_CHAT_ID/.test(e.message) && !/private/.test(e.message));
  writeFileSync(file,'PUSH_URL=http://example.test/secret');
  assert.throws(()=>readPush(config('discord'),dir),e=>/https/.test(e.message) && !/secret/.test(e.message));
  writeFileSync(file,'export WEBHOOK_URL="https://example.test/x"\nWEBHOOK_SECRET=k\n');
  assert.equal(readPush(config('webhook'),dir).secret,'k');
});
test('each channel gets its own format, webhook body is signed',async()=>{
  const seen=[];
  const fetcher=async(url,o)=>{seen.push({url,...o,data:JSON.parse(o.body)});return reply(200,{ok:true,code:0});};
  await send(hook,message,{fetcher});
  const [,time,sign]=seen[0].headers['X-TV-Watch-Signature'].match(/^t=(\d+),v1=(\w+)$/);
  assert.equal(sign,createHmac('sha256','k').update(time+'.'+seen[0].body).digest('hex'));
  assert.deepEqual(Object.keys(seen[0].data),['kind','brief','scan_label','scanned_at']);
  await send({type:'telegram',token:'T',chat:'7'},message,{fetcher});
  assert.deepEqual([seen[1].data.chat_id,seen[1].data.text],['7','重点\n🟢 BTC']);
  await send({type:'discord',url:'https://d.test'},message,{fetcher});
  assert.deepEqual(seen[2].data.allowed_mentions,{parse:[]});
  await send({type:'feishu',url:'https://f.test'},message,{fetcher});
  assert.equal(seen[3].data.msg_type,'text');
});
test('only certain non-delivery is tried again, a doubtful one never',async()=>{
  const run=async(steps,push=hook)=>{
    let n=0;
    const fetcher=async()=>{const s=steps[Math.min(n++,steps.length-1)]; if (s instanceof Error) throw s; return s;};
    return [(await send(push,message,{fetcher,wait})).state,n];
  };
  const fault=code=>Object.assign(TypeError('fetch failed https://secret'),{cause:{code}});
  assert.deepEqual(await run([fault('ENOTFOUND'),reply(200)]),['sent',2]);
  assert.deepEqual(await run([reply(429)]),['failed',3]);
  assert.deepEqual(await run([reply(404)]),['failed',1]);
  assert.deepEqual(await run([fault('ECONNRESET')]),['unknown',1]);
  assert.deepEqual(await run([Object.assign(Error(),{name:'TimeoutError'})]),['unknown',1]);
  assert.deepEqual(await run([reply(502)]),['unknown',1]);
  assert.deepEqual(await run([reply(200,{code:19001})],{type:'feishu',url:'https://f.test'}),['failed',1]);
  assert.deepEqual(await run([reply(200,{code:0})],{type:'feishu',url:'https://f.test'}),['sent',1]);
  assert.deepEqual(await send(null,message),{state:'saved'});
});
test('an expired signal is not sent, long text is split without loss',async()=>{
  let n=0;
  assert.equal((await send(hook,message,{valid:()=>false,fetcher:async()=>{n++;}})).state,'failed');
  assert.equal(n,0);
  const waits=[];
  const late=await send(hook,message,{valid:()=>waits.length<5,wait:async ms=>{waits.push(ms);},fetcher:async()=>reply(503)});
  assert.deepEqual([late.state,late.reason,waits.length],['failed','已过期',5]);
  const text=Array.from({length:300},(_,i)=>'行'+i).join('\n')+'\n'+'x'.repeat(250);
  const parts=chunks(text,100);
  assert.ok(parts.every(p=>p.length<=100));
  assert.equal(parts.join('').replaceAll('\n',''),text.replaceAll('\n',''));
});
