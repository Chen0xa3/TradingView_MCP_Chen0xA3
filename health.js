import { parseArgs } from 'node:util';
import { checkSlots, readJournal } from './src/health.js';

const usage = 'npm run health -- --first <ISO timestamp with offset> --every <minutes> --grace <minutes>';
try {
  const {values} = parseArgs({options: {
    first: {type:'string'}, every: {type:'string'}, grace: {type:'string'}, help: {type:'boolean'},
  }});
  if (values.help) {
    console.log(usage);
  } else {
    if (!/T.*(Z|[+-]\d\d:\d\d)$/.test(values.first) ||
        !/^\d+$/.test(values.every) || !/^\d+$/.test(values.grace)) throw Error();
    const report = checkSlots(readJournal(process.env.TV_HEALTH_FILE), {
      first: Date.parse(values.first), interval: Number(values.every)*60000,
      grace: Number(values.grace)*60000,
    });
    console.log(JSON.stringify(report));
    if (report.status === 'attention') process.exitCode = 1;
  }
} catch {
  console.log(JSON.stringify({status:'unknown', reason:'Check TV_HEALTH_FILE, journal and schedule', usage}));
  process.exitCode = 2;
}
