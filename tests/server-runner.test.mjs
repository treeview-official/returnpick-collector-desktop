import test from 'node:test';
const persist = async () => {};
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accessLimit, eligible, publishable } from '../runner/policy.mjs';
import { importSnapshot } from '../runner/inbox.mjs';
import { writeJson } from '../src/storage.mjs';
import { SOURCE_URL } from '../src/engine/browser.mjs';
import { pollGoldbox } from '../runner/partners.mjs';

test('official Goldbox keeps independent observations, honors throttling and sends no request without keys', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'rp-api-'));
  t.after(() => fs.rmSync(root,{recursive:true, force:true}));
  let calls = 0;
  const opts = { persist, now: Date.UTC(2026,11,9), accessKey:'example', secretKey:'example',
    request: async (url, init) => {
      calls++;
      assert.equal(new URL(url).hostname,'api-gateway.coupang.com');
      assert.match(init.headers.Authorization,/signed-date=261209T000000Z, signature=[a-f0-9]{64}$/);
      return Response.json({rCode:'0',data:[{productId:123,productName:'예시',productPrice:5900}]});
    }};
  assert.equal(await pollGoldbox(root,{...opts,accessKey:''}),'credentials_missing');
  assert.equal(calls,0);
  assert.equal(await pollGoldbox(root,opts),'collected');
  const file=path.join(root,'partners','goldbox','latest.json'), saved=fs.readFileSync(file,'utf8');
  assert.equal(await pollGoldbox(root,opts),'collected');
  assert.equal(calls,1);
  opts.now+=3600001;
  assert.equal(await pollGoldbox(root,{...opts,request:async()=>Response.json({rCode:'0',data:[]})}),'failed');
  opts.now+=3600001;
  assert.equal(await pollGoldbox(root,{...opts,request:async()=>new Response('',{status:403})}),'blocked');
  assert.equal(await pollGoldbox(root,{...opts,now:opts.now+86400000}),'blocked');
  assert.equal(fs.readFileSync(file,'utf8'),saved);
});

const response = (status, retry) => ({ status: () => status, headers: () => ({'retry-after':retry}) });
test('403 stays suspended across restarts and 429 honors both Retry-After formats', () => {
  assert.equal(eligible(JSON.parse(JSON.stringify(accessLimit(response(403), 0))), 9e12), false);
  for (const value of ['7200', 'Thu, 01 Jan 1970 02:00:00 GMT']) {
    const limit = accessLimit(response(429,value),0);
    assert.equal(eligible(limit,7199999), false);
    assert.equal(eligible(limit,7200000), true);
  }
});
test('a complete nonempty snapshot is required', () => {
  for (const x of [{}, {status:'complete',collectionComplete:true,products:[],productCount:0},
    {status:'partial',collectionComplete:false,products:[{}],productCount:1}]) assert.equal(publishable(x),false);
});
test('NAS import accepts a complete run once, retains last good after stale, partial or malformed input', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'rp-inbox-'));
  t.after(() => fs.rmSync(root,{recursive:true, force:true}));
  const file = path.join(root,'inbox','returns','latest-complete.json');
  const out = path.join(root,'accepted','returns.json');
  const data = {sourceUrl:SOURCE_URL,status:'complete',collectionComplete:true,finishedAt:'2026-01-02T00:00:00Z',
    productCount:1,products:[{title:'상품',productId:'1',itemId:'2',vendorItemId:'3'}]};
  assert.equal(await importSnapshot(root,'returns',persist),'waiting');
  writeJson(file,data);
  assert.equal(await importSnapshot(root,'returns',persist),'accepted');
  assert.equal(await importSnapshot(root,'returns',persist),'unchanged');
  writeJson(file,{...data,finishedAt:'2026-01-01T00:00:00Z'});
  assert.equal(await importSnapshot(root,'returns',persist),'unchanged');
  for (const change of [{collectionComplete:false},{sourceKey:'specials'},{productCount:0}]) {
    writeJson(file,{...data,...change}); await assert.rejects(importSnapshot(root,'returns',persist));
  }
  fs.writeFileSync(file,'{'); await assert.rejects(importSnapshot(root,'returns',persist));
  assert.deepEqual(JSON.parse(fs.readFileSync(out)),data);
});
