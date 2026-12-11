import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { identify, verifiedResponse, prepareLinks, returnOffer } from '../src/preflight.mjs';
import { issueOnPc } from '../src/partner-worker.mjs';
import { ServerSync } from '../src/sync.mjs';
import { LinkQueue } from '../src/link-queue.mjs';
import { PRODUCTION_UPLOAD } from '../src/settings.mjs';

const item = (n,used=false)=>({productId:String(n),itemId:'22',vendorItemId:'33',title:'test',listedPrice:200,
  originalUrl:'https://www.coupang.com/vp/products/'+n+'?itemId=22&vendorItemId=33'+(used?'&landingType=USED_DETAIL':'')});
const batch=(rows,source='specials')=>({source,data:{runId:'test_1',sourceKey:source,productCount:rows.length,products:rows,
  finishedAt:'2026-01-01T00:00:00.000Z',collectionComplete:true,status:'complete'}});
const issued=originalUrl=>({originalUrl,landingUrl:originalUrl,shortenUrl:'https://link.coupang.com/a/test'});
const mock=(ready={})=>({
  async request(action,data){
    if(action==='index') return {version:1,ready,review:{}};
    if(action==='reserve') return {wait:0};
    if(action==='commit') return {accepted:data.rows.map(o=>o.id)};
    throw Error(action);
  },
  async issue(urls){ return {status:200,body:{rCode:'0',data:urls.map(issued).reverse()}}; }
});

test('PC: do not lose a return option, accept a valid wrapper, reject wrong or duplicated identifiers',()=>{
  const p=identify('returns',item(1,true)),r=issued(p.source);
  assert(verifiedResponse(p,r));
  assert(!identify('returns',item(1)));
  assert(!identify('goldbox',{...item(1),itemId:'42'}));
  assert(!verifiedResponse(p,{...r,landingUrl:item(1).originalUrl}));
  assert(!verifiedResponse(p,{...r,shortenUrl:'https://link.coupang.com.evil.example/x'}));
  assert(!verifiedResponse(p,{...r,landingUrl:r.landingUrl+'&itemId=22'}));
  r.landingUrl='https://link.coupang.com/re/AFFSDP?pageKey=1&itemId=22&vendorItemId=33&landingType=USED_DETAIL';
  assert(verifiedResponse(p,r));
  assert(!verifiedResponse(p,{...r,landingUrl:r.landingUrl.replace('33','44')}));
});

test('return offer requires recent consistent price, quantity and return grade',()=>{
  const now=Date.now(),row={...item(5,true),observedAt:new Date(now).toISOString(),usedLowestPrice:12300,
    usedOfferSummary:'새 상품, 반품 - 최상 (3)최저12,300원',displayedOfferCount:3,conditionLabels:['새 상품','반품 - 최상']};
  assert(returnOffer(row,now));
  for(const bad of [{usedLowestPrice:100},{conditionLabels:['반품 - 상']},{soldOut:true},{displayedOfferCount:2},
    {observedAt:new Date(now-73*3600000).toISOString()},{priceCheck:{fields:['listedPrice']}}])
    assert.equal(returnOffer({...row,...bad},now),null);
});
test('approved options hash reuses current evidence with zero API calls; stale evidence stays local',async()=>{
  const row={...item(5,true),observedAt:new Date().toISOString(),usedLowestPrice:12300,
    usedOfferSummary:'새 상품, 반품 - 중 (3)최저12,300원',displayedOfferCount:3,conditionLabels:['반품 - 중']};
  const p=identify('returns',row),client={request:async op=>{assert.equal(op,'index');
    return {version:1,ready:{},review:{[p.id]:p.hash},options:{[p.id]:[p.hash]}};}};
  assert.equal((await prepareLinks(batch([row],'returns'),client)).wire.data.productCount,1);
  assert.equal((await prepareLinks(batch([{...row,soldOut:true}],'returns'),client)).wire,null);
});
test('only the known official options wrapper can omit USED_DETAIL',async()=>{
  const row={...item(5,true),observedAt:new Date().toISOString(),usedLowestPrice:12300,
    usedOfferSummary:'반품 - 중 (3)최저12,300원',displayedOfferCount:3,conditionLabels:['반품 - 중']};
  const p=identify('returns',row),landingUrl='https://link.coupang.com/re/AFFSDP?pageKey=5&itemId=22&vendorItemId=33&lptag=test';
  const result={originalUrl:p.source,landingUrl,shortenUrl:'https://link.coupang.com/a/sample'};
  assert(!verifiedResponse(p,result));assert(verifiedResponse(p,result,true));
  for(const url of [landingUrl+'&landingType=NEW',landingUrl+'&itemId=22',landingUrl.replace('=33','=44'),landingUrl+'&url=x',landingUrl+'&lptag=test'])
    assert(!verifiedResponse(p,{...result,landingUrl:url},true));
  const client=mock(),real=client.request;
  client.request=async(op,x)=>{if(op==='commit') assert.equal(x.rows[0].offer.usedLowestPrice,12300);return real(op,x);};
  client.issue=async()=>({status:200,body:{rCode:'0',data:[result]}});
  assert.equal((await prepareLinks(batch([row],'returns'),client)).wire.data.productCount,1);
});
test('PC signs a batch and maps results by original URL, with no secret in output',async()=>{
  const sources=[item(1).originalUrl,item(2).originalUrl];
  const result=await issueOnPc(sources,{access:'test-access',secret:'test-secret'},async(url,init)=>{
    assert.deepEqual(JSON.parse(init.body).coupangUrls,sources);
    return Response.json({rCode:0,data:sources.map(s=>({...issued(s),unused:'test-secret'})).reverse()});
  });
  assert.deepEqual(result.body.data,sources.map(issued).reverse());
});
test('single conversion failure is isolated, partial uploads cannot wipe the previous listing',async()=>{
  const client=mock(), pass=client.issue;
  client.issue=urls=>urls.includes(item(1).originalUrl)?{status:200,body:{rCode:'400',rMessage:'url convert failed'}}:pass(urls);
  const {wire,retry}=await prepareLinks(batch([item(1),item(2)]),client);
  assert.equal(wire.data.collectionComplete,false);assert.equal(wire.data.status,'partial');
  assert.equal(wire.data.productCount,1);assert.equal(wire.data.products[0].productId,'2');
  assert.equal(retry.data.products[0].productId,'1');
  assert.notEqual(retry.data.runId,wire.data.runId);
});
test('no call on price change, new source requires a new link, throttling never uploads an unverified row',async()=>{
  const p=identify('goldbox',item(1)),client=mock({[p.id]:[p.hash]});
  client.issue=()=>assert.fail('no calls');
  const a=await prepareLinks(batch([{...item(1),listedPrice:400}],'goldbox'),client);
  assert.equal(a.wire.data.status,'complete');
  client.request=async op=>op==='reserve'?{wait:60}:{version:1,ready:{[p.id]:[p.hash]},review:{}};
  const b=await prepareLinks(batch([{...item(1),originalUrl:p.source+'&sourceType=x'}],'goldbox'),client);
  assert.equal(b.wire,null);assert.equal(b.retry.data.productCount,1);
});
test('outbox: receipt retry after restart sends frozen bytes, deferred items are sent separately only after validation',async t=>{
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'rp-gate-'));
  t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));
  let now=Date.now(), pending=true, allow=false, n=0;
  const events=[],sent=[];
  const client=mock();
  const req=client.request;
  client.request=(op,data)=>{events.push(op);return req(op,data);};
  client.issue=async urls=>{events.push('issue');n++;return {status:200,body:{rCode:'0',data:urls.map(x=>x===item(1).originalUrl&&!allow?{}:issued(x))}};};
  const create=()=>new ServerSync({profile,now:()=>now,getServer:()=>({serverUrl:PRODUCTION_UPLOAD,token:'token'}),
    linkQueue:new LinkQueue(profile,()=>({}),()=>false,()=>({...client,proof:'fixture'})),fetchImpl:async(url,options)=>{
      assert.match(url,/rp-preflight.php\?action=ingest/);events.push('upload');
      const raw=options.body, id=createHash('sha256').update(raw).digest('hex');
      const {data}=JSON.parse(gunzipSync(raw));sent.push({id,data});
      return pending?Response.json({receipt:id,pending:true},{status:202}):Response.json({ok:true,source:'specials',saved:data.productCount,receipt:id});
    }});
  let sync=create();
  sync.enqueue('specials',batch([item(1),item(2)]).data);
  await sync.flush();
  assert.deepEqual(events,['index','reserve','issue','commit','upload']);
  assert.deepEqual(sent[0].data.products,[item(2)]);
  pending=false;sync=create();await sync.flush();assert.equal(n,1);
  assert.equal(sent[0].id,sent[1].id);assert.equal(sync.status().preflight.waiting,1);
  allow=true;now+=86400000;await sync.flush();
  assert.equal(sent.at(-1).data.products[0].productId,'1');
  assert.equal(sync.status().preflight.waiting,0);
});
test('all held finishes the stage locally without a fake DB success, blocked auth cannot fall back to normal upload',async t=>{
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'rp-gate-'));
  t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));
  let uploads=0;
  const sync=new ServerSync({profile,getServer:()=>({serverUrl:PRODUCTION_UPLOAD,token:'token'}),fetchImpl:()=>uploads++,
    linkQueue:new LinkQueue(profile,()=>null,()=>false,()=>mock())});
  const file=sync.enqueue('returns',batch([item(1)],'returns').data);
  await sync.flush();const result=await sync.waitForUploads([file]);
  assert.equal(result.status,'held');assert.equal(result.held,1);assert.equal(uploads,0);
  sync.linkQueue=new LinkQueue(profile,()=>null);
  sync.enqueue('specials',batch([item(2)]).data);
  await sync.flush();assert.equal(uploads,0);assert.equal(sync.pending().length,1);assert.match(sync.lastUploadError,/발급 키/);
});


test('repeated observations replace stale deferred entries without publishing them', async t=>{
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'rp-gate-'));
  t.after(()=>fs.rmSync(profile,{recursive:true,force:true}));
  const client=mock();
  client.issue=()=>({status:429,retryAfter:120,body:{}});
  const request=client.request;
  client.request=(action,data)=>action==='pause'?{ok:true}:request(action,data);
  const sync=new ServerSync({profile,getServer:()=>({serverUrl:PRODUCTION_UPLOAD,token:'t'}),
    linkQueue:new LinkQueue(profile,()=>null,()=>false,()=>client),fetchImpl:()=>assert.fail('no uploads')});
  for(const rows of [[item(1),item(2)],[item(1)]]) {
    sync.enqueue('specials',batch(rows).data);
    await sync.flush();
    assert.equal(sync.status().preflight.waiting,2);
  }
  assert.equal(sync.pending().length,0);
});
