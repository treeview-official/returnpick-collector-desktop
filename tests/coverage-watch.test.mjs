import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {recordCoverage} from '../src/coverage-watch.mjs';
const row=(i,end=5000)=>({productId:1,itemId:2,vendorItemId:i,promotionEndAtEstimated:new Date(end).toISOString(),listedPrice:991234});
const data=(runId,products,collectionComplete=true)=>({runId,products,collectionComplete});
function env(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'rp-cover-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}
test('coverage: missing options survive one complete round, not partial, never save prices',t=>{
 const dir=env(t),run=(...args)=>recordCoverage(dir,'specials',data(...args),1000);
 assert.equal(run('a',[row(1),row(2),row(2),row(3,500),{...row(4),soldOut:true}]).count,2);
 assert.equal(run('a',[]),null);assert.equal(run('b',[],false),null);
 const b=run('c',[row(5)]);assert.equal(b.missing,2);assert.equal(b.fresh,1);
 const c=run('d',[row(1),row(5)]);assert.equal(c.back,1);assert.equal(c.cleared,1);
 assert.equal(run('e',[row(2)]).back,0);
 assert.ok(!fs.readFileSync(path.join(dir,'checkpoints','coverage-specials.json'),'utf8').includes('991234'));
});
test('coverage: a sharp fall is visible, markets and unknown deadlines are isolated',t=>{
 const dir=env(t),run=(market,id,ps)=>recordCoverage(dir,market,data(id,ps),1000);
 run('specials','a',Array.from({length:30},(_,i)=>row(i)));
 assert.equal(run('goldbox','b',[row(1)]).before,0);
 assert.equal(run('specials','b',[{...row(2),promotionEndAtEstimated:null}]).alert,true);
 assert.equal(run('specials','c',[row(3)]).missing,0);
 assert.equal(run('returns','d',[row(4)]),null);
});
