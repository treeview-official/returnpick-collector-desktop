import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { productKey } from '../src/engine/browser.mjs';

import { checkKind, mergeChecked, validateChecks } from './registered-checks.mjs';

const require = createRequire(import.meta.url);
const markets = new Set(['returns','goldbox','specials','partners_goldbox']);
const schema = [
  `CREATE TABLE IF NOT EXISTS collection_runs (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    source VARCHAR(24) NOT NULL, finished_at DATETIME(3) NOT NULL, complete BOOLEAN NOT NULL,
    product_count INT UNSIGNED NOT NULL, metadata LONGTEXT NOT NULL,
    UNIQUE KEY observation_batch (source,complete,finished_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS price_observations (
    run_id BIGINT UNSIGNED NOT NULL, product_key VARCHAR(250) NOT NULL,
    observed_at DATETIME(3) NOT NULL, listed_price BIGINT UNSIGNED NULL,
    used_lowest_price BIGINT UNSIGNED NULL, original_price BIGINT UNSIGNED NULL,
    product_json LONGTEXT NOT NULL,
    PRIMARY KEY (run_id,product_key), INDEX option_history (product_key,observed_at),
    FOREIGN KEY (run_id) REFERENCES collection_runs(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE OR REPLACE VIEW current_products AS
    SELECT r.source, r.finished_at, o.* FROM collection_runs r
    JOIN price_observations o ON o.run_id=r.id
    JOIN (SELECT source,MAX(finished_at) AS newest FROM collection_runs WHERE complete=1 GROUP BY source) s
      ON s.source=r.source AND s.newest=r.finished_at WHERE r.complete=1`
];

function stamp(value) {
  const n = Date.parse(value);
  if (!Number.isFinite(n)) throw Error('유효한 수집 시각이 필요합니다.');
  return new Date(n).toISOString().slice(0,23).replace('T',' ');
}
function price(value) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw Error('유효하지 않은 가격');
  return value;
}
export function batchInfo(source,data) {
  if (!markets.has(source)) throw Error('알 수 없는 상품군');
  const official = source === 'partners_goldbox';
  const {products, ...meta} = data;
  const count = official ? meta.count : meta.productCount;
  const complete = official ? true : meta.collectionComplete;
  if (!Array.isArray(products) || !products.length || products.length !== count || typeof complete !== 'boolean' ||
      (official && meta.source !== 'coupang-partners-goldbox')) throw Error('수집 건수 또는 상태 오류');
  return { source, complete, count, finished:stamp(official ? meta.observedAt : meta.finishedAt), meta, official };
}
function observation(row,info,order) {
  const key = info.official ? String(row.productId) : productKey(row);
  if (!key || key === '::' || key.length > 250 || !(row.title || row.productName) ||
      (info.official && !/^\d+$/.test(key))) throw Error('상품 식별 정보 오류');
  return [key, row.observedAt ? stamp(row.observedAt) : info.finished,
    price(info.official ? row.productPrice : row.listedPrice), price(row.usedLowestPrice),
    price(row.listedOriginalPrice), JSON.stringify({ ...row, order: row.order ?? order })];
}

export function validateBatch(source, data) {
  const info=batchInfo(source,data);
  const keys=new Set();
  for (const row of data.products) {
    const [key]=observation(row,info);
    if (keys.has(key)) throw Error('동일 회차에 중복된 상품 식별값');
    keys.add(key);
  }
  return info;
}

export function connectionPool(root) {
  const mysql = require(fs.existsSync(new URL('./mysql-driver.cjs',import.meta.url)) ? './mysql-driver.cjs' : 'mysql2/promise');
  const host = process.env.RP_DB_HOST;
  return mysql.createPool({
    ...(host ? {host, port:Number(process.env.RP_DB_PORT || 3306)} : {socketPath:path.join(root,'db-socket','db.sock')}),
    user:'rp_ingest', database:'returnpick', timezone:'Z', charset:'utf8mb4',
    password:fs.readFileSync(process.env.RP_DB_PASSWORD_FILE || path.join(root,'.mariadb-password'),'utf8').trim(),
    connectionLimit:2, connectTimeout:7000
  });
}

export function database(root) {
  const pool = connectionPool(root);
  let initialized = false;
  async function ready() {
    if (initialized) return;
    for (const ddl of schema) await pool.query(ddl);
    initialized = true;
  }
  async function put(source, data) {
    const info = batchInfo(source,data);
    await ready();
    const c=await pool.getConnection();
    try {
      await c.beginTransaction();
      // A zero count is visible only inside the transaction creating this run.
      await c.execute(`INSERT INTO collection_runs(source,finished_at,complete,product_count,metadata)
        VALUES (?,?,?,0,?) ON DUPLICATE KEY UPDATE id=id`,
        [source,info.finished,Number(info.complete),JSON.stringify(info.meta)]);
      const [[run]] = await c.execute('SELECT id,product_count FROM collection_runs WHERE source=? AND finished_at=? AND complete=? FOR UPDATE',
        [source,info.finished,Number(info.complete)]);
      if (run.product_count && run.product_count !== info.count) throw Error('기존 회차의 건수와 다릅니다.');
      if (!run.product_count) {
        for (let start=0;start<info.count;start+=100) {
          const values = data.products.slice(start,start+100).map((row,i)=>[run.id,...observation(row,info,start+i)]);
          const placeholders=values.map(()=>'(?,?,?,?,?,?,?)').join(',');
          await c.execute('INSERT INTO price_observations(run_id,product_key,observed_at,listed_price,used_lowest_price,original_price,product_json) VALUES '+placeholders, values.flat());
        }
        await c.execute('UPDATE collection_runs SET product_count=? WHERE id=?',[info.count,run.id]);
      }
      await c.commit();
      return run.product_count ? 'unchanged' : 'stored';
    } catch(e) { await c.rollback(); throw e; }
    finally { c.release(); }
  }
  async function putChecked(source, data, receipt) {
    validateChecks(source, data);
    await ready();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      // Serialize against other price checks and the complete snapshot defining membership.
      const [[base]] = await conn.execute(
        'SELECT id,finished_at FROM collection_runs WHERE source=? AND complete=1 ORDER BY finished_at DESC LIMIT 1 FOR UPDATE', [source]);
      if (!base) throw Error('Missing catalogue snapshot');
      const info = batchInfo(source,data);
      const [[existing]] = await conn.execute(
        'SELECT product_count,metadata FROM collection_runs WHERE source=? AND complete=0 AND finished_at=? FOR UPDATE', [source,info.finished]);
      if (existing) {
        await conn.commit();
        return JSON.parse(existing.metadata).receipt === receipt ? Number(existing.product_count) : 0;
      }
      const rows = [];
      for (const input of data.products) {
        const [[prior]] = await conn.execute(
          `SELECT o.product_json FROM price_observations o JOIN collection_runs r ON r.id=o.run_id
           WHERE r.source=? AND o.product_key=? AND (r.id=? OR (r.complete=0 AND r.finished_at>? AND o.observed_at>?))
           ORDER BY o.observed_at DESC,r.finished_at DESC,r.id DESC LIMIT 1 FOR UPDATE`,
          [source,productKey(input),base.id,base.finished_at,base.finished_at]);
        if (!prior) continue;
        const row = mergeChecked(source,JSON.parse(prior.product_json),input);
        if (row && Date.parse(row.observedAt) > Number(base.finished_at)) rows.push({...row,priceCheckPriorAt:input.priceCheck.previousObservedAt});
      }
      if (rows.length) {
        const meta={sourceKey:source,sourceUrl:data.sourceUrl,origin:checkKind,receipt,
          collectionComplete:false,productCount:rows.length,status:'partial',finishedAt:data.finishedAt};
        const [run]=await conn.execute('INSERT INTO collection_runs(source,finished_at,complete,product_count,metadata) VALUES (?,?,0,?,?)',
          [source,info.finished,rows.length,JSON.stringify(meta)]);
        for (const row of rows) await conn.execute('INSERT INTO price_observations(run_id,product_key,observed_at,listed_price,used_lowest_price,original_price,product_json) VALUES (?,?,?,?,?,?,?)',
          [run.insertId,...observation(row,info,row.order ?? 0)]);
      }
      await conn.commit();
      return rows.length;
    } catch (error) { await conn.rollback(); throw error; }
    finally { conn.release(); }
  }
  const spool=path.join(root,'pending-db');
  fs.mkdirSync(spool,{recursive:true});
  async function save(source,data) {
    const info=validateBatch(source,data);
    const id=createHash('sha256').update(JSON.stringify([source,info.finished,info.complete])).digest('hex');
    const file=path.join(spool,id+'.json');
    const temp=file+'.'+randomUUID()+'.tmp';
    fs.writeFileSync(temp,JSON.stringify({source,data}));
    fs.renameSync(temp,file);
    const status=await put(source,data);
    fs.rmSync(file,{force:true});
    return status;
  }
  async function drain() {
    for (const f of fs.readdirSync(spool).filter(f=>f.endsWith('.json'))) {
      const file=path.join(spool,f);
      if (!fs.existsSync(file)) continue;
      const record=JSON.parse(fs.readFileSync(file,'utf8'));
      await put(record.source,record.data);
      fs.rmSync(file,{force:true});
    }
  }
  async function counts() {
    await ready();
    const [rows]=await pool.query(`SELECT source, complete, COUNT(*) runs, SUM(product_count) expected,
      (SELECT COUNT(*) FROM price_observations o JOIN collection_runs r2 ON r2.id=o.run_id
        WHERE r2.source=r.source AND r2.complete=r.complete) observations
      FROM collection_runs r GROUP BY source, complete ORDER BY source,complete`);
    return rows;
  }
  return {save, put, putChecked, drain, counts, ready, close:()=>pool.end()};
}
