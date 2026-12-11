import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {DbLinkBatch} from '../src/db-link-batch.mjs';
import {DatabaseSync} from 'node:sqlite';
test('legacy import selects only an exact published return option and holds lost USED_DETAIL',async()=>{
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'legacy-batch-'));
  try {
    const source='https://www.coupang.com/vp/products/1?itemId=2&vendorItemId=3&landingType=USED_DETAIL';
    const file=path.join(profile,'old.sqlite');
    const db=new DatabaseSync(file);
    db.exec('CREATE TABLE return_affiliate_links (source_url TEXT, shorten_url TEXT, landing_url TEXT, generated_at INTEGER)');
    const insert=db.prepare('INSERT INTO return_affiliate_links VALUES (?, ?, ?, 1)');
    for(const value of [source,source.replace('products/1','products/5')]) insert.run(value,'https://link.coupang.com/a/old',value);
    db.close();
    const batch=new DbLinkBatch(profile);
    batch.importLegacy(file);
    const rows=[{id:'1:2:3',market:'returns',source,revision:'A'},{id:'9:2:3',market:'returns',source:source.replace('products/1','products/9')}];
    const relay=async op=>op==='download'?{at:42,rows}:{tickets:{'1:2:3':'abc'},skip:{}};
    const view=await batch.run('download',[],relay);
    assert.equal(view.rows.filter(row=>!row.protected).length,1);
    let calls=0;
    const result=await batch.run('convert',['1:2:3','local-1','9:2:3'],relay,{},async ([url])=>{
      calls++;
      return {status:200,body:{rCode:'0',data:[{originalUrl:url,landingUrl:url.split('&landingType')[0],shortenUrl:'https://link.coupang.com/a/new'}]}};
    });
    assert.equal(calls,1);
    assert.equal(result.rows.find(row=>row.id==='1:2:3').stage,'error');
    assert.match(result.rows.find(row=>row.id==='1:2:3').note,/반품 상세 조건 누락/);
  } finally {fs.rmSync(profile,{recursive:true,force:true});}
});
test('DB conversion remains local and survives restart until explicitly uploaded',async()=>{
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'db-batch-'));
  const row={market:'returns',id:'1:2:3',source:'https://www.coupang.com/vp/products/1?itemId=2&vendorItemId=3&landingType=USED_DETAIL',revision:'A'};
  const actions=[];
  let uploads=0;
  const relay=async(action,input)=>{
    actions.push(action);
    if(action==='download') return {rows:[row],at:1};
    if(action==='reserveGroup') return {tickets:{[row.id]:'T'},skip:{}};
    assert.equal(input.revision,'A');
    if(++uploads===1) throw Error('연결 중단');
    return {ok:true};
  };
  try {
    const batch=new DbLinkBatch(profile);
    await batch.run('download',[],relay);
    const issue=async()=>({status:200,body:{rCode:'0',data:[{originalUrl:row.source,shortenUrl:'https://link.coupang.com/a/test',landingUrl:row.source}]}});
    await batch.run('convert',[row.id],relay,{},issue);
    assert.deepEqual(actions,['download','reserveGroup']);
    const resumed=new DbLinkBatch(profile);
    await resumed.run('download',[],relay);
    await resumed.run('upload',[row.id],relay);
    assert.equal(resumed.view().rows[0].stage,'staged');
    await resumed.run('upload',[row.id],relay);
    assert.equal(resumed.view().rows[0].stage,'applied');
  } finally {fs.rmSync(profile,{recursive:true,force:true});}
});
