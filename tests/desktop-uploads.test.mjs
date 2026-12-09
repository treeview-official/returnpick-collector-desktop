import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { receiveDesktopUpload } from '../runner/desktop-uploads.mjs';

const batch = {source:'returns', data:{runId:'fixture',sourceUrl:'https://pages.coupang.com/p/54908',
  finishedAt:'2026-01-01T00:00:00Z',status:'partial',collectionComplete:false,productCount:1,
  products:[{productId:'1',itemId:'2',vendorItemId:'3',title:'상품'}]}};

function receiver(input) {
  const raw = gzipSync(JSON.stringify(input));
  const receipt = createHash('sha256').update(raw).digest('hex');
  const acknowledgements = [];
  const fetch = async (url, options) => {
    if (!new URL(url).search) return new Response(raw,{headers:{'X-RP-Receipt':receipt}});
    assert.equal(new URL(url).searchParams.get('ack'),receipt);
    acknowledgements.push(JSON.parse(options.body));
    return Response.json({ok:true});
  };
  return {fetch, acknowledgements};
}

test('database failure leaves a desktop upload available for retry', async () => {
  const relay = receiver(batch);
  await assert.rejects(receiveDesktopUpload({put:async () => {throw Error('database offline');}},'test',relay.fetch),/database offline/);
  assert.deepEqual(relay.acknowledgements,[]);
  await receiveDesktopUpload({put:async (source,data) => assert.equal(data.productCount,1)},'test',relay.fetch);
  assert.deepEqual(relay.acknowledgements,[{ok:true,source:'returns',saved:1}]);
});

test('wrong source is rejected before writing to the database', async () => {
  const relay = receiver({...batch,source:'specials'});
  await receiveDesktopUpload({put:assert.fail},'test',relay.fetch);
  assert.deepEqual(relay.acknowledgements,[{ok:false}]);
});
