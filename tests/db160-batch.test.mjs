import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DbLinkBatch} from '../src/db-link-batch.mjs';

function row(n,market='specials',extra={}) {
  const used=market==='returns';
  return {id:(used?'':market+':')+n+':2:3',market,revision:'rev',status:'pending',visible:true,priced:true,ended:false,
    source:`https://www.coupang.com/vp/products/${n}?itemId=2&vendorItemId=3`+(used?'&landingType=USED_DETAIL':''),...extra};
}
const ok=urls=>({status:200,body:{rCode:'0',data:urls.map(originalUrl=>({originalUrl,landingUrl:originalUrl,shortenUrl:'https://link.coupang.com/a/test'}))}});
const reject=()=>({status:400,body:{}});
const ids=rows=>rows.map(r=>r.id);
function harness(t,rows) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'db160-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const h={rows,now:1000,groups:[],uploads:[],downloads:0};
  h.restart=()=>h.db=new DbLinkBatch(dir,{now:()=>h.now,sleep:async ms=>{h.now+=ms;}});
  h.restart();
  h.relay=async(op,x)=>{
    if(op==='download') return {at:++h.downloads,rows:h.rows};
    if(op==='reserveGroup') {
      assert.equal(x.paced,true);assert(x.rows.length>0&&x.rows.length<=10);
      h.groups.push(ids(x.rows));
      return {tickets:Object.fromEntries(x.rows.map(r=>[r.id,'ticket'])),skip:{}};
    }
    assert.equal(op,'upload');h.uploads.push(x.id);return {};
  };
  h.auto=(issue=ok)=>h.db.run('fillAll',null,h.relay,{},issue);
  return h;
}

test('fillAll excludes hidden and ended, prioritizes confirmed offers, then uses the existing stable order',async t=>{
  const rows=[row(1,'goldbox',{priced:false}),row(2,'goldbox',{visible:false}),row(3,'specials',{ended:true}),
    row(4,'specials'),row(5,'goldbox',{status:'needs_review'}),row(6,'rocketfresh'),row(7,'goldbox'),
    row(8,'returns'),row(9,'returns',{offerCheck:'verified'}),row(10,'specials'),row(11,'goldbox',{protected:true}),
    row(12,'goldbox',{status:'ready'}),row(13,'returns',{status:'offer_wait'}),row(14,'specials',{visible:0,ended:1,priced:null})];
  const h=harness(t,rows);
  const {progress}=await h.auto();
  assert.deepEqual(h.groups,[[7,4,10,6,9,8,5,1,14].map(n=>rows[n-1].id)]);
  assert.deepEqual(progress.excludedReasons,{hidden:1,ended:1});
  assert.equal(progress.total,9);assert.equal(progress.applied,9);
  h.groups.length=0;
  await h.db.run('fill',ids(rows.slice(0,4)),h.relay,{},ok);
  assert.deepEqual(h.groups,[ids(rows.slice(0,4))]);
});

test('hidden staged work remains staged for explicit upload; visible staged work is drained first',async t=>{
  const a=row(1,'goldbox',{visible:false}),b=row(2),c=row(3);
  const h=harness(t,[a,b,c]);
  await h.db.run('download',[],h.relay);
  await h.db.run('convert',[a.id,c.id],h.relay,{},ok);
  h.restart();
  const view=await h.auto(urls=>{assert.deepEqual(h.uploads,[c.id]);assert.deepEqual(urls,[b.source]);return ok(urls);});
  assert.equal(view.rows[0].stage,'staged');
  await h.db.run('upload',[a.id],h.relay);
  assert.deepEqual(h.uploads,[c.id,b.id,a.id]);
});

test('isolated 400 holds survive restart, absence and download without extending the window or consuming quota',async t=>{
  const a=row(1),h=harness(t,[a]);
  const start=h.now;
  assert.deepEqual((await h.auto(reject)).progress.holdReasons,{url_rejected:1});
  h.rows=[];
  assert.deepEqual((await h.db.run('download',[],h.relay)).rows,[]);
  h.restart();h.rows=[a,a];h.now+=600000;
  const {progress,rows}=await h.auto();
  assert.equal(rows[0].eligible,true);assert.match(rows[0].note,/변환 거절/);
  assert.equal(progress.deferred,1);assert.deepEqual(progress.deferredReasons,{url_rejected:1});
  assert.equal(progress.failed,0);assert.equal(progress.calls,0);assert.equal(progress.total,0);
  assert.equal(progress.nextRetryAt,start+86400000);
  h.now=progress.nextRetryAt-1;
  assert.equal((await h.auto()).progress.deferred,1);assert.equal(h.groups.length,1);
  h.now++;
  assert.equal((await h.auto()).progress.applied,1);assert.equal(h.groups.length,2);
});

test('same option with new URL or identical URL for another market is not held; manual retry still checks the landing option',async t=>{
  const a=row(1),b=row(2),h=harness(t,[a,b]);
  await h.auto(reject);
  const alias=row(1,'rocketfresh'),changed={...b,source:b.source+'&tracking=changed'};
  h.rows=[a,alias,changed];h.restart();
  assert.equal((await h.auto()).progress.deferred,1);
  assert.deepEqual(h.uploads,[changed.id,alias.id]);
  const manual=await h.db.run('fill',[a.id],h.relay,{},urls=>{
    const response=ok(urls);response.body.data[0].landingUrl+='9';return response;
  });
  assert.deepEqual(manual.progress.holdReasons,{link_unverified:1});
  assert.equal(manual.progress.applied,0);
  await h.db.run('convert',[a.id],h.relay,{},ok);
  h.restart();h.rows=[a];
  const done=await h.auto(()=>assert.fail('staged result must not be reissued'));
  assert.equal(done.progress.applied,1);assert.equal(done.progress.deferred,0);
});

test('temporary response failures expire before persistent option failures; counts are not duplicated on refresh',async t=>{
  const a=row(1),b=row(2),h=harness(t,[a,b]);
  await h.auto(()=>{const response=ok([b.source]);response.body.data[0].landingUrl+='9';return response;});
  const start=h.now;
  h.restart();h.rows.push(row(3));
  const p=(await h.auto(urls=>{assert.deepEqual(urls,[row(3).source]);h.now+=300000;return ok(urls);})).progress;
  assert.equal(p.refreshes,1);assert.equal(p.deferred,2);
  assert.deepEqual(p.deferredReasons,{missing_result:1,link_unverified:1});
  assert.equal(p.nextRetryAt,start+1800000);
  h.now=p.nextRetryAt;h.rows=[a,b];
  const next=(await h.auto()).progress;
  assert.deepEqual(h.groups.at(-1),[a.id]);assert.deepEqual(next.deferredReasons,{link_unverified:1});
});

test('a newly verified return offer releases an offer hold, not the option validation requirement',async t=>{
  const a=row(1,'returns',{offerCheck:'stale'}),h=harness(t,[a]);
  const options=urls=>{
    const response=ok(urls);
    response.body.data[0].landingUrl='https://link.coupang.com/re/AFFSDP?pageKey=1&itemId=2&vendorItemId=3&lptag=test';
    return response;
  };
  assert.deepEqual((await h.auto(options)).progress.holdReasons,{offer_wait:1});
  assert.deepEqual((await h.auto()).progress.deferredReasons,{offer_wait:1});
  h.rows=[{...a,offerCheck:'verified'}];
  assert.equal((await h.auto(options)).progress.applied,1);
  assert.deepEqual(h.uploads,[a.id]);
});

test('a refresh after a 400 drops newly hidden and ended rows from both retry halves',async t=>{
  const [a,b,c,d]=[1,2,3,4].map(n=>row(n));
  const h=harness(t,[a,b,c,d]);
  const {progress}=await h.auto(urls=>{
    if(h.groups.length!==1) return ok(urls);
    h.rows=[{...a,visible:false},b,c,{...d,ended:true}];h.now+=300000;
    return reject();
  });
  assert.deepEqual(h.groups,[[a.id,b.id,c.id,d.id],[b.id],[c.id]]);
  assert.deepEqual(h.uploads,[b.id,c.id]);
  assert.deepEqual(progress.excludedReasons,{hidden:1,ended:1});
  assert.equal(progress.failed,0);assert.equal(progress.deferred,0);
});

test('a server reservation conflict gets a short retry window; changed records do not',async t=>{
  const a=row(1),b=row(2),h=harness(t,[a,b]);
  const relay=h.relay;
  h.relay=async(op,x)=>op==='reserveGroup'?{skip:{[a.id]:'option_busy',[b.id]:'changed'},tickets:{}}:relay(op,x);
  const {progress}=await h.auto(()=>assert.fail('no ticket'));
  assert.deepEqual(progress.skipReasons,{option_busy:1,changed:1});
  h.relay=relay;h.restart();
  const next=(await h.auto()).progress;
  assert.deepEqual(h.groups,[[b.id]]);
  assert.deepEqual(next.deferredReasons,{option_busy:1});
  assert.equal(next.nextRetryAt,h.now+900000);
  h.rows=[a];h.now=next.nextRetryAt;
  assert.equal((await h.auto()).progress.applied,1);
});
