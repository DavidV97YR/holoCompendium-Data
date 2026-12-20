import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from './store.mjs';
import { scan } from './scan.mjs';
import { parsePage, profile } from './profiles.mjs';

const post = n => ({id:'212345678900000000'+n,published:'2026-11-01T00:00:0'+n+'.000Z',
  text:'Post '+n,images:[],likes:'1'});
const page = (ids,next=null) => ({posts:ids.map(post),next});
function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(),'x-posts-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const out = join(root,'data','x-posts');
  fs.mkdirSync(out,{recursive:true});
  function write(name,data) { fs.writeFileSync(join(out,name+'.json'),JSON.stringify(data)); }
  write('index',{accounts:{alice:{handle:'Alice',org:'hololive',n:0}},missing:[],months:[],total:0});
  write('state',{alice:{}});
  write('videos',{});
  const load = () => openStore('hololive',root);
  return {load,out};
}
test('new checks stop at overlap, preserve history and deduplicate after a fresh checkout',async t=>{
  const {load}=fixture(t);
  const store=load();
  await scan(store,'alice',false,async()=>page([3,2],'older'));
  store.save();
  const next=load();
  let calls=0;
  await scan(next,'alice',false,async()=>{calls++;return page([4,3],'not-history')});
  assert.equal(calls,1);
  assert.equal(next.get('alice').next,'older');
  await scan(next,'alice',true,async(h,c)=>{assert.equal(c,'older');return page([2,1])});
  next.save();
  const done=load();
  assert.equal(done.verify().posts,4);
  assert.equal(done.get('alice').latest,post(4).id);
  assert.equal(done.get('alice').next,null);
});
test('failed reads leave the archive and progress intact',async t=>{
  const {load,out}=fixture(t);
  const store=load();
  await scan(store,'alice',false,async()=>page([4,3],'older'));
  store.save();
  const contents=()=>fs.readdirSync(out,{recursive:true}).sort().filter(f=>fs.statSync(join(out,f)).isFile()).map(f=>f+'\n'+fs.readFileSync(join(out,f),'utf8'));
  const before=contents(), next=load();
  await assert.rejects(scan(next,'alice',false,async()=>{throw Error('Teapawt HTTP 503')}),/503/);
  next.save();
  assert.deepEqual(contents(),before);
});
test('unchanged scans do not create a timestamp-only commit',async t=>{
  const {load,out}=fixture(t);
  const store=load();
  const read=async()=>page([2,1],'older');
  await scan(store,'alice',false,read,'2026-11-01T01:00:00.000Z');
  store.save();
  const before=fs.readFileSync(join(out,'state.json'),'utf8');
  const next=load();
  await scan(next,'alice',false,read,'2026-11-02T01:00:00.000Z');
  next.save();
  assert.equal(fs.readFileSync(join(out,'state.json'),'utf8'),before);
});
test('pinned posts do not advance the latest marker or trigger a full history read',async t=>{
  const {load}=fixture(t),store=load();
  await scan(store,'alice',false,async()=>page([2,1],'older'));
  const seen=[];
  await scan(store,'alice',false,async(h,c)=>{
    seen.push(c);
    return c ? page([3,2],'ignore') : {posts:[{...post(8),pinned:true},post(4)],next:'more'};
  });
  assert.deepEqual(seen,[null,'more']);
  assert.equal(store.get('alice').latest,post(4).id);
});
test('only originals and quotes are kept, including the matching video link',async()=>{
  const clip='https://video.twimg.com/amplify_video/123/vid/avc1/720x1280/Foo.mp4?tag=29';
  const poster='https://pbs.twimg.com/amplify_video_thumb/123/img/foo.jpg';
  const item=(n,extra='')=>'<div class="timeline-item"><a class="tweet-link" href="/Alice/status/'+post(n).id+'"></a>'+
    extra+'<div class="tweet-content">Original</div></div>';
  const quote='<div class="quote"><a class="quote-link" href="/Bob/status/'+post(1).id+'"></a>'+
    '<div class="quote-text">Hello</div><video poster="'+poster+'"><source src="'+clip+'"></video></div>';
  const got=parsePage(item(2)+quote+item(3,'<div class="retweet-header"></div>')+
    item(4,'<div class="replying-to"></div>')+'<div class="timeline-end"></div>','alice');
  assert.deepEqual(got.posts.map(p=>p.id),[post(2).id]);
  assert.deepEqual(got.posts[0].images,[]);
  assert.deepEqual(got.posts[0].quotedPost.images,[poster]);
  assert.equal(got.videos['123'],clip);
  await assert.rejects(profile('invalid/path'),/Invalid handle/);
  assert.throws(()=>parsePage('<p>Not available</p>','alice'),/unavailable/);
});
test('member files hold each account\'s whole history and rebuild themselves',async t=>{
  const {load,out}=fixture(t);
  const members=join(out,'members','alice.json');
  const ids=()=>JSON.parse(fs.readFileSync(members,'utf8')).posts.map(p=>p.id);
  const store=load();
  await scan(store,'alice',false,async()=>page([3,2],'older'));
  store.save();
  assert.deepEqual(ids(),[post(3).id,post(2).id]);
  // New posts are merged in, newest first, and an edited post is replaced.
  const next=load();
  await scan(next,'alice',false,async()=>({posts:[{...post(4),text:'Four'},{...post(3),likes:'9'}],next:'x'}));
  next.save();
  assert.deepEqual(ids(),[post(4).id,post(3).id,post(2).id]);
  assert.equal(JSON.parse(fs.readFileSync(members,'utf8')).posts[1].likes,'9');
  assert.equal(load().verify().memberFiles,1);
  // A deleted file is rebuilt on the next save, even with nothing new to add.
  fs.rmSync(members);
  const again=load();
  again.save();
  assert.deepEqual(ids(),[post(4).id,post(3).id,post(2).id]);
  // A file that disagrees with the months fails the check.
  fs.writeFileSync(members,'{"posts":[\n]}\n');
  assert.throws(()=>load().verify(),/members\/alice\.json differs/);
});
test('an empty older page ends the history only after three separate runs',async t=>{
  const {load}=fixture(t);
  const store=load();
  await scan(store,'alice',false,async()=>page([3,2],'older'));
  store.save();
  const empty={posts:[],next:null,empty:true};
  for (const n of [1,2]) {
    const run=load();
    await assert.rejects(scan(run,'alice',true,async(h,c)=>{assert.equal(c,'older');return empty}),
      err=>err.waiting===true && new RegExp('try '+n+' of 3').test(err.message));
    run.save();
    assert.equal(load().get('alice').next,'older');
  }
  const last=load();
  await scan(last,'alice',true,async()=>empty);
  last.save();
  assert.equal(load().get('alice').next,null);
  assert.equal(load().get('alice').empty,undefined);
  assert.equal(load().verify().posts,2);
  // A recent check never takes an empty deeper page as the end.
  const sync=load();
  await assert.rejects(scan(sync,'alice',false,async(h,c)=>c ? empty : page([5,4],'deeper')),/Empty profile page/);
});
test('posts between empty answers start the count again',async t=>{
  const {load}=fixture(t);
  const store=load();
  await scan(store,'alice',false,async()=>page([5,4],'p1'));
  store.save();
  const empty={posts:[],next:null,empty:true};
  let run=load();
  await assert.rejects(scan(run,'alice',true,async()=>empty),/try 1 of 3/);
  run.save();
  run=load();
  await scan(run,'alice',true,async()=>page([3,2],'p2'));
  run.save();
  assert.equal(load().get('alice').empty,undefined);
  for (const n of [1,2]) {
    run=load();
    await assert.rejects(scan(run,'alice',true,async()=>empty),new RegExp('try '+n+' of 3'));
    run.save();
  }
  assert.equal(load().get('alice').next,'p2');
});
test('a "Load newest" link with "No items found" is an empty page, not an error',()=>{
  const html='<a class="profile-card-username" href="/Alice">@Alice</a><div class="timeline-item show-more"><a href="/alice">Load newest</a></div>'+
    '<div class="timeline-header"><h2 class="timeline-none">No items found</h2></div>';
  const got=parsePage(html,'alice');
  assert.equal(got.empty,true);
  assert.deepEqual(got.warnings,[]);
  assert.deepEqual(got.posts,[]);
  // A real page with a "Load newest" link still reads its posts.
  const item='<div class="timeline-item"><a class="tweet-link" href="/Alice/status/'+post(2).id+'"></a><div class="tweet-content">Hi</div></div>';
  const real=parsePage('<div class="timeline-item show-more"><a href="/alice">Load newest</a></div>'+item+'<div class="timeline-end"></div>','alice');
  assert.deepEqual(real.posts.map(p=>p.id),[post(2).id]);
  assert.deepEqual(real.warnings,[]);
});
