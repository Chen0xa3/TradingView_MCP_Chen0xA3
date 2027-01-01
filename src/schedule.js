import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';

// Calendar for the built-in watch. Everything here is pure: no clock, no chart.
export const MINUTE = 60000;
const DAY = 1440;
const names = ['sun','mon','tue','wed','thu','fri','sat'];
const order = ['1H','4H','D'];
export const span = {'1H':60*MINUTE,'4H':240*MINUTE,D:DAY*MINUTE};
export const local = new URL('../watch.local.json',import.meta.url);

const text = message => z.string({error:message});
const symbol = text('标的要写成文字').trim().toUpperCase()
  .regex(/^[A-Z0-9_]+:[A-Z0-9_.!-]+$/,'标的要带交易所，例如 BINANCE:BTCUSDT.P 或 NASDAQ:NVDA');
const symbols = z.array(symbol,{error:'请写成列表，例如 ["BINANCE:BTCUSDT.P"]'}).min(1,'至少写一个标的').max(50,'一份列表最多 50 个标的');
const zone = text('时区要写成文字').refine(value=>{
  try { new Intl.DateTimeFormat('en',{timeZone:value}); return /^(UTC|[A-Za-z_]+\/[\w+./-]+)$/.test(value); }
  catch { return false; }
},'请使用城市时区，例如 Asia/Shanghai 或 America/New_York');
const job = z.strictObject({
  name:text('每个任务都要有名字').trim().min(1,'每个任务都要有名字').max(40,'名字最多 40 个字'),
  symbols:z.union([z.string(),symbols],{error:'请填列表名，或直接写标的列表'}),
  timeframes:z.array(z.enum(order,{error:'周期只支持 "1H"、"4H"、"D"'}),{error:'请写成列表，例如 ["1H"]'}).min(1,'至少写一个周期'),
  every:text('写法如 "1h"、"4h"、"30m"').regex(/^[1-9]\d{0,3}[mhd]$/,'写法如 "1h"、"4h"、"30m"').optional(),
  at:z.array(text('时间写法如 "07:30"').regex(/^([01]\d|2[0-3]):[0-5]\d$/,'时间写法如 "07:30"'),{error:'请写成列表，例如 ["07:30"]'}).min(1,'至少写一个时间').optional(),
  days:z.union([z.enum(['everyday','weekdays']),z.array(z.enum(names)).min(1)],
    {error:'可用 "everyday"、"weekdays"，或 ["mon","tue"] 这样的列表'}).optional(),
  timezone:zone.optional(),
});
const schema = z.strictObject({
  timezone:zone.default('UTC'),
  open:z.boolean({error:'只能是 true 或 false'}).default(false),
  lists:z.record(z.string(),symbols).default({}),
  jobs:z.array(job,{error:'请至少写一个扫描任务'}).min(1,'请至少写一个扫描任务').max(30,'最多 30 个任务'),
  push:z.strictObject({
    type:z.enum(['none','webhook','telegram','discord','feishu'],{error:'可用 none、webhook、telegram、discord、feishu'}),
    env_file:z.string().startsWith('/','请写绝对路径').optional(),
  }).default({type:'none'}),
  interrupted_alerts:z.boolean({error:'只能是 true 或 false'}).default(true),
});

const minutes = value => Number(value.slice(0,-1)) * {m:1,h:60,d:DAY}[value.at(-1)];

export function parseWatch(input) {
  const result = schema.safeParse(input);
  const problems = result.success ? [] : result.error.issues.map(issue=>{
    const where = issue.path.reduce((path,key)=>path + (typeof key==='number' ? '['+(key+1)+']' : (path ? '.' : '') + String(key)),'');
    const what = issue.code==='unrecognized_keys' ? '不认识的设置 '+issue.keys.join('、') : issue.message;
    return (where ? where+'：' : '')+what;
  });
  if (result.success) {
    const {lists,jobs} = result.data;
    const seen = new Set();
    for (const {name,symbols:list,every,at,days} of jobs) {
      const fail = message=>problems.push('任务「'+name+'」：'+message);
      if (seen.has(name)) fail('名字重复');
      seen.add(name);
      if (typeof list==='string' && !Object.hasOwn(lists,list)) fail('找不到列表 '+list);
      if (Boolean(every)===Boolean(at)) fail('every 和 at 要写一个，也只能写一个');
      if (every && (minutes(every)<5 || DAY%minutes(every))) fail('every 至少 5m，并且要能整除一天，例如 15m、1h、4h、1d');
      if (every && days) fail('days 只能和 at 一起用');
    }
  }
  if (problems.length) throw Object.assign(Error(problems.join('\n')),{problems});
  const {lists,...rest} = result.data;
  return {...rest,jobs:rest.jobs.map(({symbols:list,every,at,days='everyday',timezone=rest.timezone,...item})=>({
    ...item,timezone,symbols:[...new Set(typeof list==='string' ? lists[list] : list)],
    ...(every ? {every:minutes(every)} : {at:new Set(at),
      days:new Set(days==='everyday' ? names : days==='weekdays' ? names.slice(1,6) : days)}),
  }))};
}

export function readWatch(file = local) {
  if (!existsSync(file)) throw Object.assign(Error('还没有盯盘设置，请先运行 npm run watch -- init'),{code:'NO_CONFIG'});
  let data;
  try { data = JSON.parse(readFileSync(file,'utf8')); }
  catch (error) { throw Error('watch.local.json 格式有误，请检查逗号、引号和括号（'+error.message.split('\n')[0]+'）'); }
  return parseWatch(data);
}

const formats = new Map(), recent = new Map();
export function wall(time,timezone) {
  // Jobs in one timezone ask for the same minute again and again.
  const cached = recent.get(timezone);
  if (cached?.time===time) return cached.value;
  if (!formats.has(timezone)) formats.set(timezone,new Intl.DateTimeFormat('en-US',{timeZone:timezone,hourCycle:'h23',
    year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',weekday:'short'}));
  const p = Object.fromEntries(formats.get(timezone).formatToParts(time).map(x=>[x.type,x.value]));
  const value = {date:p.year+'-'+p.month+'-'+p.day,time:p.hour+':'+p.minute,day:p.weekday.toLowerCase()};
  recent.set(timezone,{time,value});
  return value;
}
export const stamp = (time,timezone) => { const p=wall(time,timezone); return p.date+' '+p.time; };

// `every` is aligned to UTC, which is how 24h markets anchor 1H and 4H bars.
// `at` is a local clock time. When clocks go back, only the first one counts.
function starts(item,time) {
  if (item.every) return (time/MINUTE)%item.every===0;
  const here = wall(time,item.timezone);
  if (!item.at.has(here.time) || !item.days.has(here.day)) return false;
  const earlier = wall(time-60*MINUTE,item.timezone);
  return earlier.date!==here.date || earlier.time!==here.time;
}

// One round per minute at most: jobs due together are merged by timeframe.
export function roundAt(config,time) {
  const due = config.jobs.filter(item=>starts(item,time));
  if (!due.length) return null;
  const groups = order.map(tf=>({tf,symbols:[...new Set(due.filter(x=>x.timeframes.includes(tf)).flatMap(x=>x.symbols))]}))
    .filter(group=>group.symbols.length);
  return {time,names:due.map(x=>x.name),groups,expected:groups.reduce((n,g)=>n+g.symbols.length,0)};
}

export function nextRound(config,after,days = 8) {
  const first = Math.floor(after/MINUTE)*MINUTE+MINUTE;
  for (let time=first; time<first+days*DAY*MINUTE; time+=MINUTE) {
    const round = roundAt(config,time);
    if (round) return round;
  }
  return null;
}

// A bar that ended long ago (holiday, closed market, frozen feed) is not news.
// The latest candle carries its real close. Older bars use their nominal end.
export function fresh(hit,candles,now) {
  if (!hit.confirmed) return true;
  const latest = candles.find(c=>c.symbol===hit.symbol && c.timeframe===hit.timeframe && c.open_time===hit.time);
  const end = latest?.close_time ? latest.close_time*1000 : hit.time*1000+span[hit.timeframe];
  return now-end <= Math.max(span[hit.timeframe],120*MINUTE);
}

const crypto = ['BINANCE:BTCUSDT.P','BINANCE:ETHUSDT.P','BINANCE:SOLUSDT.P'];
const stocks = ['NASDAQ:NVDA','NASDAQ:AAPL','NASDAQ:TSLA'];
const cryptoJobs = [
  {name:'币 1H',symbols:'crypto',timeframes:['1H'],every:'1h'},
  {name:'币 4H',symbols:'crypto',timeframes:['4H'],every:'4h'},
];
const stockJobs = [
  {name:'美股 1H',symbols:'stocks',timeframes:['1H'],days:'weekdays',timezone:'America/New_York',
    at:['10:30','11:30','12:30','13:30','14:30','15:30','16:00']},
  {name:'美股 4H',symbols:'stocks',timeframes:['4H'],days:'weekdays',timezone:'America/New_York',at:['13:30','16:00']},
];
export function preset(kind,timezone,push = 'none') {
  const parts = {crypto:[{crypto},cryptoJobs],stocks:[{stocks},stockJobs],both:[{crypto,stocks},[...cryptoJobs,...stockJobs]]}[kind];
  if (!parts) throw Error('--preset 可用 crypto、stocks、both');
  const config = {timezone,open:true,lists:parts[0],jobs:parts[1],push:{type:push},interrupted_alerts:true};
  parseWatch(config);
  return config;
}
