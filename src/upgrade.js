import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { occupied, home } from './guard.js';
import { lastStatus } from './rounds.js';
import { directory, stop } from './service.js';
import { load, save } from './watch.js';

const here = fileURLToPath(new URL('../',import.meta.url));
const version = root => 'v'+JSON.parse(readFileSync(join(root,'package.json'),'utf8')).version;
export const newest = tags => tags.filter(t=>/^v\d+\.\d+\.\d+$/.test(t)).sort((a,b)=>{
  const [x,y] = [a,b].map(t=>t.slice(1).split('.').map(Number));
  return y[0]-x[0] || y[1]-x[1] || y[2]-x[2];
})[0];

// The new version is installed and tested in a separate folder first. The
// running copy is touched only after that passes, and is put back on failure.
export async function change(action,port,{root=here,dir=directory(port),say=console.log,to,halt=stop,
  npm=process.platform==='win32' ? 'npm.cmd' : 'npm'}={}) {
  const run = (command,args,cwd=root,timeout=600000)=>{
    const r = spawnSync(command,args,{cwd,encoding:'utf8',timeout,shell:process.platform==='win32' && command===npm,
      env:{...process.env,GIT_TERMINAL_PROMPT:'0'}});
    return {ok:r.status===0,out:(r.stdout || '').trim()};
  };
  const git = (...args)=>run('git',args);
  const must = (result,message)=>{ if (!result.ok) throw Error(message); return result.out; };
  if (!existsSync(join(root,'.git'))) throw Error('这份程序不是用 git clone 下载的，无法自动升级。请重新 clone 一份，再把 watch.local.json 和 config.local.json 复制过去');
  if (must(git('status','--porcelain','--untracked-files=no'),'无法读取 git 状态')) throw Error('程序文件被改动过，没有升级。请先保存或撤销改动');
  const from = must(git('rev-parse','HEAD'),'无法读取当前版本'), old = version(root), note = join(dir,'upgrade.json');
  let target = to;
  if (action==='rollback') {
    target = load(note).from;
    if (!target) throw Error('没有可以退回的版本');
  } else {
    if (!target) target = newest(must(git('ls-remote','--tags','--refs','origin'),'连不上 GitHub，没有升级').split('\n').map(l=>l.split('refs/tags/')[1]).filter(Boolean));
    if (!/^v\d+\.\d+\.\d+$/.test(target ?? '')) throw Error('没有找到可用的版本');
    if (target===old) return {state:'current',version:old};
    if (!to && newest([target,old])===old) return {state:'current',version:old};
    must(git('fetch','--quiet','--depth','1','origin','refs/tags/'+target+':refs/tags/'+target),'下载 '+target+' 失败，没有升级');
  }
  const commit = must(git('rev-parse','--verify',target+'^{commit}'),'找不到要切换的版本');
  const plan = existsSync(join(dir,'plan.json')) ? load(join(dir,'plan.json')) : null;
  if (plan && !plan.calendar) throw Error('旧的定时计划还在使用，请先运行 npm run watch -- disable，升级后再启用');
  const running = occupied('owner',dir), background = running && lastStatus(dir).launch!=='service';
  if (running && !lastStatus(dir).calendar) throw Error('另一个盯盘程序正在运行，请先在原来的地方停掉它');
  if (running && lastStatus(dir).launch==='foreground') throw Error('盯盘在前台窗口里运行，请先在那个窗口停掉它');

  const stage = join(home(),'stage-'+commit.slice(0,10)+'-'+Date.now());
  say('正在另一个文件夹里安装并测试，盯盘照常运行…');
  must(git('worktree','add','--quiet','--detach',stage,commit),'无法准备新版本，没有改动');
  try {
    must(run(npm,['ci','--ignore-scripts','--no-audit','--no-fund'],stage),'依赖安装失败，没有改动');
    if (action==='upgrade') must(run(npm,['test'],stage),'新版本没有通过测试，没有改动');
  } finally { git('worktree','remove','--force',stage); }

  const notify = plan?.notify ?? (running ? lastStatus(dir).notify : undefined);
  const begin = ()=>run(process.execPath,['watch.js','start',...(background ? ['--background'] : []),...(notify ? ['--notify',notify] : [])]);
  const place = at=>git('checkout','--quiet','--detach',at).ok && run(npm,['ci','--ignore-scripts','--no-audit','--no-fund','--prefer-offline']).ok;
  if (running || plan) await halt(port,{dir,waiting:()=>say('正在等这一轮扫完…')});
  if (!place(commit) || ((running || plan) && !begin().ok)) {
    if (occupied('owner',dir)) await halt(port,{dir});
    const back = place(from) && (!(running || plan) || begin().ok);
    throw Error(back ? '切换没有成功，已经恢复到 '+old : '切换和恢复都没有成功，请运行 npm run watch -- check');
  }
  save(note,{from,to:commit,at:Date.now()});
  return {state:'changed',from:old,version:version(root),running:Boolean(running || plan)};
}
