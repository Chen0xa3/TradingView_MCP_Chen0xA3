import { check, command, context } from './deadline.js';
import 'chrome-remote-interface'; // Preserve the library's localhost address ordering.
import { EventEmitter } from 'node:events';
import Chrome from 'chrome-remote-interface/lib/chrome.js';

let client = null;
const CDP_HOST = 'localhost';
export function port() {
  const value = Number(process.env.TV_CDP_PORT || 9222);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw Error('Invalid TV_CDP_PORT');
  return value;
}
const MAX_RETRIES = 5;
const BASE_DELAY = 500;

// Keep the original tab for the entire chart transaction. A transport
// failure during a scan must never silently select another browser tab.
let pinned = false;
export function pinChart(value) { pinned = value; }

export async function getClient() {
  check();
  if (context()) context().browser = true;
  if (client) {
    const current = client;
    if (pinned) return current;
    try {
      await command(()=>current.Runtime.evaluate({expression:'1',returnByValue:true}));
      return current;
    } catch {
      check();
      if (client===current) await disconnect();
    }
  }
  if (pinned) throw Error('Original chart unavailable');
  return connect();
}

// The public 0.33.3 factory exposes the socket only after a successful
// handshake. Keep the handle during startup so a silent peer cannot keep
// the CLI alive after the deadline. Never close a browser tab or process.
function openSocket(target) {
  return new Promise((resolve,reject)=>{
    const events = new EventEmitter();
    const channel = new Chrome({host:CDP_HOST,port:port(),local:true,
      target:'/devtools/page/'+encodeURIComponent(target.id)},events);
    const timer = setTimeout(()=>{
      channel._ws?.terminate();
      reject(Error('CDP handshake timed out'));
    },3000);
    events.once('connect',()=>{clearTimeout(timer);resolve(channel);});
    events.once('error',err=>{clearTimeout(timer);reject(err);});
  });
}

async function closeSocket(old) {
  const timer = setTimeout(()=>old._ws?.terminate(),1000);
  try { await old.close(); } catch {} finally { clearTimeout(timer); }
}

async function connect() {
  let lastError;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    check();
    let candidate;
    let initTimer;
    try {
      const target = await findChartTarget();
      if (!target) throw Error('No TradingView chart target found. Is TradingView open with a chart?');
      check();
      // Use the bundled protocol and local target directly, avoiding extra
      // unbounded /json/list and /json/protocol requests inside the CDP library.
      candidate = await openSocket(target);
      check();
      initTimer = setTimeout(()=>candidate._ws?.terminate(),3000);
      await command(()=>candidate.Runtime.enable());
      await command(()=>candidate.Page.enable());
      check();
      client = candidate;
      return client;
    } catch (err) {
      if (candidate) await closeSocket(candidate);
      check();
      lastError = err;
      const delay = Math.min(BASE_DELAY * Math.pow(2, attempt), 30000);
      if (attempt + 1 < MAX_RETRIES) await new Promise(r => setTimeout(r, delay));
    } finally { clearTimeout(initTimer); }
  }
  throw new Error('CDP connection failed after '+MAX_RETRIES+' attempts: '+lastError?.message);
}

export async function chartTargets() {
  const resp = await fetch(`http://${CDP_HOST}:${port()}/json/list`, { signal: AbortSignal.timeout(3000), redirect: 'error' });
  const targets = await resp.json();
  // Never attach to an unrelated page.
  return targets.filter(t => t.type === 'page' && /^https?:\/\/([\w-]+\.)*tradingview\.com\/chart(?:\/|$|\?)/i.test(t.url));
}

async function findChartTarget() {
  return (await chartTargets())[0] || null;
}

export async function evaluate(expression, opts = {}, readOnly = false) {
  const c = await getClient();
  check();
  const result = await command(()=>c.Runtime.evaluate({
    expression,
    returnByValue: true,
    awaitPromise: opts.awaitPromise ?? false,
    ...opts,
  }),readOnly);
  if (result.exceptionDetails) {
    const msg = result.exceptionDetails.exception?.description
      || result.exceptionDetails.text
      || 'Unknown evaluation error';
    throw new Error(`JS evaluation error: ${msg}`);
  }
  return result.result?.value;
}

export async function disconnect() {
  if (client) {
    const old = client;
    client = null;
    await closeSocket(old);
  }
}
