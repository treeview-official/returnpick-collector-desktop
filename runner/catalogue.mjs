import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectionPool } from './database.mjs';

const markets = ['returns', 'goldbox', 'specials'];
const fields = ('productId itemId vendorItemId title imageUrl listedPrice listedOriginalPrice listedDiscountPercent ' +
  'usedLowestPrice conditionLabels displayedOfferCount usedOfferSummary observedAt soldPercent soldPercentDisplay ' +
  'remainingTimeDisplay remainingSecondsAtObservation promotionEndAtEstimated timerSource reviewCount reviewCountDisplay ' +
  'reviewCountLowerBound reviewCountExact ratingValue ratingScale deliveryTypes deliveryBadgeUrl deliveryMessage ' +
  'pricePromotionLabel soldOut remainingPercentDisplay remainingPercentBucket deliveryDisplay deliveryBadges').split(' ');

function marketBlock(source, run, products) {
  const meta = JSON.parse(run.metadata);
  if (!products.length || products.length !== run.product_count) throw Error(source + ': incomplete product list');
  products.sort((a,b) => (a.order ?? Infinity) - (b.order ?? Infinity));
  if (meta.origin === 'published_catalogue') {
    const { origin, status, productCount, collectionComplete, finishedAt, ...block } = meta;
    return { ...block, products };
  }
  const groups = meta.coverage?.categories || [];
  const names = new Map(groups.map(c => [c.id ?? c.name, c.name]));
  const categories = [...new Set(groups.map(c => c.name).filter(Boolean))];
  const published = products.map((row, order) => {
    const ids = [row.productId, row.itemId, row.vendorItemId];
    if (!ids.every(id => /^\d+$/.test(String(id)))) throw Error(source + ': incomplete option ID');
    const url = new URL(row.originalUrl);
    if (url.protocol !== 'https:' || !/(^|\.)coupang\.com$/.test(url.hostname) || url.username || url.password)
      throw Error(source + ': invalid product URL');
    const item = Object.fromEntries(fields.filter(k => Object.hasOwn(row,k)).map(k => [k,row[k]]));
    const sections = (row.sections || []).map(s => names.get(s) || (source === 'specials' ? s : null));
    return { ...item, ...(source === 'returns' ? {} : { sourceKey:source }),
      id:[...(source === 'returns' ? [] : [source]), ...ids].join(':'), order,
      categories:[...new Set(sections.filter(Boolean))], originalUrl:url.href, affiliateUrl:url.href };
  });
  return { ...(source === 'returns' ? {} : { sourceKey:source }), sourceUrl:meta.sourceUrl, complete:true,
    count:published.length, collectedAt:meta.finishedAt, categories, categoryCount:categories.length,
    carouselPages:(meta.coverage?.carousels || []).reduce((n,c) => n + (c.pages?.length || 0),0),
    products:published };
}

export async function publishCatalogue(pool, output, lastRevision) {
  const [runs] = await pool.query(`SELECT r.id,r.source,r.product_count,r.metadata FROM collection_runs r
    JOIN (SELECT source, MAX(finished_at) latest FROM collection_runs WHERE complete=1
      AND source IN ('returns','goldbox','specials') GROUP BY source) s
      ON s.source=r.source AND s.latest=r.finished_at WHERE r.complete=1 ORDER BY r.source`);
  if (runs.length !== markets.length) throw Error('Waiting for a complete run in each market');
  const [partials] = await pool.query(`SELECT p.id,p.source,p.metadata,p.product_count FROM collection_runs p
    JOIN (SELECT source,MAX(finished_at) latest FROM collection_runs WHERE complete=1 GROUP BY source) b
      ON b.source=p.source AND p.finished_at>b.latest
    WHERE p.complete=0 AND p.source IN ('returns','goldbox','specials') ORDER BY p.finished_at,p.id`);
  const revision = [...runs,...partials].map(r => r.source + '-' + r.id).join('.');
  if (lastRevision === revision && fs.existsSync(output)) return revision;
  const blocks = {};
  for (const run of runs) {
    const [rows] = await pool.execute('SELECT product_json FROM price_observations WHERE run_id=? ORDER BY product_key',[run.id]);
    blocks[run.source] = marketBlock(run.source, run, rows.map(r => JSON.parse(r.product_json)));
  }
  for (const source of markets) {
    const block = blocks[source];
    const refreshed = new Map();
    const previous = new Map(block.products.map(p => [p.id,p]));
    for (const run of partials.filter(r => r.source === source)) {
      const [rows] = await pool.execute('SELECT product_json FROM price_observations WHERE run_id=? ORDER BY product_key',[run.id]);
      const meta = JSON.parse(run.metadata);
      for (const record of rows) {
        const raw = JSON.parse(record.product_json);
        const observedAt = raw.observedAt || meta.finishedAt;
        if (!(Date.parse(observedAt) > Date.parse(block.collectedAt)) || Date.parse(observedAt)>Date.now()) continue;
        let item;
        try { item = marketBlock(source,{metadata:run.metadata,product_count:1},[raw]).products[0]; }
        catch { continue; } // Partial rows with missing option IDs or invalid links cannot be published.
        const old = refreshed.get(item.id) || previous.get(item.id);
        if (meta.origin === 'registered_price_check_v1') {
          if (!old || Date.parse(old.observedAt) !== Date.parse(raw.priceCheckPriorAt)) continue;
          const prices = {};
          for (const key of ['listedPrice','listedOriginalPrice','usedLowestPrice','listedDiscountPercent'])
            if (Object.hasOwn(raw,key)) prices[key]=raw[key];
          refreshed.set(item.id,{...old,...prices,observedAt});
          continue;
        }
        if (Date.parse(refreshed.get(item.id)?.observedAt || old?.observedAt) >= Date.parse(observedAt)) continue;
        refreshed.set(item.id,{...item,observedAt,order:raw.order ?? 0,
          categories:item.categories.length ? item.categories : old?.categories || [],
          affiliateUrl:old?.affiliateUrl || item.affiliateUrl});
      }
    }
    if (refreshed.size) {
      const latest = [...refreshed.values()].sort((a,b)=>Date.parse(b.observedAt)-Date.parse(a.observedAt) || a.order-b.order);
      block.latestObservationAt=latest[0].observedAt;
      block.updatedOptionCount=latest.length;
      block.fullCount=block.count;
      block.products=[...latest,...block.products.filter(p=>!refreshed.has(p.id))].map((p,order)=>({...p,order}));
      block.count=block.products.length;
      block.categories=[...new Set([...(block.categories || []),...latest.flatMap(p=>p.categories)])];
      block.categoryCount=block.categories.length;
    }
  }
  const feed = { ...blocks.returns, goldbox:blocks.goldbox, specials:blocks.specials, catalogueRevision:revision };
  const temp = output + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(feed), { flag:'wx', mode:0o644 });
    fs.renameSync(temp, output);
  } finally { fs.rmSync(temp, {force:true}); }
  return revision;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const output = process.env.RP_CATALOGUE_FILE || '/published/catalogue.json';
  if (process.getuid?.() === 0) {
    const {uid,gid} = fs.statSync(path.dirname(output));
    if (!uid) throw Error('A non-root publication directory owner is required');
    process.setgroups([]); process.setgid(gid); process.setuid(uid);
  }
  const pool = connectionPool(process.env.RP_DATA || '/data');
  let revision;
  do {
    try {
      const next = await publishCatalogue(pool,output,revision);
      if (revision !== next) console.log('Published',next);
      revision = next;
    } catch (e) {
      console.error('Catalogue publication pending', e.code || e.message);
      if (process.argv.includes('--once')) process.exitCode = 1;
    }
    if (process.argv.includes('--once')) break;
    await sleep(60000);
  } while (true);
  await pool.end();
}
