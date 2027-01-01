import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync,spawn,spawnSync } from 'node:child_process';
import { chmodSync,cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { start,stop } from '../src/service.js';
import { save } from '../src/watch.js';
import { newest } from '../src/upgrade.js';

const source=fileURLToPath(new URL('../',import.meta.url));
const skip=process.platform==='win32';
const git=(cwd,...args)=>execFileSync('git',['-c','user.name=t','-c','user.email=t@example.test','-c','commit.gpgsign=false','-c','tag.gpgsign=false',...args],{cwd,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();

// A copy of the package with its own home and no service manager, port closed.
// It must never open a browser or show a desktop notification on this computer.
function sandbox(t) {
  const base=realpathSync(mkdtempSync(join(tmpdir(),'tv-life-'))), root=join(base,'app'), home=join(base,'home'), bin=join(base,'bin');
  for (const dir of [root,home,bin]) mkdirSync(dir);
  for (const name of ['src','watch.js','setup.js','package.json','config.json','TradingView_MCP_Chen0xA3.js','.gitignore'])
    cpSync(join(source,name),join(root,name),{recursive:true});
  symlinkSync(join(source,'node_modules'),join(root,'node_modules'));
  symlinkSync(process.execPath,join(bin,'node'));
  writeFileSync(join(bin,'quiet'),'#!/bin/sh\nexit 0\n',{mode:0o755});
  const env={HOME:home,PATH:bin,TV_CDP_PORT:'12391',XDG_CONFIG_HOME:home};
  const s={base,root,home,bin,env,state:join(home,'.tradingview-mcp-chen0xa3','watch-12391'),
    run:(...args)=>{ const r=spawnSync(process.execPath,['watch.js',...args],{cwd:root,env,encoding:'utf8',timeout:60000}); return {code:r.status,text:r.stdout+r.stderr}; },
    start:()=>s.run('start','--notify',join(bin,'quiet')),
    edit:change=>{ const file=join(root,'watch.local.json'); writeFileSync(file,JSON.stringify({...JSON.parse(readFileSync(file,'utf8')),open:false,...change})); },
    pid:()=>JSON.parse(readFileSync(join(s.state,'status.json'),'utf8')).pid,
    owners:()=>existsSync(join(s.state,'owner')) ? readdirSync(join(s.state,'owner')).length : 0};
  t.after(()=>{ if (s.owners()) s.run('stop'); rmSync(base,{recursive:true,force:true}); });
  return s;
}

test('first use to stop without a service manager: one process, clear next steps',{skip,timeout:60000},t=>{
  const s=sandbox(t);
  assert.match(s.start().text,/先运行 npm run watch -- init/);
  const made=s.run('init','--symbols','BTC,NASDAQ:NVDA','--zone','Asia/Shanghai','--push','telegram');
  assert.equal(made.code,0,made.text);
  assert.deepEqual(JSON.parse(readFileSync(join(s.root,'watch.local.json'),'utf8')).lists.crypto,['BINANCE:BTCUSDT.P','NASDAQ:NVDA']);
  assert.equal(statSync(join(s.state,'push.env')).mode & 0o777,0o600);
  assert.match(s.run('init').text,/已经有/);
  assert.match(s.start().text,/PUSH_TOKEN、PUSH_CHAT_ID/);
  assert.equal(s.owners(),0);
  s.edit({push:{type:'none'}});
  const first=s.start();
  assert.match(first.text,/盯盘已启动（后台程序/);
  assert.match(first.text,/图表还没准备好：未连接浏览器/);
  const pid=s.pid();
  assert.match(s.start().text,/没有重复启动/);
  assert.equal(s.pid(),pid);
  assert.equal(s.owners(),1);
  const report=s.run('check');
  assert.equal(report.code,1);
  assert.match(report.text,/盯盘正在运行（后台程序）/);
  assert.match(report.text,/不会自己启动/);
  // Killed from outside: the next start brings it back.
  process.kill(pid,'SIGKILL');
  for (let i=0;i<50;i++) { try { process.kill(pid,0); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20); } catch { break; } }
  assert.match(s.run('check').text,/意外退出/);
  assert.match(s.start().text,/已启动/);
  assert.notEqual(s.pid(),pid);
  assert.match(s.run('stop').text,/已停止/);
  assert.equal(s.owners(),0);
  assert.match(s.run('stop').text,/没有在运行/);
});

test('a registered service runs the calendar and hands over cleanly',{skip,timeout:30000},async t=>{
  const s=sandbox(t), entry=join(s.root,'watch.js'), plan=join(s.state,'plan.json'), unit={file:join(s.home,'unit'),content:'x',name:'x'};
  s.run('init'); s.edit({});
  let child;
  const ctl={available:()=>true,active:()=>Boolean(child) && child.exitCode===null,enabled:()=>existsSync(unit.file),reload:()=>true,
    start:()=>{ save(plan,{...JSON.parse(readFileSync(plan,'utf8')),entry}); child=spawn(process.execPath,[entry,'serve','12391'],{env:s.env,stdio:'ignore'}); return true; },
    stop:()=>{ child.kill('SIGTERM'); child.exitCode=0; return true; }};
  mkdirSync(s.state,{recursive:true,mode:0o700});
  const config={port:12391,entry:fileURLToPath(new URL('../watch.js',import.meta.url)),notify:join(s.bin,'quiet'),calendar:true};
  assert.deepEqual(await start(config,{dir:s.state,unit,ctl}),{state:'started',launch:'service'});
  assert.equal((await start(config,{dir:s.state,unit,ctl})).state,'already');
  save(plan,config);
  assert.equal(await stop(12391,{dir:s.state,unit,ctl}),'stopped');
  assert.equal(existsSync(plan),false);
  assert.equal(s.owners(),0);
  save(plan,{port:12391,every:60});
  await assert.rejects(start(config,{dir:s.state,unit,ctl}),/先运行 npm run watch -- disable/);
  await assert.rejects(stop(12391,{dir:s.state,unit,ctl}),/旧的定时计划/);
  rmSync(plan);
});

test('upgrade and rollback keep settings and the running watch, a bad version changes nothing',{skip,timeout:120000},t=>{
  const s=sandbox(t), origin=join(s.base,'origin');
  const which=name=>execFileSync('/usr/bin/which',[name],{encoding:'utf8'}).trim();
  // git needs its own helpers, npm is replaced so nothing is downloaded.
  s.env.PATH=s.bin+':'+join(s.base,'tools');
  mkdirSync(join(s.base,'tools'));
  for (const name of ['git','sh','ln']) symlinkSync(which(name),join(s.base,'tools',name));
  writeFileSync(join(s.bin,'npm'),'#!/bin/sh\nif [ "$1" = test ]; then [ ! -e BROKEN ]; else [ ! -e NOINSTALL ] && ln -sfn "'+join(source,'node_modules')+'" node_modules; fi\n');
  chmodSync(join(s.bin,'npm'),0o755);
  const release=(version,...extra)=>{
    const path=join(origin,'package.json');
    writeFileSync(path,JSON.stringify({...JSON.parse(readFileSync(path,'utf8')),version}));
    for (const name of extra) writeFileSync(join(origin,name),'');
    git(origin,'add','-A'); git(origin,'commit','-qm',version); git(origin,'tag','v'+version);
  };
  cpSync(s.root,origin,{recursive:true,filter:path=>!path.includes('node_modules')});
  git(origin,'init','-q');
  release('9.0.0');
  rmSync(s.root,{recursive:true});
  git(s.base,'clone','-q','file://'+origin,s.root);
  symlinkSync(join(source,'node_modules'),join(s.root,'node_modules'));
  s.run('init');
  s.edit({});
  const settings=readFileSync(join(s.root,'watch.local.json'),'utf8'), version=()=>JSON.parse(readFileSync(join(s.root,'package.json'),'utf8')).version;
  assert.match(s.run('upgrade').text,/已经是最新版 v9.0.0/);
  assert.match(s.start().text,/已启动/);
  const pid=s.pid();
  release('9.1.0');
  const up=s.run('upgrade');
  assert.equal(up.code,0,up.text);
  assert.match(up.text,/从 v9.0.0 升级到 v9.1.0，盯盘已重新启动/);
  assert.equal(version(),'9.1.0');
  assert.notEqual(s.pid(),pid);
  assert.equal(JSON.parse(readFileSync(join(s.state,'status.json'),'utf8')).notify,join(s.bin,'quiet'));
  assert.equal(s.owners(),1);
  const now=s.pid();
  release('9.2.0','BROKEN');
  assert.match(s.run('upgrade').text,/没有通过测试，没有改动/);
  assert.equal(version(),'9.1.0');
  assert.equal(s.pid(),now);
  assert.match(s.run('rollback').text,/从 v9.1.0 退回到 v9.0.0/);
  assert.equal(version(),'9.0.0');
  assert.equal(s.owners(),1);
  assert.equal(readFileSync(join(s.root,'watch.local.json'),'utf8'),settings);
  assert.equal(readdirSync(join(s.home,'.tradingview-mcp-chen0xa3')).filter(n=>n.startsWith('stage-')).length,0);
  writeFileSync(join(s.root,'setup.js'),'// edited\n');
  assert.match(s.run('upgrade').text,/被改动过/);
});

test('the newest version is chosen by number, not by text',()=>{
  assert.equal(newest(['v1.9.0','v1.10.0','v1.2.3','v2.0.0-beta','x']),'v1.10.0');
  assert.equal(newest([]),undefined);
});
