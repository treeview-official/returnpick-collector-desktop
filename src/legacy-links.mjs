import { DatabaseSync } from 'node:sqlite';

export function readLegacyLinks(file) {
  const db = new DatabaseSync(file, { readOnly:true, allowExtension:false });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    const rows = db.prepare(`SELECT source_url,shorten_url,landing_url
      FROM return_affiliate_links ORDER BY generated_at DESC LIMIT 20001`).all();
    if (rows.length > 20000) throw Error('가져올 링크가 2만 건을 넘습니다.');
    const result = new Map();
    for (const row of rows) {
      if (typeof row.source_url !== 'string' || result.has(row.source_url)) continue;
      const source = new URL(row.source_url);
      const product = source.pathname.match(/^\/vp\/products\/(\d+)$/)?.[1];
      const ids = [product,source.searchParams.get('itemId'),source.searchParams.get('vendorItemId')];
      if (source.origin !== 'https://www.coupang.com' || source.username || source.password ||
          !ids.every(id=>/^\d+$/.test(id)) || ['itemId','vendorItemId','landingType'].some(k=>source.searchParams.getAll(k).length>1)) continue;
      const short = typeof row.shorten_url === 'string' && /^https:\/\/(link\.coupang\.com|coupa\.ng)\//.test(row.shorten_url)
        ? row.shorten_url.slice(0,2048) : '';
      result.set(row.source_url,{source:row.source_url,option:ids.join(':'),short,
        usedMissing:!hasUsedContext(row.source_url,row.landing_url)});
    }
    if (!result.size) throw Error('불러올 원본 상품이 없습니다.');
    return [...result.values()];
  } finally { db.close(); }
}

export function hasUsedContext(source,landing) {
  if (new URL(source).searchParams.get('landingType') !== 'USED_DETAIL') return true;
  try {
    const markers = new URL(landing).searchParams.getAll('landingType');
    return markers.length === 1 && markers[0] === 'USED_DETAIL';
  } catch { return false; }
}

export function matchLegacy(rows,legacy) {
  const active = new Map(rows.filter(row=>row.market==='returns' && row.status!=='removed').map(row=>[row.id,row]));
  return legacy.map((local,index)=>{
    const current = active.get(local.option);
    if (!current || current.source !== local.source) {
      return {id:'local-'+index,title:local.option,status:'removed',source:local.source,
        protected:true,eligible:false,legacy:local.short,note:current?'운영 원본 주소 변경':'운영 목록에 없는 옵션'};
    }
    return {...current,legacy:local.short,note:current.note || (local.usedMissing?'반품 상세 조건 재확인 필요':'원본 일치')};
  });
}
