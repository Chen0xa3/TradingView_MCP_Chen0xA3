import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { claim, home, occupied } from './guard.js';
import { load, supervise } from './watch.js';
import { lastStatus, serve } from './rounds.js';
import { setTimeout as sleep } from 'node:timers/promises';

export const entry = fileURLToPath(new URL('../watch.js',import.meta.url));
export const directory = port => join(home(),'watch-'+port);

function executable(path) {
  if (!isAbsolute(path) || !statSync(path).isFile()) throw Error('请提供可执行文件的绝对路径');
  accessSync(path,constants.X_OK);
  return path;
}
export function plan(values,port) {
  const base = {port,entry};
  if (values.notify) base.notify = executable(values.notify);
  if (values.calendar) return {...base,calendar:true};
  if (values.worker) {
    if (!values['next-only'] || values.every || values.offset || values.open)
      throw Error('已有 Watch 须确认支持跳过历史轮次后指定 --next-only，不要同时设置内置计划');
    return {...base,worker:executable(values.worker)};
  }
  const every = Number(values.every), offset = Number(values.offset ?? 0);
  if (!Number.isInteger(every) || every<5 || every>1440 || !Number.isInteger(offset) ||
      offset<0 || offset>=every || values['next-only']) throw Error('请指定 --every 5 到 1440 分钟，--offset 应小于间隔');
  return {...base,every,offset,open:Boolean(values.open)};
}

export function service(port,platform=process.platform,user=homedir(),node=process.execPath,script=entry) {
  if (!Number.isInteger(port) || port<1 || port>65535) throw Error('Invalid port');
  const label = 'io.chen0xa3.tv-watch-'+port;
  const args = [node,script,'serve',String(port)];
  if (args.some(x=>/[\x00-\x1f]/.test(x))) throw Error('Unsupported path');
  if (platform==='linux') {
    const quote = arg=>'"'+arg.replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('%','%%').replaceAll('$',()=>'$$')+'"';
    const name = label+'.service';
    const file = join(isAbsolute(process.env.XDG_CONFIG_HOME || '') ? process.env.XDG_CONFIG_HOME : join(user,'.config'),'systemd','user',name);
    return {file,name,content:[
      '[Unit]','Description=TradingView MCP watch '+port,'StartLimitIntervalSec=0',
      '[Service]','Type=simple','ExecStart='+args.map(quote).join(' '),
      'Restart=always','RestartSec=30','UMask=0077','[Install]','WantedBy=default.target','',
    ].join('\n')};
  }
  if (platform==='darwin') {
    const xml = arg=>'<string>'+arg.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')+'</string>';
    const file = join(user,'Library','LaunchAgents',label+'.plist');
    return {name:label,file,content:[
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<plist version="1.0"><dict>','<key>Label</key>'+xml(label),
      '<key>ProgramArguments</key><array>'+args.map(xml).join('')+'</array>',
      '<key>RunAtLoad</key><true/>','<key>KeepAlive</key><true/>',
      '<key>ThrottleInterval</key><integer>30</integer>','</dict></plist>','',
    ].join('\n')};
  }
  throw Error('当前平台不支持自动启动，未安装服务');
}

export function system(command,...args) {
  const result = spawnSync(command,args,{stdio:'ignore',timeout:20000});
  return result.status===0;
}

export function manager(unit,run=system) {
  const {name,file} = unit;
  if (file.endsWith('.service')) {
    const ctl = (...args)=>run('systemctl','--user',...args);
    return {
      available:()=>ctl('show','--property=Version'),
      active:()=>ctl('is-active','--quiet',name),
      enabled:()=>ctl('is-enabled','--quiet',name),
      start:()=>ctl('daemon-reload') && ctl('enable','--now',name),
      stop:()=>ctl('disable','--now',name),
      reload:()=>ctl('daemon-reload'),
    };
  }
  const domain = 'gui/'+process.getuid();
  const active = ()=>run('launchctl','print',domain+'/'+name);
  return {
    available:()=>run('launchctl','print',domain),
    active, enabled:()=>existsSync(file),
    start:()=>run('launchctl','bootstrap',domain,file),
    stop:()=>!active() || run('launchctl','bootout',domain+'/'+name),
    reload:()=>true,
  };
}

// Report capability hints only. Never enumerate jobs, inspect command lines,
// or assume a desktop/session persists after a platform reboot.
export function doctor(port, platform=process.platform, probe=system) {
  const supported = platform==='linux' || platform==='darwin';
  const unit = supported && service(port,platform);
  const ctl = supported && manager(unit,probe);
  const dir = directory(port);
  const available = Boolean(ctl && ctl.available());
  const managerType = platform==='linux' ? 'systemd-user' : platform==='darwin' ? 'launchd-gui' : null;
  const binary = platform==='linux' ? 'systemctl' : 'launchctl';
  const executableFound = supported && (available || (process.env.PATH || '').split(':')
    .filter(isAbsolute).some(path=>{
      try { executable(join(path,binary)); return true; } catch { return false; }
    }));
  return {
    platform,port,managerType,managerAvailable:available,
    managerCheck:available ? 'reachable' : !supported ? 'unsupported' :
      executableFound ? 'unreachable' : 'not_found_in_path',
    packagePlan:existsSync(join(dir,'plan.json')),
    unitFile:Boolean(unit && existsSync(unit.file)),
    unitActive:available ? ctl.active() : null,
    unitEnabled:available ? ctl.enabled() : null,
    supervisorPresent:occupied('owner',dir),chartBusy:occupied('chart-'+port),
    desktopSessionHint:Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
    cronDaemonHint:platform==='linux' && probe('pgrep','-x','cron|crond') ? 'detected' : 'unknown',
    externalWatch:'unknown',restartAfterReboot:'unverified',chatDelivery:'unverified',
  };
}

// Run in a platform-owned foreground task. Never register a service or
// detach. Hold the installation lock until the supervisor has claimed owner.
export async function foreground(config,dir=directory(config.port),unit=config.calendar ? services(config.port).unit : service(config.port),
  ctl=unit ? manager(unit) : {available:()=>false}) {
  if (!config.worker && !config.calendar) throw Error('run 仅用于按时间表扫描或已有常驻 Watch');
  const unlock = claim('install',dir);
  let running;
  try {
    if (existsSync(join(dir,'plan.json')) || (unit && existsSync(unit.file)) ||
        (ctl.available() && (ctl.active() || ctl.enabled())))
      throw Error('已有服务，保留原计划，不启动前台守护');
    // Calendar rounds wait for the chart themselves.
    if (occupied('owner',dir) || (!config.calendar && occupied('chart-'+config.port)))
      throw Error('已有守护或正在操作图表，未启动');
    running = config.calendar ? serve(config,dir,config.launch ?? 'foreground') : supervise({...config,foreground:true},dir);
  } finally { unlock(); }
  await running;
}

export function manage(action,config,dir=directory(config.port),unit=service(config.port),ctl=manager(unit)) {
  const file = join(dir,'plan.json');
  const matches = ()=>existsSync(unit.file) && readFileSync(unit.file,'utf8')===unit.content;
  let installed = existsSync(file);
  if (action==='status') return {
    supervisorPresent:occupied('owner',dir),chartBusy:occupied('chart-'+config.port),
    installed,registered:matches(),managerAvailable:ctl.available(),active:ctl.active(),enabled:ctl.enabled(),
    mode:installed ? load(file).calendar ? 'calendar' : load(file).worker ? 'worker' : 'interval' : null,
    lastState:load(join(dir,'status.json')),alerts:load(join(dir,'alerts.json')),
  };
  if (!ctl.available()) throw Error('无法访问当前用户的服务管理器，未执行操作。请保留原任务。若平台支持常驻前台程序，先核对 HEALTH.md 的 run 模式');
  if (!['enable','disable'].includes(action)) throw Error('Invalid action');
  const unlock = claim('install',dir);
  try {
    installed = existsSync(file);
    if (!installed && occupied('owner',dir)) throw Error('已有前台守护，请通过原任务管理，未修改系统服务');
    if (installed && (!matches() || load(file).entry!==entry))
      throw Error('已有不同安装或服务文件异常，请从原安装核对，不自动覆盖');
    if (action==='disable') {
      if (!installed) return '未安装';
      if (!ctl.stop() || ctl.active()) throw Error('未确认服务停止，保留配置，请检查状态');
      unlinkSync(unit.file);
      unlinkSync(file);
      ctl.reload();
      return '已停用，保留历史状态';
    }
    if (installed) {
      if (JSON.stringify(load(file))!==JSON.stringify(config)) throw Error('已有其他计划，请先核对并停用旧计划');
      if (ctl.active() && ctl.enabled()) return '已注册，不重复启动';
    } else {
      if (existsSync(unit.file) || ctl.active() || ctl.enabled()) throw Error('已存在同名服务，未覆盖');
      mkdirSync(join(unit.file,'..'),{recursive:true,mode:0o700});
      writeFileSync(file,JSON.stringify(config)+'\n',{flag:'wx',mode:0o600});
      try { writeFileSync(unit.file,unit.content,{flag:'wx',mode:0o600}); }
      catch (err) { unlinkSync(file); throw err; }
    }
    if (!ctl.start() || !ctl.enabled() || !ctl.active()) {
      if (!installed && ctl.stop() && !ctl.active()) {
        unlinkSync(unit.file);
        unlinkSync(file);
        ctl.reload();
        throw Error('服务启动失败，已撤销本次注册');
      }
      throw Error('启动状态未确认，请先检查 watch status，勿并行启动');
    }
    return '服务已注册，首轮扫描、通知和重启恢复待验证';
  } finally { unlock(); }
}

// Calendar mode with one pair of commands. Use the user service where there is
// one. Elsewhere (many cloud sandboxes) detach one background process. Calling
// start again is safe, so a platform task can use it to bring the watch back.
const services = port => {
  try { const unit = service(port); return {unit,ctl:manager(unit)}; }
  catch { return {unit:null,ctl:{available:()=>false}}; }
};
export async function start(config,{dir=directory(config.port),background=false,env=process.env,...parts}={}) {
  const {unit,ctl} = {...services(config.port),...parts};
  const file = join(dir,'plan.json');
  const planned = existsSync(file) ? load(file) : null;
  if (planned && !planned.calendar) throw Error('已有旧的定时计划在管理扫描，请先运行 npm run watch -- disable 停用它');
  if (occupied('owner',dir)) {
    if (!lastStatus(dir).calendar) throw Error('另一个盯盘程序正在运行，请先在原来的地方停掉它');
    return {state:'already',launch:lastStatus(dir).launch};
  }
  if (!background && ctl.available()) {
    manage('enable',config,dir,unit,ctl);
  } else {
    if (planned) throw Error('系统服务暂时无法访问，但之前登记过服务。请重新登录这台电脑后再试');
    const child = spawn(process.execPath,[entry,'run','--calendar','--background',...(config.notify ? ['--notify',config.notify] : [])],
      {detached:true,stdio:'ignore',env:{...env,TV_CDP_PORT:String(config.port)}});
    child.on('error',()=>{});
    child.unref();
  }
  for (let i=0; i<100; i++) {
    await sleep(100);
    const last = lastStatus(dir);
    if (occupied('owner',dir) && last.calendar && last.at>=last.started && last.result!=='stopped') return {state:'started',launch:last.launch};
  }
  throw Error('没有确认启动成功，请运行 npm run watch -- check');
}

// Let a running round finish first, so the chart goes back to where it was.
export async function stop(port,{dir=directory(port),waiting=()=>{},limit=15*60000,...parts}={}) {
  const {unit,ctl} = {...services(port),...parts};
  const file = join(dir,'plan.json');
  const planned = existsSync(file) ? load(file) : null;
  if (planned && !planned.calendar) throw Error('当前是旧的定时计划，请用 npm run watch -- disable');
  const running = occupied('owner',dir);
  if (!planned && !running) return 'idle';
  const last = lastStatus(dir);
  if (running && !last.calendar) throw Error('正在运行的不是按时间表的盯盘，请在原来的地方停掉它');
  const end = Date.now()+limit;
  if (planned) {
    for (let told=false; running && lastStatus(dir).result==='running' && Date.now()<end; told=true) {
      if (!told) waiting();
      await sleep(1000);
    }
    manage('disable',{port},dir,unit,ctl);
  } else {
    // Signal only the process that really holds this lock.
    if (!readdirSync(join(dir,'owner')).some(name=>name.startsWith(last.pid+'_'))) throw Error('没有确认正在运行的程序，请稍后再试');
    process.kill(last.pid,'SIGTERM');
    if (last.result==='running') waiting();
  }
  while (occupied('owner',dir)) {
    if (Date.now()>end) throw Error('盯盘还没有退出，请稍后运行 npm run watch -- check');
    await sleep(200);
  }
  return 'stopped';
}
