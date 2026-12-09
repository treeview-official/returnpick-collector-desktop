import fs from 'node:fs';
import path from 'node:path';

export async function backfill(root,db) {
  const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
  const dir=path.join(root,'migration');
  const catalogue=path.join(dir,'catalogue.json');
  if (fs.existsSync(catalogue)) {
    const {goldbox,specials,...returns}=read(catalogue);
    for (const [source,block] of Object.entries({returns,goldbox,specials})) {
      if (!block?.complete || !block.count || block.count!==block.products.length) throw Error('기존 카탈로그가 불완전합니다.');
      const {products,...meta}=block;
      await db.put(source,{...meta, products, status:'complete', collectionComplete:true,
        productCount:block.count, finishedAt:block.collectedAt, origin:'published_catalogue'});
    }
  }
  const sample=path.join(dir,'returns-sample.json');
  if (fs.existsSync(sample)) {
    const raw=read(sample);
    if (raw.collectionComplete!==false || raw.status!=='partial') throw Error('부분 수집 원본을 확인하세요.');
    await db.put('returns',raw);
  }
  for (const source of ['returns','goldbox','specials']) {
    for (const file of [path.join(root,'accepted',source+'.json'),path.join(root,source,'latest-complete.json')])
      if (fs.existsSync(file)) await db.put(source,read(file));
  }
  const official=path.join(root,'partners','goldbox','latest.json');
  if (fs.existsSync(official)) await db.put('partners_goldbox',read(official));
}
