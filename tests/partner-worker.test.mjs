import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { issueOnPc, runPartnerWork } from '../src/partner-worker.mjs';
import { PRODUCTION_UPLOAD } from '../src/settings.mjs';
const keys={access:'fixture-access',secret:'fixture-secret'};
const source='https://www.coupang.com/vp/products/1?itemId=2&vendorItemId=3';
test('PC signs only the official deeplink endpoint and excludes unrecognized response fields', async()=>{
  const result=await issueOnPc(source,keys,async(url, options)=>{
    assert.equal(new URL(url).origin,'https://api-gateway.coupang.com');
    const signature=createHmac('sha256',keys.secret).update('261210T120000ZPOST'+new URL(url).pathname).digest('hex');
    assert.ok(options.headers.Authorization.endsWith('signature='+signature));
    assert.equal(options.redirect,'error');
    assert.deepEqual(JSON.parse(options.body),{coupangUrls:[source]});
    return Response.json({rCode:0,data:[{originalUrl:source, extra:'unexpected'}]});
  },new Date('2026-12-10T12:00:00Z'));
  assert.deepEqual(result.body,{rCode:'0',data:[{originalUrl:source}]});
});
test('results survive lost upload replies without calling Coupang twice; custom servers cannot receive the worker credential',async()=>{
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'rp-pc-test-'));
  let calls=0, finishes=0;
  const fetcher=async(url)=>{
    if(url.includes('action=claim')) return Response.json({ok:true,job:{id:'a'.repeat(48),nonce:'b'.repeat(48),source}});
    if(url.includes('action=finish')) { if(++finishes === 1) throw Error('offline'); return Response.json({ok:true}); }
    calls++; return Response.json({rCode:'400',rMessage:'url convert failed'});
  };
  const opts={profile,server:{serverUrl:PRODUCTION_UPLOAD,token:'fixture'},keys,fetcher};
  try {
    await runPartnerWork({...opts,server:{...opts.server,serverUrl:'https://example.org/'}});
    assert.equal(calls,0);
    await assert.rejects(runPartnerWork(opts),/offline/);
    await runPartnerWork(opts);
    assert.equal(calls,1);
    assert.equal(finishes,2);
  } finally {fs.rmSync(profile,{recursive:true,force:true});}
});
