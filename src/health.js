import { appendFileSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

// One private journal per scheduled batch. Never log symbols, signals or exceptions.
export async function recordScan(options, run, file, now = Date.now) {
  if (!file) return run(options);
  const started = now();
  const expected = new Set(options.symbols).size * new Set(options.timeframes).size;
  const write = (status, checked = 0) => {
    try {
      if (!isAbsolute(file)) throw Error();
      const row = {started, at: Math.max(started,now()), status, expected, checked};
      appendFileSync(file, JSON.stringify(row) + '\n', {mode: 0o600});
    } catch {
      // Health telemetry must never abort or retry a scan.
      console.error('TV_HEALTH_WRITE_FAILED: check TV_HEALTH_FILE and directory permissions');
    }
  };
  write('started');
  let result;
  try {
    result = await run(options);
  } catch (error) {
    write('failed');
    throw error;
  }
  const ok = result.success && !result.failures.length && result.checked === expected && expected > 0;
  write(ok ? 'complete' : 'incomplete', result.checked);
  return result;
}

// A late snapshot cannot be evidence for an earlier slot. Only consider scans
// started in that slot. Ignore slots whose completion grace has not elapsed.
export function checkSlots(rows, {first, interval, grace, now = Date.now()}) {
  if (![first, interval, grace, now].every(Number.isSafeInteger) ||
      first < 0 || interval < 60000 || grace < 0 || grace >= interval)
    throw Error('Invalid schedule');
  const count = Math.max(0, Math.floor((now - grace - first) / interval) + 1);
  // Bound recurring reports without requiring a new anchor on each check.
  const skip = Math.max(0, count - 48);
  const start = first + skip * interval;
  const slots = Array.from({length: count - skip}, (_, i) =>
    ({due: new Date(start + i * interval).toISOString(), status: 'missing'}));
  for (const row of rows) {
    if (!row || !Number.isSafeInteger(row.started) || !Number.isSafeInteger(row.at) ||
        row.at < row.started || !['started','complete','incomplete','failed'].includes(row.status) ||
        !Number.isSafeInteger(row.expected) || row.expected <= 0 ||
        !Number.isSafeInteger(row.checked) || row.checked < 0 ||
        (row.status === 'complete' && row.checked !== row.expected)) throw Error('Bad journal');
    const i = Math.floor((row.started - start) / interval);
    const slot = slots[i];
    if (!slot || row.at > now || slot.status === 'complete') continue;
    if (row.status === 'complete') {
      slot.status = row.at <= start + i * interval + grace ? 'complete' : 'late';
    } else if (slot.status !== 'late') {
      slot.status = row.status === 'started' ? 'unfinished' : row.status;
    }
  }
  const issues = slots.filter(slot => slot.status !== 'complete');
  return {status: !count ? 'pending' : issues.length ? 'attention' : 'ok', due: slots.length, issues};
}

export function readJournal(file) {
  if (!file || !isAbsolute(file)) throw Error('Missing absolute journal path');
  const data = readFileSync(file, 'utf8').trim();
  if (!data) throw Error('Empty journal');
  return data.split('\n').map(line => JSON.parse(line));
}
