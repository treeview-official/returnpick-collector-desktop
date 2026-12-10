import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {DbLinkBatch} from '../src/db-link-batch.mjs';
test('DB conversion remains local and survives restart until explicitly uploaded',async()=>{
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'db-batch-'));
  const row={id:'1:2:3',source:'https://www.coupang.com/vp/products/1?itemId=2&vendorItemId=3',revision:'A'};
  const actions=[];
  let uploads=0;
  const relay=async(action,input)=>{
    actions.push(action);
    if(action==='download') return {rows:[row],at:1};
    if(action==='reserve') return {ticket:'T'};
    assert.equal(input.revision,'A');
    if(++uploads===1) throw Error('연결 중단');
    return {ok:true};
  };
  try {
    const batch=new DbLinkBatch(profile);
    await batch.run('download',[],relay);
    const issue=async()=>({status:200,body:{rCode:'0',data:[{originalUrl:row.source,shortenUrl:'https://link.coupang.com/a/test',landingUrl:row.source}]}});
    await batch.run('convert',[row.id],relay,{},issue);
    assert.deepEqual(actions,['download','reserve']);
    const resumed=new DbLinkBatch(profile);
    await resumed.run('download',[],relay);
    await resumed.run('upload',[row.id],relay);
    assert.equal(resumed.view().rows[0].stage,'staged');
    await resumed.run('upload',[row.id],relay);
    assert.equal(resumed.view().rows[0].stage,'applied');
  } finally {fs.rmSync(profile,{recursive:true,force:true});}
});
