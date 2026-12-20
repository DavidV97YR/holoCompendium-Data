// Run from the repository root with Node 24. No npm install or X key.
import { setTimeout as delay } from 'node:timers/promises';
import { openStore, orgs } from './store.mjs';
import { profile } from './profiles.mjs';
import { scan } from './scan.mjs';

const mode = process.env.X_MODE || 'check';
const org = process.env.X_ORG || 'both';
const only = (process.env.X_HANDLE || '').trim().replace(/^@/,'').toLowerCase();
if (!['sync','history','check'].includes(mode)) throw Error('Invalid mode');
if (org !== 'both' && !Object.hasOwn(orgs,org)) throw Error('Invalid agency');
if (only && !/^\w{1,15}$/.test(only)) throw Error('Invalid account');
const stores = (org === 'both' ? Object.keys(orgs) : [org]).map(o=>openStore(o));
const jobs = [];
for (const store of stores) {
  if (mode === 'check') console.log(store.verify());
  if (store.missing.length) console.warn('No X handle:',store.missing.map(a=>a.name).join(', '));
  for (const handle of store.handles) if (!only || only === handle) jobs.push({handle,store});
}
if (!jobs.length) throw Error('Handle not present in selected roster');
if (mode === 'check') process.exit(0);

// A bounded manual history run advances one older page per selected account.
// Scheduled runs read new posts only, stopping when the prior marker is found.
let last = 0, consecutive = 0, failures = 0, done = 0;
const start = Date.now();
const age = ({store,handle}) => {
  const s = store.get(handle);
  return (mode === 'history' ? s.historyAt : s.checked) || '';
};
jobs.sort((a,b)=>age(a).localeCompare(age(b)));
for (const {handle,store} of jobs) {
  const older = mode === 'history' && !!store.get(handle).checked;
  if (older && !store.get(handle).next) continue;
  const request = async (key,cursor) => {
    await delay(Math.max(0,last + 2100 - Date.now()));
    last = Date.now();
    if (last - start > 21 * 60000) throw Object.assign(Error('Time budget reached'),{status:408});
    const page = await profile(key,cursor);
    if (page.warnings.length) throw Error(page.warnings[0]);
    Object.assign(store.videos,page.videos);
    return page;
  };
  try {
    const n = await scan(store,handle,older,request);
    done++;
    consecutive = 0;
    console.log('@'+handle,n,'posts read');
    if (store.get(handle).pending) console.warn('@'+handle,store.get(handle).pending);
  } catch (err) {
    if (err.code === 'ERR_ASSERTION' || err instanceof SyntaxError || err.syscall) throw err;
    console.warn('@'+handle,err.message);
    failures++;
    if ([401,402,403,408,429].includes(err.status) || ++consecutive >= 5) break;
  }
}
for (const store of stores) store.save();
console.log(done,'feeds checked successfully,',failures,'checks failed');
if (failures) process.exitCode = 2;
