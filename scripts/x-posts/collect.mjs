// Run from the repository root with Node 24. No npm install or X key.
import { appendFileSync } from 'node:fs';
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

// One page per account per round keeps a slow run fair. A sync still lets
// scan() follow recent pages to the last known ID independently of history.
const history = mode === 'history';
const rounds = history ? 4 : 1;
const total = () => jobs.reduce((sum,{store,handle})=>sum + store.accounts[handle].n,0);
const before = total();
const hasHistory = ({store,handle}) => {
  const s = store.get(handle);
  return !s.checked || !!s.next;
};
let last = 0, consecutive = 0, retries = 0, pages = 0;
const failures = [], waiting = [];
const start = Date.now();
const age = ({store,handle}) => {
  const s = store.get(handle);
  return (history ? s.historyAt : s.checked) || '';
};
function reason(err) {
  return String(err.message || 'Unknown error').replace(/[^a-zA-Z0-9 .(),_-]/g,' ').slice(0,120);
}
async function request(store,key,cursor,retry=false) {
  await delay(retry ? 5000 : Math.max(0,last + 2100 - Date.now()));
  last = Date.now();
  if (last - start >= 21 * 60000) throw Object.assign(Error('Time budget reached'),{status:408});
  let page;
  try {
    page = await profile(key,cursor);
  } catch (err) {
    // Retry the identical read once, before any page or cursor is committed.
    // Keep a small shared budget. Leave outages and rate limits for later.
    const transient = [500,502,503,504,520,522,524].includes(err.status)
      || err.name === 'TimeoutError' || (err instanceof TypeError && err.message === 'fetch failed');
    if (!transient || retry || retries >= 3 || Date.now() - start + 5000 >= 21 * 60000) throw err;
    retries++;
    console.warn('@'+key,reason(err),'Retrying this page once in 5 seconds.');
    return request(store,key,cursor,true);
  }
  if (page.warnings.length) throw Error(page.warnings[0]);
  Object.assign(store.videos,page.videos);
  pages++;
  return page;
}

let queue = jobs.filter(job=>!history || hasHistory(job));
queue.sort((a,b)=>age(a).localeCompare(age(b)));
collect: for (let round=1; round<=rounds && queue.length; round++) {
  console.log(mode,'round',round+'/'+rounds,'for',queue.length,'accounts');
  const nextRound = [];
  for (const job of queue) {
    const {handle,store} = job;
    const older = history && !!store.get(handle).checked;
    try {
      const n = await scan(store,handle,older,(key,cursor)=>request(store,key,cursor));
      consecutive = 0;
      console.log('@'+handle,n,'posts read');
      if (store.get(handle).pending) console.warn('@'+handle,store.get(handle).pending);
      // Only successful pages with more history join the next round.
      if (history && hasHistory(job)) nextRound.push(job);
    } catch (err) {
      if (err.code === 'ERR_ASSERTION' || err instanceof SyntaxError || err.syscall) throw err;
      // An empty older page being confirmed over three runs (scan.mjs) is
      // expected near the end of an account's history: noted, not a failure,
      // and not part of the five-in-a-row stop. The account rests until the
      // next run, so each try is a separate run.
      if (err.waiting) {
        const detail = '@'+handle+': '+reason(err);
        waiting.push(detail);
        console.log(detail);
        if (process.env.GITHUB_ACTIONS === 'true') console.log('::notice::'+detail);
        continue;
      }
      const detail = '@'+handle+' (round '+round+'/'+rounds+'): '+reason(err);
      failures.push(detail);
      console.warn(detail);
      if (process.env.GITHUB_ACTIONS === 'true') console.log('::warning::'+detail);
      if ([401,402,403,408,429,530].includes(err.status) || ++consecutive >= 5) break collect;
    }
  }
  queue = nextRound;
}
// Even a partial run publishes the successfully collected pages through
// the existing workflow's save step, before it reports errors.
for (const store of stores) store.save();
const summary = [
  '### X Posts · '+mode+' · '+org+(only ? ' · '+only : ''),
  '- Pages read: '+pages,
  '- New posts: '+(total()-before),
  '- Extra attempts: '+retries,
  '- Failed checks: '+failures.length,
  ...(waiting.length ? ['- Waiting to confirm the end of history: '+waiting.length] : [])
];
if (history) {
  const left = jobs.filter(hasHistory).length;
  summary.push('- Accounts with history remaining: '+left+' of '+jobs.length);
  if (!left && !failures.length && org === 'both' && !only) {
    summary.push('', 'No older pages available for the configured accounts. Disable the history cron job and keep sync enabled.');
  }
}
if (failures.length) {
  summary.push('', '#### Incomplete checks', ...failures.map(detail=>'- `'+detail+'`'));
}
if (waiting.length) {
  summary.push('', '#### Waiting to confirm the end of history', ...waiting.map(detail=>'- `'+detail+'`'));
}
console.log(summary.join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,summary.join('\n')+'\n');
if (failures.length) process.exitCode = 2;
