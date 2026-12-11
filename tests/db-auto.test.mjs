import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import {DbLinkBatch} from '../src/db-link-batch.mjs';

function harness(t,n=4) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rp-bulk-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const rows=Array.from({length:n},(_,i)=>({id:'specials:'+(i+1)+':2:3',market:'specials',status:'pending',
    source:'https://www.coupang.com/vp/products/'+(i+1)+'?itemId=2&vendorItemId=3',revision:'rev'}));
  const db=new DbLinkBatch(dir), uploads=[],calls=[];
  const issue=async urls=>{
    calls.push(...urls);
    return {status:200,body:{rCode:'0',data:urls.map(originalUrl=>({originalUrl,landingUrl:originalUrl,shortenUrl:'https://link.coupang.com/a/test'})).reverse()}};
  };
  const relay=async(op,input)=>{
    if(op==='download') return {at:1,rows};
    if(op==='reserveGroup') {assert(input.rows.length<=10);return {tickets:Object.fromEntries(input.rows.map(r=>[r.id,'ticket'])),skip:{}};}
    assert.equal(op,'upload');uploads.push(input.id);return {ok:true};
  };
  return {db,rows,relay,uploads,calls,issue};
}
test('all pages: skip live links, protected and removed rows, upload staged work before issuing missing links',async t=>{
  const {db,rows,relay,uploads,calls,issue}=harness(t,67);
  rows[0].status='ready';rows[1].protected=true;rows[2].status='removed';rows[3].status='needs_review';
  db.save(rows[4].id,{stage:'staged',revision:'rev',ticket:'old',result:{originalUrl:rows[4].source}});
  const view=await db.run('fillAll',[],relay,{},issue);
  assert.equal(view.progress.applied,64);
  assert.equal(uploads[0],rows[4].id);
  assert.equal(calls.length,63);
  for(const row of [rows[0],rows[1],rows[2],rows[4]]) assert(!calls.includes(row.source));
  assert(view.rows.every(row=>!row.eligible));
});
test('server refresh before processing skips concurrent changes and preserves subset selection',async t=>{
  const {db,rows,relay,uploads,calls,issue}=harness(t);
  await db.run('download',[],relay);
  rows[0].status='ready';
  const race=async(op,input)=>op==='reserveGroup'?{tickets:{[rows[1].id]:'t'},skip:{[rows[2].id]:'changed'}}:relay(op,input);
  await db.run('fill',rows.slice(0,3).map(r=>r.id),race,{},issue);
  assert.deepEqual(uploads,[rows[1].id]);assert.deepEqual(calls,[rows[1].source]);
});
test('bad option held, temporary upload failure survives, no reissue of staged rows',async t=>{
  const {db,rows,relay,uploads,calls,issue}=harness(t,2);
  const down=async(op,x)=>{if(op==='upload')throw Error('offline');return relay(op,x);};
  await assert.rejects(db.run('fillAll',[],down,{},async urls=>{
    const result=await issue(urls);result.body.data[1].landingUrl+='9';return result;
  }),/offline/);
  assert.equal(db.view().rows[0].stage,'error');assert.equal(db.view().rows[1].stage,'staged');
  await db.run('fill',[rows[1].id],relay,{},issue);
  assert.deepEqual(uploads,[rows[1].id]);assert.equal(calls.length,2);
});
test('manual commands cannot reissue an already applied link',async t=>{
  const {db,rows,relay,issue,calls,uploads}=harness(t);
  rows[0].status='ready';await db.run('download',[],relay);
  await db.run('convert',[rows[0].id],relay,{},issue);
  await db.run('upload',[rows[0].id],relay,{},issue);
  assert.equal(calls.length+uploads.length,0);
});
