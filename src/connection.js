import CDP from 'chrome-remote-interface';

let client = null;
const CDP_HOST = 'localhost';
export function port() {
  const value = Number(process.env.TV_CDP_PORT || 9222);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw Error('Invalid TV_CDP_PORT');
  return value;
}
const MAX_RETRIES = 5;
const BASE_DELAY = 500;

export async function getClient() {
  if (client) {
    try {
      // Quick liveness check
      await client.Runtime.evaluate({ expression: '1', returnByValue: true });
      return client;
    } catch {
      client = null;
    }
  }
  return connect();
}

async function connect() {
  let lastError;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const target = await findChartTarget();
      if (!target) {
        throw new Error('No TradingView chart target found. Is TradingView open with a chart?');
      }
      client = await CDP({ host: CDP_HOST, port: port(), target: target.id });

      // Enable required domains
      await client.Runtime.enable();
      await client.Page.enable();

      return client;
    } catch (err) {
      lastError = err;
      const delay = Math.min(BASE_DELAY * Math.pow(2, attempt), 30000);
      if (attempt + 1 < MAX_RETRIES) await new Promise(r => setTimeout(r, delay));
    }
  }
  throw new Error(`CDP connection failed after ${MAX_RETRIES} attempts: ${lastError?.message}`);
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

export async function evaluate(expression, opts = {}) {
  const c = await getClient();
  const result = await c.Runtime.evaluate({
    expression,
    returnByValue: true,
    awaitPromise: opts.awaitPromise ?? false,
    ...opts,
  });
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
    try { await client.close(); } catch {}
    client = null;
  }
}
