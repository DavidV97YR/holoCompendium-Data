// Monthly files are the archive. Only load a month when a profile page touches
// it, or when explicitly checking the entire archive. No runner cache needed.
// Each account also gets members/<handle>.json: the same posts, all of that
// account's, so the site's member filter and Oshi mode can show one person's
// whole history without reading every month. They are kept in step on save.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { videoId } from './profiles.mjs';

const format = obj => JSON.stringify(obj,null,2) + '\n';
const byDate = (a,b) => b.published.localeCompare(a.published) || b.id.localeCompare(a.id);
const ym = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const safeVideo = /^https:\/\/video\.twimg\.com\/(?:ext_tw_video|amplify_video)\/(\d+)\/[\w/-]+\.mp4(?:\?tag=\d+)?$/;
export const orgs = {hololive:'data', vspo:'vspo'};

export function openStore(org, root = process.cwd()) {
  assert(Object.hasOwn(orgs,org));
  const folder = path.join(root,orgs[org],'x-posts');
  const file = key => path.join(folder,key+'.json');
  const read = key => JSON.parse(fs.readFileSync(file(key),'utf8'));
  const index = read('index'), state = read('state'), videos = read('videos');
  const counts = new Map(index.months), loaded = new Map(), dirty = new Set();
  const touched = new Map();   // handle -> Map(id -> record) changed since the last save
  const memberFile = h => file('members/'+h);
  const postsFile = rows => '{"posts":[\n'+rows.map(p=>JSON.stringify(p)).join(',\n')+'\n]}\n';
  const accounts = index.accounts;
  const handles = Object.keys(accounts);
  assert(handles.length && counts.size === index.months.length, 'Incomplete X index');
  assert.deepEqual(handles.slice().sort(),Object.keys(state).sort(),'Account and progress lists differ');
  for (const h of handles) {
    const a = accounts[h];
    assert(/^\w{1,15}$/.test(h) && h === a.handle.toLowerCase() && a.org === org);
    assert(Number.isSafeInteger(a.n) && a.n >= 0);
    assert(!state[h].latest || /^\d{16,20}$/.test(state[h].latest));
  }
  for (const [m,n] of counts) {
    assert(ym.test(m) && n > 0 && fs.existsSync(file(m)), 'Missing or invalid month '+m);
  }
  assert.equal([...counts.values()].reduce((a,b)=>a+b,0),index.total);
  assert.equal(handles.reduce((n,h)=>n+accounts[h].n,0),index.total);

  function month(m) {
    assert(ym.test(m));
    if (!loaded.has(m)) {
      const exists = fs.existsSync(file(m));
      assert.equal(exists,counts.has(m),'Month missing from archive or index: '+m);
      const posts = exists ? read(m).posts : [];
      const rows = new Map();
      for (const p of posts) {
        assert(Object.hasOwn(accounts,p.channel) && p.published.slice(0,7) === m && /^\d{16,20}$/.test(p.id));
        assert(!rows.has(p.id),'Duplicate post '+p.id);
        rows.set(p.id,p);
      }
      assert.equal(rows.size,counts.get(m) || 0);
      loaded.set(m,rows);
    }
    return loaded.get(m);
  }

  function get(h) {
    return structuredClone({...state[h],avatar:accounts[h].avatar});
  }
  // Persist pagination only. Status messages belong in the Actions log.
  // Keep the previous check time when an unchanged feed would only create
  // another timestamp commit. History and recent scans have separate cursors.
  function progress(h,s) {
    const a = state[h];
    const next = {latest:s.latest,next:s.next,checked:s.checked,historyAt:s.historyAt,
      recentCursors:s.recentCursors,resume:s.resume,pending:s.pending,empty:s.empty};
    if (a.checked && a.latest === next.latest) next.checked = a.checked;
    state[h] = next;
    if (s.avatar) accounts[h].avatar = s.avatar;
  }
  function commit(h,s,posts) {
    const who = accounts[h];
    for (const {pinned,...p} of posts) {
      const m = p.published.slice(0,7), entries = month(m);
      const prior = entries.get(p.id);
      if (prior) {
        assert.equal(prior.channel,h);
        // An omitted quote or attachment must not erase an archived copy.
        if (prior.quotedPost && !p.quotedPost) {
          p.quote = prior.quote;
          p.quotedPost = prior.quotedPost;
        }
        if (!p.images.length && prior.images.length) p.images = prior.images;
        if (!p.text) p.text = prior.text;
        if (!p.likes) p.likes = prior.likes;
      } else {
        who.n++;
        if (!who.oldest || p.published < who.oldest) who.oldest = p.published;
        if (!who.newest || p.published > who.newest) who.newest = p.published;
      }
      const record = {...p,channel:h};
      if (JSON.stringify(record) !== JSON.stringify(prior)) {
        entries.set(p.id,record);
        dirty.add(m);
        if (!touched.has(h)) touched.set(h,new Map());
        touched.get(h).set(p.id,record);
        counts.set(m,entries.size);
      }
    }
    progress(h,s);
  }

  // Every post of the given accounts, read from the month files.
  function fromMonths(want) {
    const out = new Map([...want].map(h=>[h,new Map()]));
    for (const m of counts.keys()) for (const p of month(m).values()) out.get(p.channel)?.set(p.id,p);
    return out;
  }

  function verify() {
    const unique = new Set(), totals = new Map(), missing = new Set();
    for (const m of counts.keys()) {
      for (const p of month(m).values()) {
        assert(!unique.has(p.id),'Repeated post '+p.id);
        unique.add(p.id);
        totals.set(p.channel,1+(totals.get(p.channel)||0));
        for (const poster of p.images.concat(p.quotedPost?.images || [])) {
          const id = videoId(poster);
          if (id && !videos[id]) missing.add(id);
        }
      }
    }
    for (const [id,url] of Object.entries(videos)) assert.equal(safeVideo.exec(url)?.[1],id);
    for (const h of handles) assert.equal(totals.get(h)||0,accounts[h].n,'Count mismatch for @'+h);
    // Member files must hold exactly what the months hold. Any that is
    // missing or wrong is rebuilt by the next sync once it is deleted.
    let memberFiles = 0;
    for (const [h,rows] of fromMonths(handles)) {
      if (!fs.existsSync(memberFile(h))) continue;
      memberFiles++;
      const want = postsFile([...rows.values()].sort(byDate));
      assert.equal(fs.readFileSync(memberFile(h),'utf8'),want,
        'members/'+h+'.json differs from the month files. Delete it and run sync to rebuild it.');
    }
    assert.equal(unique.size,index.total);
    return {posts:unique.size,accounts:handles.length,memberFiles,unmapped:index.missing.length,
      videoLinks:Object.keys(videos).length,missingVideos:missing.size};
  }

  function save() {
    function write(key,text) {
      const dest = file(key);
      if (!fs.existsSync(dest) || fs.readFileSync(dest,'utf8') !== text) {
        fs.writeFileSync(dest+'.tmp',text);
        fs.renameSync(dest+'.tmp',dest);
      }
    }
    for (const m of dirty) {
      const rows = [...month(m).values()].sort(byDate);
      write(m,postsFile(rows));
    }
    // Member files: an account with new or changed posts has them merged into
    // its file. A missing file (the first save after this was added, or a new
    // account), or one whose count no longer matches, is rebuilt from the
    // months instead, so the folder repairs itself.
    fs.mkdirSync(path.join(folder,'members'),{recursive:true});
    const rebuild = new Set(handles.filter(h=>!fs.existsSync(memberFile(h))));
    const members = new Map();
    for (const [h,changed] of touched) {
      if (rebuild.has(h)) continue;
      const rows = new Map(JSON.parse(fs.readFileSync(memberFile(h),'utf8')).posts.map(p=>[p.id,p]));
      for (const [id,p] of changed) rows.set(id,p);
      if (rows.size === accounts[h].n) members.set(h,rows);
      else rebuild.add(h);
    }
    if (rebuild.size) for (const [h,rows] of fromMonths(rebuild)) members.set(h,rows);
    for (const [h,rows] of members) {
      assert.equal(rows.size,accounts[h].n,'Member file count for @'+h);
      write('members/'+h,postsFile([...rows.values()].sort(byDate)));
    }
    index.months = [...counts].sort(([a],[b])=>b.localeCompare(a));
    index.total = index.months.reduce((n,[,v])=>n+v,0);
    assert.equal(handles.reduce((n,h)=>n+accounts[h].n,0),index.total);
    write('state',format(state));
    write('videos',format(videos));
    write('index',format(index));
    dirty.clear();
    touched.clear();
  }
  return {handles,get,commit,save,verify,videos,accounts,missing:index.missing};
}
