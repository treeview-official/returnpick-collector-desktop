// Runs against a throwaway local MariaDB with no production mounts or credentials.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { database } from '../runner/database.mjs';
import { publishCatalogue } from '../runner/catalogue.mjs';
import { importSnapshot } from '../runner/inbox.mjs';
import { SOURCE_URL } from '../src/engine/browser.mjs';
import { writeJson } from '../src/storage.mjs';

const mysql=createRequire(new URL('../runner/package.json',import.meta.url))('mysql2/promise');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rp-db-'));
const name='rp-db-test-'+randomUUID().slice(0,8);
const password=randomBytes(32).toString('hex');
const docker=(args,env=process.env)=>execFileSync('docker',args,{encoding:'utf8',env,windowsHide:true}).trim();
let started=false, db, inspect;
try {
  docker(['run','-d','--rm','--name',name,'--tmpfs','/var/lib/mysql','-p','127.0.0.1::3306',
    '-e','MARIADB_ROOT_PASSWORD','-e','MARIADB_USER=rp_ingest','-e','MARIADB_PASSWORD','-e','MARIADB_DATABASE=returnpick','mariadb:11.4'],
    {...process.env,MARIADB_PASSWORD:password,MARIADB_ROOT_PASSWORD:randomBytes(32).toString('hex')});
  started=true;
  const port=Number(docker(['port',name,'3306/tcp']).split(':').at(-1));
  process.env.RP_DB_PORT=String(port);
  process.env.RP_DB_HOST='127.0.0.1';
  process.env.RP_DB_PASSWORD_FILE=path.join(dir,'password');
  fs.writeFileSync(process.env.RP_DB_PASSWORD_FILE,password);
  db=database(dir);
  for (let tries=0;;tries++) {
    try { await db.ready(); break; }
    catch(e) { if(tries===60) throw e; await sleep(1000); }
  }
  inspect=await mysql.createConnection({host:'127.0.0.1',port,user:'rp_ingest',password,database:'returnpick'});
  const count=async (table)=>(await inspect.query('SELECT COUNT(*) n FROM '+table))[0][0].n;
  const batch=(day,price)=>({sourceUrl:SOURCE_URL,productCount:2,collectionComplete:true,status:'complete',
    finishedAt:'2026-01-0'+day+'T12:00:00.000Z',products:['11','12'].map((v,i)=>({
      productId:'1',itemId:'2',vendorItemId:v,title:'같은 상품',originalUrl:'https://www.coupang.com/vp/products/1?itemId=2&vendorItemId='+v,listedPrice:price+i,usedLowestPrice:i?null:0}))});
  const inbox=path.join(dir,'inbox','returns','latest-complete.json');
  writeJson(inbox,batch(2,9000));
  assert.equal(await importSnapshot(dir,'returns',db.save),'accepted');
  assert.equal(await importSnapshot(dir,'returns',db.save),'unchanged');
  writeJson(inbox,batch(1,12000));
  assert.equal(await importSnapshot(dir,'returns',db.save),'unchanged');
  const partial={...batch(3,8000),collectionComplete:false,status:'partial'};
  await db.save('returns',partial);
  const newer=batch(4,7000);
  await Promise.all([db.put('returns',newer),db.put('returns',newer)]);
  const bad=batch(5,100);bad.products[1]=bad.products[0];
  await assert.rejects(db.put('returns',bad));
  await db.put('partners_goldbox',{source:'coupang-partners-goldbox',observedAt:newer.finishedAt,count:1,
    products:[{productId:1,productName:'같은 상품',productPrice:15000}]});
  assert.equal(await count('collection_runs'),5);
  assert.equal(await count('price_observations'),9);
  assert.equal(await count('current_products'),3);
  const [rows]=await inspect.query("SELECT listed_price,used_lowest_price FROM current_products WHERE source='returns' ORDER BY product_key");
  assert.deepEqual(rows.map(r=>r.listed_price),[7000,7001]);
  assert.deepEqual(rows.map(r=>r.used_lowest_price),[0,null]);
  const out=path.join(dir,'catalogue.json');
  await assert.rejects(publishCatalogue(inspect,out));
  for (const source of ['specials','goldbox']) await db.put(source,batch(2,1100));
  const rev=await publishCatalogue(inspect,out);
  const feed=JSON.parse(fs.readFileSync(out));
  assert.equal(feed.products[0].listedPrice,7000);
  assert.equal(feed.goldbox.products[1].id,'goldbox:1:2:12');
  assert.equal(feed.specials.count,2);
  await db.put('returns',{...batch(5,55),collectionComplete:false,status:'partial'});
  assert.notEqual(await publishCatalogue(inspect,out,rev),rev);
  const merged=JSON.parse(fs.readFileSync(out));
  assert.equal(merged.products[0].listedPrice,55);
  assert.equal(merged.updatedOptionCount,2);
  assert.equal(merged.count,2);
  assert.equal(merged.collectedAt,newer.finishedAt);
  await db.put('returns',batch(6,500));
  assert.notEqual(await publishCatalogue(inspect,out,rev),rev);
  assert.equal(JSON.parse(fs.readFileSync(out)).products[0].listedPrice,500);
  console.log('MariaDB integration passed: replay, concurrent duplicate, old run, partial run, options, prices, rollback, separate API.');
} finally {
  await inspect?.end(); await db?.close();
  if(started) docker(['stop',name]);
  fs.rmSync(dir,{recursive:true,force:true});
}
