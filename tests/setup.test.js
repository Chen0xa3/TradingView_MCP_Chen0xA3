import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { configure, readConfig, saveConfig } from '../src/config.js';

const base = { symbols:['BINANCE:BTCUSDT.P'], timeframes:['1H'] };

test('only map the three documented shortcuts, preserve explicit spot and other feeds', () => {
  const config = configure(base, { symbols:' btc，Eth,SOL,btc,BINANCE:BTCUSDT NASDAQ:NVDA ', timeframes:'1h,4h,1d' });
  assert.deepEqual(config.symbols, ['BINANCE:BTCUSDT.P','BINANCE:ETHUSDT.P','BINANCE:SOLUSDT.P','BINANCE:BTCUSDT','NASDAQ:NVDA']);
  assert.deepEqual(config.timeframes, ['1H','4H','D']);
  assert.deepEqual(configure(config, {}), config);
  assert.equal(base.symbols.length, 1);
});

test('reject ambiguous tickers, excessive lists, unsupported periods and invalid zones', () => {
  for (const flags of [
    {symbols:'BTC,Apple'}, {symbols:'BINANCE:'}, {symbols:' '}, {timeframes:'2H'},
    {zone:'PST'}, {zone:'Asia/Nowhere'}, {timeframes:''},
    {symbols:Array.from({length:51},(_,i) => 'TEST:T'+i).join(',')},
  ]) assert.throws(() => configure(base, flags));
});

test('persist only local settings, retaining a custom watchlist on later runs', t => {
  const dir = mkdtempSync(join(tmpdir(),'tv-setup-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = pathToFileURL(join(dir,'config.local.json'));
  assert.equal(readConfig(file).symbols.length,3);
  saveConfig(base,file);
  saveConfig(configure(readConfig(file),{zone:'Asia/Shanghai'}),file);
  assert.deepEqual(readConfig(file),{...base,timezone:'Asia/Shanghai'});
  assert.throws(()=>configure(readConfig(file),{symbols:'INVALID'}));
  assert.deepEqual(readConfig(file).symbols,base.symbols);
});

test('setup stops before switching if no chart or multiple charts and emits a usable MCP command', async t => {
  let targets = [{type:'page',url:'https://other.example/chart/'}];
  const server = createServer((req,res) => res.end(JSON.stringify(targets)));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const port = String(server.address().port);
  const run = () => promisify(execFile)(process.execPath,['setup.js','--verify'],{
    env:{...process.env, TV_CDP_PORT:port}, timeout:10000,
  });
  await assert.rejects(run(), err => {
    assert.match(err.stderr,/请在这个浏览器登录/);
    const conf = JSON.parse(err.stdout).mcpServers.TradingView_MCP_Chen0xA3;
    assert.equal(conf.env.TV_CDP_PORT,port);
    assert.equal(conf.command,process.execPath);
    assert.match(conf.args[0],/TradingView_MCP_Chen0xA3\.js$/);
    return true;
  });
  targets = [1,2].map(n=>({type:'page',url:'https://www.tradingview.com/chart/'+n}));
  await assert.rejects(run(),err => /多个 TradingView/.test(err.stderr));
});
