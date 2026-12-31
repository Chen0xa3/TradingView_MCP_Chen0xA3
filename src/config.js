import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { z } from 'zod';

export const symbols = z.array(z.string().trim().min(1).max(100)).min(1).max(50);
export const timeframes = z.array(z.enum(['1H', '4H', 'D'])).min(1).max(3);
const defaults = new URL('../config.json', import.meta.url);
const local = new URL('../config.local.json', import.meta.url);

export function readConfig(file = local) {
  return JSON.parse(readFileSync(existsSync(file) ? file : defaults, 'utf8'));
}

export function settings(options) {
  const config = readConfig();
  return {
    symbols: symbols.parse(options.symbols ?? config.symbols),
    timeframes: timeframes.parse(options.timeframes ?? config.timeframes),
  };
}

function list(text) {
  return [...new Set(text.trim().toUpperCase().split(/[\s,，]+/).filter(Boolean))];
}

export function configure(current, options) {
  const next = { ...current };
  if (options.symbols !== undefined) {
    next.symbols = list(options.symbols).map(s =>
      ['BTC','ETH','SOL'].includes(s) ? 'BINANCE:' + s + 'USDT.P' : s);
    if (next.symbols.some(s => !/^[A-Z0-9_]+:[A-Z0-9_.!-]+$/.test(s)))
      throw Error('除 BTC、ETH、SOL 外请给出完整代码，例如 BINANCE:AVAXUSDT.P 或 NASDAQ:NVDA');
  }
  if (options.timeframes !== undefined)
    next.timeframes = list(options.timeframes).map(t => t === '1D' ? 'D' : t);
  if (options.zone !== undefined) next.timezone = options.zone;
  if (next.timezone !== undefined) {
    if (typeof next.timezone !== 'string' || !/^(UTC|[A-Za-z_]+\/[\w+./-]+)$/.test(next.timezone))
      throw Error('请使用 IANA 时区，例如 Asia/Shanghai 或 America/Los_Angeles');
    new Intl.DateTimeFormat('en', { timeZone: next.timezone });
  }
  next.symbols = [...new Set(symbols.parse(next.symbols))];
  next.timeframes = timeframes.parse([...new Set(z.array(z.string()).parse(next.timeframes))]);
  return next;
}

export function saveConfig(next, file = local) {
  const tmp = new URL(file.href + '.' + process.pid + '.tmp');
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
}
