import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// Secrets live in one private file outside the repository. They are never
// logged, and error texts from fetch are dropped because they can hold URLs.
export const envFile = (config,dir) => config.push.env_file ?? join(dir,'push.env');
const plain = text => text.replaceAll('**','').replace(/ +$/gm,'').replace(/<br>/g,'');
const needs = {webhook:['PUSH_URL'],discord:['PUSH_URL'],feishu:['PUSH_URL'],telegram:['PUSH_TOKEN','PUSH_CHAT_ID']};

export const template = type => [
  '# 推送设置。只保存在这台电脑上，不要发到聊天里，也不要提交到 GitHub。',
  ...(type==='telegram' ? ['# 机器人的 token 和接收消息的 chat id','PUSH_TOKEN=','PUSH_CHAT_ID='] : ['# 接收消息的 webhook 地址','PUSH_URL=']),
  ...(type==='webhook' ? ['# 可选：签名密钥','PUSH_SECRET='] : []),'',
].join('\n');

export function readPush(config,dir) {
  const {type} = config.push;
  if (type==='none') return null;
  const file = envFile(config,dir);
  if (!existsSync(file)) throw Error('缺少推送设置文件 '+file);
  const values = {};
  for (const line of readFileSync(file,'utf8').split('\n')) {
    const match = line.match(/^\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*?)\s*$/);
    // WEBHOOK_* is accepted so an existing private watch can keep its file.
    if (match) values[match[1].replace(/^WEBHOOK_/,'PUSH_')] = match[2].replace(/^(["'])(.*)\1$/,'$2');
  }
  const missing = needs[type].filter(key=>!values[key]);
  if (missing.length) throw Error('请在 '+file+' 里填写 '+missing.join('、'));
  if (values.PUSH_URL) {
    let url;
    try { url = new URL(values.PUSH_URL); } catch { throw Error('PUSH_URL 不是有效的网址'); }
    if (url.protocol!=='https:' && !['127.0.0.1','localhost','[::1]'].includes(url.hostname)) throw Error('PUSH_URL 必须以 https 开头');
  }
  const shared = process.platform!=='win32' && (statSync(file).mode & 0o077)!==0;
  return {type,url:values.PUSH_URL,secret:values.PUSH_SECRET,header:values.PUSH_SIG_HEADER || 'X-TV-Watch-Signature',
    token:values.PUSH_TOKEN,chat:values.PUSH_CHAT_ID,shared};
}

export function chunks(text,limit) {
  const parts = [];
  let current = '';
  for (let line of text.split('\n')) {
    while (line.length>limit) {
      if (current) { parts.push(current); current=''; }
      parts.push(line.slice(0,limit));
      line = line.slice(limit);
    }
    if (current.length+line.length+1>limit) { parts.push(current); current=''; }
    current += (current ? '\n' : '')+line;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function requests(push,message) {
  const {type,url,token,chat,secret,header} = push;
  const json = (target,body,extra={})=>({url:target,body:JSON.stringify(body),extra});
  if (type==='telegram') return chunks(plain(message.brief),4000).map(text=>
    json('https://api.telegram.org/bot'+token+'/sendMessage',{chat_id:chat,text,disable_web_page_preview:true}));
  if (type==='discord') return chunks(message.brief,1900).map(content=>json(url,{content,allowed_mentions:{parse:[]}}));
  if (type==='feishu') return chunks(plain(message.brief),15000).map(text=>json(url,{msg_type:'text',content:{text}}));
  const body = JSON.stringify({kind:message.kind,brief:message.brief,scan_label:message.label,scanned_at:message.at});
  const time = Math.floor(Date.now()/1000);
  return [{url,body,extra:secret ? {[header]:'t='+time+',v1='+createHmac('sha256',secret).update(time+'.'+body).digest('hex')} : {}}];
}

// These fail before the request leaves, so trying again cannot send it twice.
const unsent = new Set(['ECONNREFUSED','ENOTFOUND','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH','UND_ERR_CONNECT_TIMEOUT','CERT_HAS_EXPIRED']);
async function once(push,request,fetcher,timeout) {
  try {
    const response = await fetcher(request.url,{method:'POST',redirect:'error',body:request.body,
      headers:{'Content-Type':'application/json',...request.extra},signal:AbortSignal.timeout(timeout)});
    const {status,ok} = response;
    if (!ok) return {state:[502,504].includes(status) ? 'unknown' : 'failed',reason:'HTTP '+status,again:status===429 || [500,503].includes(status)};
    // Feishu and Telegram can refuse a message inside a 200 reply.
    if (push.type==='feishu' || push.type==='telegram') {
      const reply = await response.json().catch(()=>null);
      const accepted = push.type==='telegram' ? reply?.ok===true : (reply?.code ?? reply?.StatusCode)===0;
      if (!accepted) return {state:reply ? 'failed' : 'unknown',reason:'对方拒收'};
    }
    return {state:'sent',reason:'HTTP '+status};
  } catch (error) {
    const code = error.cause?.code;
    if (unsent.has(code)) return {state:'failed',reason:code,again:true};
    return {state:'unknown',reason:error.name==='TimeoutError' ? '等待回应超时' : code || '连接中断'};
  }
}

// sent: accepted. failed: certainly not accepted, may be offered again.
// unknown: may have arrived, so it is never repeated.
export async function send(push,message,{valid,fetcher=fetch,wait=sleep,timeout=15000}={}) {
  if (!push) return {state:'saved'};
  // Signals have a deadline and may wait out a short outage. Notices must not
  // hold up the next round.
  const pauses = valid ? [0,2000,5000,30000,60000,120000] : [0,2000,5000];
  let delivered = 0;
  for (const request of requests(push,message)) {
    let result;
    for (const pause of pauses) {
      if (pause) await wait(pause);
      if (valid && !valid()) { result={state:'failed',reason:'已过期'}; break; }
      result = await once(push,request,fetcher,timeout);
      if (!result.again) break;
    }
    const {state,reason} = result;
    if (state!=='sent') return {state:delivered ? 'unknown' : state,reason};
    delivered++;
  }
  return {state:'sent'};
}
