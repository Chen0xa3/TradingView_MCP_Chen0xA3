import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { port } from './src/connection.js';
import { directory,doctor,entry,foreground,manage,plan } from './src/service.js';
import { load,supervise } from './src/watch.js';

const usage = 'npm run watch -- doctor | status | disable | enable --every 60 [--offset 0] [--open] [--notify /path] | enable --worker /path --next-only [--notify /path] | run --worker /path --next-only [--notify /path]';
const [action,...args] = process.argv.slice(2);
try {
  if (action==='doctor' && !args.length) {
    console.log(JSON.stringify(doctor(port())));
  } else if (action==='serve') {
    process.env.TV_CDP_PORT = args[0];
    const dir = directory(port());
    const config = load(join(dir,'plan.json'));
    if (config.entry!==entry || config.port!==port()) throw Error();
    await supervise(config,dir);
  } else if (action==='enable' || action==='run') {
    const {values} = parseArgs({args,options:{
      every:{type:'string'},offset:{type:'string'},open:{type:'boolean'},worker:{type:'string'},
      'next-only':{type:'boolean'},notify:{type:'string'},
    }});
    const config = plan(values,port());
    if (action==='run') await foreground(config);
    else console.log(manage(action,config));
  } else if (['status','disable'].includes(action) && !args.length) {
    console.log(JSON.stringify(manage(action,{port:port()})));
  } else {
    console.log(usage);
    if (action!=='--help') process.exitCode = 2;
  }
} catch (error) {
  console.error('WATCH_INCOMPLETE',action==='serve' ? 'check watch status' : error.message.split('\n')[0]);
  process.exitCode = 1;
}
