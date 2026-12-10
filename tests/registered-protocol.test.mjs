import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { ServerSync } from '../src/sync.mjs';
import { decodeUpload } from '../runner/desktop-uploads.mjs';
const type='registered_price_check_v1';
const data={checkKind:type,runId:'test-registered-check',status:'partial',sourceKey:'returns',sourceUrl:'https://pages.coupang.com/p/54908',finishedAt:'2025-01-01T00:00:00.000Z',collectionComplete:false,productCount:1,products:[{productId:'1',itemId:'2',vendorItemId:'3',title:'test',originalUrl:'https://www.coupang.com/vp/products/1?itemId=2&vendorItemId=3',listedPrice:1000}]};
test('a legacy NAS never ingests a registered price check as a generic partial',()=>assert.throws(()=>decodeUpload(gzipSync(JSON.stringify({source:'returns',data})))));
test('only a live, credential-bound capability can route checks to the dedicated endpoint, including after restart',async()=>{
 const profile=fs.mkdtempSync(path.join(os.tmpdir(),'rp-protocol-'));
 try {
  let server={serverUrl:'https://example.test/one/',token:'fixture-a'},cap=false,clock=1000; const urls=[];
  const setup=()=>new ServerSync({profile,getServer:()=>server,now:()=>clock,fetchImpl:async(url)=>{
   urls.push(url);return Response.json(url.includes('rp-agent.php')?{ok:true,commands:[],capabilities:cap?[type]:[]}:{ok:true,kind:type,source:'returns',saved:0,reviewed:1});}});
  const s=setup(); await s.poll({});assert.throws(()=>s.enqueue('returns',data));
  cap=true;await s.poll({});assert.throws(()=>s.enqueue('returns',{...data,collectionComplete:true}));s.enqueue('returns',data);
  server={...server,token:'fixture-b'};assert.deepEqual(s.capabilities,[]);await s.poll({});await s.flush(true);assert.equal(s.pending().length,1);
  server={serverUrl:'https://example.test/one/',token:'fixture-a'};const again=setup();await again.flush(true);assert.equal(again.pending().length,1);
  await again.poll({});clock+=120001;await again.flush(true);assert.equal(again.pending().length,1);
  await again.poll({});await again.flush(true);assert.equal(again.pending().length,0);
  assert.equal(urls.filter(u=>u.endsWith('rp-registered-prices.php')).length,1);assert.equal(urls.filter(u=>u.includes('rp-ingest.php')).length,0);
 }finally{fs.rmSync(profile,{recursive:true,force:true});}
});
