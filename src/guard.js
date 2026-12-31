import { randomUUID } from 'node:crypto';
import { readFileSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const home = () => join(homedir(), '.tradingview-mcp-chen0xa3');

export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw Error('Invalid process id');
  try { process.kill(pid, 0); return true; }
  catch (err) { if (err.code === 'ESRCH') return false; throw err; }
}

// Publish our own claim before checking peers. Concurrent starters can both
// yield, but cannot both enter. Never remove another process's live claim.
// Do not mistake a reused PID after reboot for a live owner.
let boot;
export function bootId() {
  if (boot !== undefined) return boot;
  try {
    const id = process.platform==='darwin'
      ? execFileSync('/usr/sbin/sysctl',['-n','kern.bootsessionuuid'],{encoding:'utf8',timeout:2000})
      : readFileSync('/proc/sys/kernel/random/boot_id','utf8');
    boot = /^[a-f0-9-]{36}$/i.test(id.trim()) ? id.trim().toLowerCase() : 'unknown';
  } catch { boot = 'unknown'; }
  return boot;
}
const held = new Set();
export function claim(name, root = home()) {
  const dir = join(root, name);
  if (held.has(dir)) throw Error('Another operation is running');
  mkdirSync(dir, {recursive:true, mode:0o700});
  const boot = bootId();
  const key = process.pid + "_" + boot + "_" + randomUUID();
  const mine = join(dir, key);
  const release = () => {
    if (held.delete(dir)) unlinkSync(mine);
  };
  writeFileSync(mine, '', {flag:'wx',mode:0o600});
  held.add(dir);
  try {
    for (const filename of readdirSync(dir)) {
      if (filename === key) continue;
      const id = filename.match(/^([1-9]\d*)_(unknown|[a-f0-9-]{36})_[a-f0-9-]+$/);
      if (!id) throw Error('Unexpected lock entry');
      const sameBoot = id[2]===boot || boot==='unknown' || id[2]==='unknown';
      if (sameBoot && alive(Number(id[1]))) throw Error('Another operation is running. Run sequentially.');
      try { unlinkSync(join(dir, filename)); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    return release;
  } catch (err) { release(); throw err; }
}
