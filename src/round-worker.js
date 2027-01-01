import { readFileSync } from 'node:fs';
import { disconnect } from './connection.js';
import { isolate, monitorGroups } from './groups.js';

// One calendar round in its own process. Groups in, one JSON line out.
try {
  const {groups,expiresAt} = JSON.parse(readFileSync(0,'utf8'));
  console.log(JSON.stringify(await monitorGroups(groups,{expiresAt,run:options=>isolate(options)})));
} catch { process.exitCode = 1; }
finally { await disconnect().catch(()=>{}); }
