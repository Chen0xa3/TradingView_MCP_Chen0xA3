import { parseArgs } from 'node:util';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { port } from './src/connection.js';
import { directory,doctor,entry,foreground,manage,plan,start,stop } from './src/service.js';
import { load,supervise } from './src/watch.js';

const usage = `按时间表盯盘
  npm run watch -- init [--preset crypto|stocks|both] [--symbols A,B] [--zone Asia/Shanghai] [--push telegram|discord|feishu|webhook]
  npm run watch -- start          启动。已经在运行时不会重复启动
  npm run watch -- stop           停止，会等当前这一轮扫完
  npm run watch -- check          检查哪里有问题，该怎么办
  npm run watch -- next           接下来的扫描时间
  npm run watch -- test [--push]  现在试扫一轮，不推送。加 --push 只发一条测试消息
  npm run watch -- latest         最近一条消息
  npm run watch -- upgrade        升级到最新版，失败会自动恢复
  npm run watch -- rollback       退回升级前的版本

等间隔或已有程序（旧用法）
  npm run watch -- doctor | status | disable | enable --every 60 [--offset 0] [--open] [--notify /path] | enable --worker /path --next-only [--notify /path] | run --worker /path --next-only [--notify /path]`;
const [action,...args] = process.argv.slice(2);
const options = definition => parseArgs({args,options:definition}).values;
const text = {type:'string'}, flag = {type:'boolean'};

const commands = {
  async init() {
    const {local,parseWatch,preset} = await import('./src/schedule.js');
    const {envFile,template} = await import('./src/push.js');
    const values = options({preset:text,symbols:text,zone:text,push:text});
    if (existsSync(local)) throw Error('已经有 watch.local.json 了，直接修改它就行');
    const zone = values.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
    const config = preset(values.preset ?? 'crypto',zone,values.push);
    if (values.symbols) {
      const names = Object.keys(config.lists);
      if (names.length>1) throw Error('--symbols 不能和 --preset both 一起用，请生成后再修改文件');
      const {configure} = await import('./src/config.js');
      config.lists[names[0]] = configure({symbols:['A:B'],timeframes:['1H']},{symbols:values.symbols}).symbols;
    }
    const watch = parseWatch(config);
    writeFileSync(local,JSON.stringify(config,null,2)+'\n',{mode:0o600,flag:'wx'});
    console.log('已生成 watch.local.json，时区 '+zone+'。');
    if (watch.push.type!=='none') {
      const dir = directory(port()), file = envFile(watch,dir);
      mkdirSync(dir,{recursive:true,mode:0o700});
      if (!existsSync(file)) writeFileSync(file,template(watch.push.type),{mode:0o600,flag:'wx'});
      console.log('请自己打开这个文件填写推送地址，不要发到聊天里：\n'+file+'\n填好后运行 npm run watch -- test --push');
    }
    console.log('下一步：npm run watch -- start');
  },
  async start() {
    const values = options({background:flag,notify:text});
    const {local,readWatch} = await import('./src/schedule.js');
    const {readPush} = await import('./src/push.js');
    const {probeChart} = await import('./src/rounds.js');
    const dir = directory(port());
    if (!existsSync(local)) throw Error('还没有盯盘设置，请先运行 npm run watch -- init');
    const watch = readWatch();
    readPush(watch,dir);
    const {state,launch} = await start(plan({calendar:true,notify:values.notify},port()),{background:values.background});
    if (state==='already') return console.log('盯盘已经在运行，没有重复启动。');
    console.log('盯盘已启动（'+(launch==='service' ? '系统服务，登录后会自动启动' : '后台程序，电脑重启后要再运行一次 start')+'）。');
    const view = await probeChart(port(),watch.open);
    console.log(view.ready ? '图表正常。' : '⚠️ 图表还没准备好：'+view.reason+'\n处理好之后不用重新启动。');
    await commands.next();
  },
  async stop() {
    options({});
    const result = await stop(port(),{waiting:()=>console.log('正在等这一轮扫完…')});
    console.log(result==='idle' ? '盯盘没有在运行。' : '盯盘已停止。');
  },
  async check() {
    const {json} = options({json:flag});
    const {check,render} = await import('./src/check.js');
    const report = await check(port(),directory(port()));
    console.log(json ? JSON.stringify(report) : render(report));
    if (!report.ok) process.exitCode = 1;
  },
  async next() {
    const {nextRound,readWatch,stamp} = await import('./src/schedule.js');
    const watch = readWatch();
    console.log('接下来的扫描（'+watch.timezone+'）：');
    for (let i=0,at=Date.now(),round; i<8 && (round=nextRound(watch,at)); i++,at=round.time)
      console.log('  '+stamp(round.time,watch.timezone)+'  '+round.names.join('＋')+'  '+round.expected+' 组');
  },
  async test() {
    const {push} = options({push:flag});
    const {nextRound,readWatch} = await import('./src/schedule.js');
    const {compose,deliver,probeChart,scanRound,settle} = await import('./src/rounds.js');
    const watch = readWatch();
    if (push) {
      if (watch.push.type==='none') throw Error('还没有设置推送');
      const {state,reason} = await deliver(watch,directory(port()),{kind:'test',label:'test',brief:'✅ 这是一条盯盘测试消息。'});
      if (state!=='sent') throw Error('测试消息没有确认送达：'+reason);
      return console.log('测试消息已发出，请看看手机有没有收到。');
    }
    const view = await probeChart(port(),watch.open);
    if (!view.ready) throw Error(view.reason);
    const round = nextRound(watch,Date.now());
    if (!round) throw Error('接下来 8 天没有要扫的时间');
    console.log('试扫「'+round.names.join('＋')+'」，共 '+round.expected+' 组，扫完会还原图表…');
    const begin = Date.now(), data = await scanRound(port(),round,begin+12*60000);
    if (!data || data.interrupted) throw Error('试扫中断了，请运行 npm run watch -- check');
    console.log('读到 '+data.checked+'/'+round.expected+' 组，用时 '+Math.round((Date.now()-begin)/1000)+' 秒。');
    const {hits,old} = settle({seen:{},failures:{}},round,data,Date.now());
    console.log(compose(round,data,{hits,failures:data.failures}) || '现在没有新信号。');
    if (old) console.log('另有 '+old+' 条信号在早已收盘的 K 线上，正式盯盘不会推送。');
    if (data.checked!==round.expected || data.restore?.ok===false) process.exitCode = 1;
  },
  async latest() {
    const {files} = await import('./src/rounds.js');
    const {messages} = files(directory(port()));
    const rows = existsSync(messages) ? readFileSync(messages,'utf8').trim().split('\n') : [];
    if (!rows.length) return console.log('还没有消息。');
    const {at,state,brief} = JSON.parse(rows.at(-1));
    console.log(new Date(at).toLocaleString('zh-CN')+' '+({sent:'已推送',saved:'只保存在本机',failed:'推送失败',unknown:'不确定是否送达'}[state])+'\n\n'+brief);
  },
  async upgrade() {
    const {change} = await import('./src/upgrade.js');
    const r = await change('upgrade',port(),{to:options({to:text}).to});
    console.log(r.state==='current' ? '已经是最新版 '+r.version+'。' : '已从 '+r.from+' 升级到 '+r.version+(r.running ? '，盯盘已重新启动。' : '。'));
  },
  async rollback() {
    options({});
    const {change} = await import('./src/upgrade.js');
    const r = await change('rollback',port());
    console.log('已从 '+r.from+' 退回到 '+r.version+'。');
  },
};

try {
  if (Object.hasOwn(commands,action ?? '')) {
    await commands[action]();
  } else if (action==='doctor' && !args.length) {
    console.log(JSON.stringify(doctor(port())));
  } else if (action==='serve') {
    process.env.TV_CDP_PORT = args[0];
    const dir = directory(port());
    const config = load(join(dir,'plan.json'));
    if (config.entry!==entry || config.port!==port()) throw Error();
    if (config.calendar) await (await import('./src/rounds.js')).serve(config,dir,'service');
    else await supervise(config,dir);
  } else if (action==='enable' || action==='run') {
    const values = options({
      every:text,offset:text,open:flag,worker:text,'next-only':flag,notify:text,calendar:flag,background:flag,
    });
    const config = plan(values,port());
    if (action==='run') await foreground({...config,...(values.background ? {launch:'background'} : {})});
    else if (config.calendar) throw Error('请用 npm run watch -- start');
    else console.log(manage(action,config));
  } else if (['status','disable'].includes(action) && !args.length) {
    console.log(JSON.stringify(manage(action,{port:port()})));
  } else {
    console.log(usage);
    if (action!=='--help') process.exitCode = 2;
  }
} catch (error) {
  console.error('WATCH_INCOMPLETE',action==='serve' ? 'check watch status' : Object.hasOwn(commands,action ?? '') ? error.message : error.message.split('\n')[0]);
  process.exitCode = 1;
}
