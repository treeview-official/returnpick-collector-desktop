import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DbLinkBatch} from '../src/db-link-batch.mjs';

const row=(n,market='specials')=>({market,id:market+':'+n+':2:3',revision:'a',status:'pending',
  source:'https://www.coupang.com/vp/products/'+n+'?itemId=2&vendorItemId=3'});
const list=n=>Array.from({length:n},(_,i)=>row(i+1));
const result=originalUrl=>({originalUrl,landingUrl:originalUrl,shortenUrl:'https://link.coupang.com/a/test'});
const ok=urls=>({status:200,body:{rCode:'0',data:urls.map(result)}});
function setup(t,snapshots) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'db-refresh-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let now=0;
  const db=new DbLinkBatch(dir,{now:()=>now,sleep:async ms=>{now+=ms;}});
  const downloads=[],reservations=[],uploads=[];
  const relay=async(op,x)=>{
    if(op==='download') {
      downloads.push(now);
      assert(downloads.length<=snapshots.length,'unexpected refresh');
      return {at:downloads.length,rows:snapshots[downloads.length-1]};
    }
    if(op==='reserveGroup') {
      assert.equal(x.paced,true);
      assert(x.rows.length>0 && x.rows.length<=10);
      reservations.push({now,rows:x.rows});
      return {tickets:Object.fromEntries(x.rows.map(r=>[r.id,'t'+reservations.length])),skip:{}};
    }
    assert.equal(op,'upload');uploads.push(x);return {ok:true};
  };
  return {dir,db,relay,downloads,reservations,uploads};
}

test('fillAll replaces stale targets after pacing and re-ranks new deals without replaying terminal rows',async t=>{
  const first=list(16), deal=row(17,'goldbox');
  const second=[...first.slice(0,11),{...first[11],status:'ready'},{...first[12],protected:true},
    {...first[13],status:'offer_wait'},{...first[14],partner:'existing'},deal,deal];
  const {db,relay,downloads,reservations,uploads}=setup(t,[first,second]);
  const server=async(op,x)=>{
    const reply=await relay(op,x);
    if(op==='reserveGroup' && reservations.length===1) {
      delete reply.tickets[first[0].id];reply.skip[first[0].id]='option_busy';
      reply.quota={nextIn:300,reason:'pace'};
    }
    return reply;
  };
  const view=await db.run('fillAll',null,server,{},urls=>{
    const response=ok(urls);
    if(reservations.length===1) {
      const data=response.body.data;
      data.shift();data.push(data[0]);data[1].landingUrl+='9';
    }
    return response;
  });
  assert.deepEqual(downloads,[0,300000]);
  assert.deepEqual(reservations[1].rows.map(r=>r.id),[deal.id,first[10].id]);
  assert.equal(uploads.length,8);
  assert.equal(view.progress.total,12);
  assert.equal(view.progress.applied,8);
  assert.deepEqual(view.progress.skipReasons,{option_busy:1});
  assert.deepEqual(view.progress.holdReasons,{missing_result:1,duplicate_result:1,link_unverified:1});
  assert.match(view.rows[1].note,/결과 없음/);
  assert.equal(view.rows[4].stage,'applied');
  assert.equal(view.at,2);
});

test('quota wait refreshes once before reserving instead of polling while blocked',async t=>{
  const a=row(1),b={...a,revision:'b'};
  const {db,relay,downloads,reservations,uploads}=setup(t,[[a],[b]]);
  let waiting=true;
  const server=async(op,x)=>{
    if(op==='reserveGroup' && waiting) {waiting=false;return {wait:3600,quota:{reason:'quota'}};}
    return relay(op,x);
  };
  await db.run('fillAll',null,server,{},ok);
  assert.deepEqual(downloads,[0,3600000]);
  assert.equal(reservations[0].now,3600000);
  assert.deepEqual(uploads.map(r=>r.revision),['b']);
});

test('400 splits survive refresh and 429 retains tickets only for unchanged targets',async t=>{
  const [a,b,c]=list(3), changed={...c,revision:'b'};
  const {db,relay,downloads,reservations,uploads}=setup(t,[[a,b,c],[a,b,c],[b,changed]]);
  const server=async(op,x)=>{
    if(op==='failure') {assert.equal(x.limited,true);assert.equal(x.ticket,'t2');return {};}
    const reply=await relay(op,x);
    if(op==='reserveGroup' && reservations.length===1) reply.quota={nextIn:300};
    return reply;
  };
  await db.run('fillAll',null,server,{},urls=>{
    if(reservations.length===1) return {status:400,body:{}};
    if(reservations.length===2) return {status:429,body:{},retryAfter:600};
    return ok(urls);
  });
  assert.deepEqual(downloads,[0,300000,900000]);
  assert.deepEqual(reservations.map(g=>g.rows.map(r=>r.ticket)),[
    [undefined,undefined,undefined],['t1','t1'],['t2'],[undefined]]);
  assert.deepEqual(uploads.map(r=>[r.id,r.revision]),[[b.id,'a'],[c.id,'b']]);
});

test('unchanged rejected links stay held across refreshes, new versions are retried once',async t=>{
  const a=row(1),b={...a,revision:'b'};
  const {db,relay,reservations}=setup(t,[[a],[b],[a]]);
  let clock=0;db.now=()=>clock;
  const {progress}=await db.run('fillAll',null,relay,{},()=>{
    clock+=300000;return {status:400,body:{}};
  });
  assert.deepEqual(reservations.map(g=>g.rows[0].revision),['a','b']);
  assert.deepEqual(progress.holdReasons,{url_rejected:2});
  assert.equal(progress.total,2);
});

test('stop during refresh prevents new work and preserves a temporarily removed staged result',async t=>{
  const a=row(1),b=row(2);
  const {dir,db,relay,uploads}=setup(t,[[{...a,protected:true},b],[b]]);
  db.save(a.id,{stage:'staged',revision:a.revision,ticket:'saved',result:result(a.source)});
  const server=async(op,x)=>{
    if(op==='reserveGroup') return {wait:300};
    if(op==='download' && db.progress) await db.run('stop');
    return relay(op,x);
  };
  const {progress}=await db.run('fillAll',null,server,{},()=>assert.fail('unexpected issue'));
  assert.equal(progress.step,'작업 중지');assert.equal(progress.waitUntil,0);
  assert.equal(uploads.length,0);
  const saved=new DbLinkBatch(dir).view().rows.find(r=>r.id===a.id);
  assert.equal(saved.stage,'staged');assert.equal(saved.status,'removed');
});

test('manual fill does not refresh or expand selection after an extended wait',async t=>{
  const rows=list(12);
  const {db,relay,reservations,uploads}=setup(t,[rows]);
  const server=async(op,x)=>{
    const reply=await relay(op,x);
    if(op==='reserveGroup') reply.quota={nextIn:600};
    return reply;
  };
  await db.run('fill',rows.slice(1).map(r=>r.id),server,{},ok);
  assert.deepEqual(reservations.map(r=>r.now),[0,600000]);
  assert.deepEqual(uploads.map(r=>r.id),rows.slice(1).map(r=>r.id));
});

test('an invalid refresh aborts before issuing against an old snapshot and releases the busy flag',async t=>{
  const {db,relay,reservations}=setup(t,[[row(1)]]);
  const server=async(op,x)=>{
    if(op==='download' && db.progress) return {at:2,rows:null};
    const reply=await relay(op,x);
    if(op==='reserveGroup') return {wait:300};
    return reply;
  };
  await assert.rejects(db.run('fillAll',null,server,{},()=>assert.fail('stale issue')),/DB 목록/);
  assert.equal(db.busy,false);
  assert.equal(db.view().at,1);
  assert.equal(reservations.length,1);
});
