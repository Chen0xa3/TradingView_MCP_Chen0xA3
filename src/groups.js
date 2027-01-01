import { guardScan, clockFault } from './deadline.js';
import { monitor } from './signals.js';

// One invocation per scheduled slot. The caller owns the calendar, a
// single-worker lock, an absolute deadline and the final delivery decision.
export function monitorGroups(groups, {expiresAt, run = monitor} = {}) {
  if (!Number.isSafeInteger(expiresAt)) throw Error('Missing slot expiry');
  const plan = new Map();
  for (const {tf,symbols} of groups) {
    if (!plan.has(tf)) plan.set(tf,new Set());
    for (const symbol of symbols) plan.get(tf).add(symbol);
  }
  return guardScan(async()=>{
    const out={hits:[],candles:[],failures:[],attempts:[],checked:0,success:false};
    const expired = () => clockFault()?.code || (Date.now()>=expiresAt ? 'SLOT_EXPIRED' : null);
    function interrupt(code) {
      const failures=[];
      for (const [timeframe,symbols] of plan) {
        for (const symbol of symbols) {
          const attempts=out.attempts.filter(a=>a.symbol===symbol && a.timeframe===timeframe).length;
          failures.push({symbol,timeframe,stage:attempts?'invalidated':'skipped',attempts,error:code});
        }
      }
      return {...out,checked:0,hits:[],candles:[],failures,interrupted:true,code,
        drift_ms:clockFault()?.drift_ms,unsafe:true,restore:{ok:false,error:'Interrupted scan'}};
    }
    for (const [timeframe,set] of plan) {
      const before=expired();
      if (before) return interrupt(before);
      const symbols=[...set];
      if (out.unsafe) {
        for (const symbol of symbols)
          out.failures.push({symbol,timeframe,stage:'skipped',attempts:0,error:'Chart state unverified'});
        continue;
      }
      let data;
      try {
        data=await run({symbols,timeframes:[timeframe]});
      } catch (err) {
        const reason=expired();
        if (reason) return interrupt(reason);
        throw err;
      }
      out.attempts.push(...data.attempts);
      const fault=expired();
      if (fault || data.interrupted) return interrupt(fault || data.code || 'INTERRUPTED');
      out.hits.push(...data.hits);
      out.candles.push(...data.candles);
      out.failures.push(...data.failures);
      out.checked+=data.checked;
      if (data.unsafe || data.restore?.ok===false || (!data.success && !data.failures.length)) {
        out.unsafe=true;
        out.restore=data.restore || {ok:false,error:'Chart state unverified'};
      }
    }
    out.success=!out.unsafe && !out.failures.length && out.checked>0 &&
      out.checked===[...plan.values()].reduce((n,g)=>n+g.size,0);
    return out;
  });
}
