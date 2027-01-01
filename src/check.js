import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { occupied } from './guard.js';
import { readPush } from './push.js';
import { files, history, lastStatus, probeChart } from './rounds.js';
import { MINUTE, nextRound, readWatch, stamp } from './schedule.js';
import { doctor } from './service.js';
import { load } from './watch.js';

const channels = {webhook:'自定义 webhook',telegram:'Telegram',discord:'Discord',feishu:'飞书'};
const launches = {service:'系统服务',background:'后台程序',foreground:'前台程序'};

// Answer "is it working, and if not, what do I do" in plain words.
export async function check(port,dir,{now=Date.now(),chart=probeChart,host=doctor,file}={}) {
  const items = [];
  const add = (level,text,fix)=>items.push({level,text,...(fix ? {fix} : {})});
  let watch;
  try {
    watch = readWatch(file);
    const upcoming = [];
    for (let at=now, round; upcoming.length<3 && (round=nextRound(watch,at)); at=round.time) upcoming.push(round);
    add(upcoming.length ? 'ok' : 'warn','设置正确，共 '+watch.jobs.length+' 个任务。'+(upcoming.length ? '接下来：'+upcoming.map(r=>
      stamp(r.time,watch.timezone).slice(5)+' '+r.names.join('＋')+'（'+r.expected+' 组）').join('，') : ''),
    upcoming.length ? null : '接下来 8 天没有要扫的时间，请检查 watch.local.json 里的 at 和 days。');
    const tight = upcoming.find(round=>{
      const room = Math.min(12*MINUTE,(nextRound(watch,round.time,1)?.time ?? Infinity)-round.time);
      return round.expected*4000>room;
    });
    if (tight) add('warn','「'+tight.names.join('＋')+'」一轮有 '+tight.expected+' 组，可能来不及扫完。','减少标的，或者把时间错开。');
  } catch (error) {
    add('bad',error.code==='NO_CONFIG' ? '还没有盯盘设置。' : '设置文件有误：\n'+error.message,
      error.code==='NO_CONFIG' ? '运行 npm run watch -- init' : '改好 watch.local.json 后再运行一次 check。');
  }
  if (watch) try {
    const push = readPush(watch,dir);
    if (!push) add('warn','没有设置推送，信号只保存在这台电脑上。','要推送到手机，请在 watch.local.json 里设置 push。');
    else add(push.shared ? 'warn' : 'ok','推送设置齐全（'+channels[push.type]+'）。',push.shared ? '推送设置文件别的用户也能读，请把权限改成 600。' : null);
  } catch (error) { add('bad',error.message,'填好后运行 npm run watch -- test --push 发一条测试消息。'); }

  const view = await chart(port,false);
  if (view.ready) add('ok','图表和两个 1012 指标都正常。');
  else if (occupied('chart-'+port)) add('ok','图表正在被使用（可能正在扫描）。');
  else add('bad','图表有问题：'+(view.reason ?? '没有准备好'),'处理好图表后再运行一次 check。用专用 Chrome 时可运行 npm run setup -- --open。');

  const last = lastStatus(dir), running = occupied('owner',dir), plan = join(dir,'plan.json');
  const planned = existsSync(plan) ? load(plan) : null;
  if (planned && !planned.calendar) add('warn','旧的定时计划还在使用，时间表没有生效。','先运行 npm run watch -- disable，再运行 npm run watch -- start。');
  else if (!running) add('bad',last.calendar && last.result!=='stopped' ? '盯盘意外退出了。' : '盯盘没有运行。','运行 npm run watch -- start');
  else if (!last.calendar) add('warn','正在运行的是另一种盯盘模式。','不要同时启动两套。');
  else if (now-last.at>15*MINUTE) add('bad','盯盘程序还在，但已经 '+Math.round((now-last.at)/MINUTE)+' 分钟没有动静。','电脑可能刚恢复。一分钟后再检查，仍然这样就先 stop 再 start。');
  else add('ok','盯盘正在运行（'+(launches[last.launch] ?? last.launch)+'）。');

  const rounds = history(dir);
  if (!rounds) add('bad','扫描记录文件损坏，扫描已停止。','先运行 npm run watch -- stop，把 '+files(dir).state+' 改名，再运行 start。已推送过的信号可能会再推一次。');
  else {
    const day = rounds.filter(r=>r.time>=now-1440*MINUTE);
    const count = status=>day.filter(r=>r.status===status).length;
    const bad = day.filter(r=>!['ok','stopped'].includes(r.status));
    if (!day.length) add('ok','最近 24 小时还没有扫描记录。');
    else if (!bad.length) add('ok','最近 24 小时扫了 '+count('ok')+' 轮，全部完成。');
    else {
      const why = new Map();
      for (const {reason='没有记录原因'} of bad) why.set(reason,(why.get(reason) || 0)+1);
      add('warn','最近 24 小时：完成 '+count('ok')+' 轮，部分完成 '+count('partial')+' 轮，失败 '+count('failed')+' 轮，中途作废 '+count('void')+' 轮，漏扫 '+count('missed')+' 轮。\n原因：'+
        [...why].sort((a,b)=>b[1]-a[1]).map(([reason,n])=>reason+'（'+n+' 次）').join('；'),
      why.has('电脑睡眠或被平台暂停') ? '程序没法阻止电脑暂停。请设置成不休眠，或者换一台一直开着的电脑。' : null);
    }
    const unsent = day.filter(r=>r.push==='failed' || r.push==='unknown').length;
    if (unsent) add('warn','最近 24 小时有 '+unsent+' 条消息没有确认送达。','运行 npm run watch -- test --push 检查推送。');
  }
  const {unitActive} = host(port);
  if (running && last.calendar && !unitActive) add('warn','这台电脑重启后，盯盘不会自己启动。','如果平台有定时任务，让它每小时运行一次 npm run watch -- start。已经在运行时不会重复启动。');
  return {ok:!items.some(x=>x.level==='bad'),items};
}

export const render = ({items}) => items.map(({level,text,fix})=>({ok:'✅',warn:'⚠️',bad:'❌'}[level])+' '+text.replaceAll('\n','\n   ')+(fix ? '\n   → '+fix : '')).join('\n');
