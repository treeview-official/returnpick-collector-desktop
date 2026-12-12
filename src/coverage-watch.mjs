import path from 'node:path';
import { readJson, writeJson } from './storage.mjs';

// Keep only option identities and known end times; never replay a price as a new observation.
export function recordCoverage(profile, source, data, now=Date.now()) {
  if (!['specials','goldbox'].includes(source) || !data?.collectionComplete || !Array.isArray(data.products) || !data.runId) return null;
  const file=path.join(profile,'checkpoints','coverage-'+source+'.json');
  const previous=readJson(file,null);
  if(previous?.runId===data.runId)return null;
  const seen={};
  for(const p of data.products){
    const ids=[p.productId,p.itemId,p.vendorItemId];
    if(!ids.every(x=>/^\d+$/.test(String(x)))) continue;
    const end=Date.parse(p.promotionEndAtEstimated);
    if(p.soldOut===true || end<=now)continue;
    seen[ids.join(':')]=Number.isFinite(end)?end:null;
  }
  const count=Object.keys(seen).length, prior=previous?.seen||{}, waiting=previous?.waiting||{};
  const fresh=Object.keys(seen).filter(id=>!(id in prior)&&!(id in waiting)).length;
  const back=Object.keys(seen).filter(id=>id in waiting).length;
  const missed=Object.entries(prior).filter(([id,end])=>!(id in seen)&&end>now);
  const cleared=Object.keys(waiting).filter(id=>!(id in seen)).length;
  const before=Object.keys(prior).length;
  const alert=before>=20 && (count<before*.7 || missed.length>=before*.4);
  const report={runId:data.runId,at:new Date(now).toISOString(),before,count,fresh,back,cleared,missing:missed.length,alert};
  writeJson(file,{...report,seen,waiting:Object.fromEntries(missed)});
  const title=source==='specials'?'판매자특가':'골드박스';
  return {...report,message:previous?title+(alert?' 변동 주의':' 옵션 비교')+' · 이전 '+before+' → 현재 '+count+' · 신규 '+fresh+' · 마감 전 누락 '+missed.length+' · 재등장 '+back+' · 대기 종료 '+cleared:title+' · 옵션 비교 시작 '+count+'개'};
}
