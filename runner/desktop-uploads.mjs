import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { validateBatch } from './database.mjs';
import { SOURCE_URL as returns } from '../src/engine/browser.mjs';
import { SOURCE_URL as goldbox } from '../src/engine/goldbox.mjs';
import { SOURCE_URL as specials } from '../src/engine/specials.mjs';

import {checkKind,validateChecks} from './registered-checks.mjs';

const urls={returns,goldbox,specials};
export function decodeUpload(raw) {
  const {source,data}=JSON.parse(gunzipSync(raw,{maxOutputLength:48*1024*1024}));
  if (!Object.hasOwn(urls,source) || data.sourceUrl!==urls[source] || (data.sourceKey && data.sourceKey!==source) ||
      data.origin || data.checkKind !== undefined || !/^[\w-]{1,128}$/.test(data.runId || '') || Date.parse(data.finishedAt)>Date.now() ||
      data.status!==(data.collectionComplete?'complete':'partial')) throw Error('Invalid desktop run');
  validateBatch(source,data);
  if (data.collectionComplete) {
    for (const row of data.products) {
      const url=new URL(row.originalUrl);
      if (![row.productId,row.itemId,row.vendorItemId].every(id=>/^\d+$/.test(String(id))) ||
          url.protocol!=='https:' || !/(^|\.)coupang\.com$/.test(url.hostname) || url.username || url.password)
        throw Error('Invalid catalogue option');
    }
  }
  return {source,data};
}

export async function receiveDesktopUpload(db,token,fetchImpl=fetch) {
  const endpoint='https://todaykeywords.kr/project/returnpick/collector/worker.php';
  const post=(suffix,body)=>fetchImpl(endpoint+suffix,{method:'POST',redirect:'error',headers:{'X-RP-Token':token,'X-RP-Checks':checkKind},
    body,signal:AbortSignal.timeout(45000)});
  const res=await post('');
  if (res.status===204) return false;
  if (!res.ok) throw Error('Upload queue HTTP '+res.status);
  const raw=Buffer.from(await res.arrayBuffer());
  const id=createHash('sha256').update(raw).digest('hex');
  if (raw.length>8*1024*1024 || id!==res.headers.get('x-rp-receipt')) throw Error('Upload transfer checksum mismatch');
  let batch;
  try {
    if (res.headers.get('x-rp-kind') === checkKind) {
      batch=JSON.parse(gunzipSync(raw,{maxOutputLength:512*1024}));
      if (!Object.hasOwn(urls,batch.source) || batch.data.sourceUrl!==urls[batch.source]) throw Error('Invalid market');
      validateChecks(batch.source,batch.data);
    } else batch=decodeUpload(raw);
  } catch { batch=null; /* Record a permanent input rejection; transient DB errors retry. */ }
  let result={ok:false};
  if (batch && batch.data.checkKind === checkKind) {
    const saved = await db.putChecked(batch.source,batch.data,id);
    result={ok:true,source:batch.source,kind:checkKind,reviewed:batch.data.productCount,saved};
  } else if (batch) {
    await db.put(batch.source,batch.data);
    result={ok:true, source:batch.source, saved:batch.data.productCount};
  }
  const ack=await post('?ack='+id,JSON.stringify(result));
  if (!ack.ok || !(await ack.json()).ok) throw Error('Upload acknowledgement failed');
  console.log('Desktop upload',id.slice(0,12),result.ok?result.source:'rejected',result.saved||0);
  return true;
}
