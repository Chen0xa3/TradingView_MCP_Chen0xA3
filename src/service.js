import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { claim, home } from './guard.js';
import { load } from './watch.js';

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

export function manage(action,config,dir=directory(config.port),unit=service(config.port),ctl=manager(unit)) {
  const file = join(dir,'plan.json');
  const matches = ()=>existsSync(unit.file) && readFileSync(unit.file,'utf8')===unit.content;
  let installed = existsSync(file);
  if (action==='status') return {
    installed,registered:matches(),managerAvailable:ctl.available(),active:ctl.active(),enabled:ctl.enabled(),
    mode:installed ? load(file).worker ? 'worker' : 'interval' : null,
    lastState:load(join(dir,'status.json')),alerts:load(join(dir,'alerts.json')),
  };
  if (!ctl.available()) throw Error('无法访问当前用户的服务管理器，未执行操作。请核对图形登录会话或 systemd --user');
  if (!['enable','disable'].includes(action)) throw Error('Invalid action');
  const unlock = claim('install',dir);
  try {
    installed = existsSync(file);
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
