import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRow,catalogueOptions } from '../src/registered-stage.mjs';
import { sourceOption } from '../src/registered-price.mjs';
import { validateChecks,mergeChecked,checkKind } from '../runner/registered-checks.mjs';

const before='2026-01-01T01:00:00.000Z', after='2026-01-01T02:00:00.000Z';
const old={id:'11:22:33',title:'보관 상품',productId:'11',itemId:'22',vendorItemId:'33',
  originalUrl:'https://www.coupang.com/vp/products/11?itemId=22&vendorItemId=33',observedAt:before,usedLowestPrice:7000};
const {row}=buildRow(old,{row:{usedLowestPrice:6000,verification:{fields:{usedLowestPrice:'minimum'}}}},'returns',after);
const data={products:[row],productCount:1,sourceKey:'returns',origin:checkKind,checkKind,collectionComplete:false,status:'partial',startedAt:after,finishedAt:after};

test('returns-only evidence survives the desktop and NAS path without overwriting other fields',()=>{
  validateChecks('returns',data);
  const updated=mergeChecked('returns',old,{...row,title:'wrong'});
  assert.equal(updated.title,old.title);
  assert.equal(updated.usedLowestPrice,6000);
  assert.equal(mergeChecked('returns',updated,row),null);
  assert.equal(mergeChecked('returns',{...old,listedOriginalPrice:8100},row),null);
  assert.throws(()=>validateChecks('specials',{...data,sourceKey:'specials'}));
});

test('legacy catalogue option keys are normalized only in their own market',()=>{
  const {options,rejected}=catalogueOptions({goldbox:{products:[old,{...old,id:'specials:11:22:33'}]}});
  assert.equal(rejected,1);assert.equal(options[0].product.id,'goldbox:11:22:33');
  assert.equal(sourceOption(options[0].product),old.originalUrl);
});
