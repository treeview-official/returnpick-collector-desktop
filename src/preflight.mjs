import { createHash, randomUUID } from 'node:crypto';
import { issueOnPc, validKeys, workerProof } from './partner-worker.mjs';
import { PRODUCTION_UPLOAD } from './settings.mjs';

const digest = s => createHash('sha256').update(s).digest('hex');
const valid = raw => typeof raw==='string' && raw.length<=8192 && !/[\s\\\x00-\x1f\x7f]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(raw);
const unique = u => ['productId','itemId','vendorItemId','landingType','pageKey','pageType']
  .every(k=>u.searchParams.getAll(k).length<=1 && u.searchParams.get(k)!=='');
function parse(raw) {
  if(!valid(raw)) return null;
  const u=new URL(raw);
  if (u.protocol!=='https:' || u.username || u.password || u.port || u.hash || !unique(u)) return null;
  return u;
}

export function identify(market,row) {
  try {
    const u=parse(row.originalUrl);
    if(!u || !['returns','specials','goldbox','rocketfresh'].includes(market)) return null;
    const ids=[row.productId,row.itemId,row.vendorItemId].map(String);
    if(!ids.every(n=>/^[1-9]\d{0,24}$/.test(n))) return null;
    const trip=u.hostname==='trip.coupang.com';
    if(trip ? market!=='goldbox' : !['www.coupang.com','coupang.com'].includes(u.hostname)) return null;
    if(u.pathname!==(trip?'/tp/products/':'/vp/products/')+ids[0] ||
        (u.searchParams.get('productId')??ids[0])!==ids[0] || u.searchParams.get('itemId')!==ids[1] ||
        u.searchParams.get('vendorItemId')!==ids[2] || (market==='returns' && u.searchParams.get('landingType')!=='USED_DETAIL')) return null;
    const pairs=u.search.slice(1).split('&').filter(p=>!/^lptag(?:\[.*\])?$/i.test(decodeURIComponent(p.split('=')[0])));
    const source=u.origin+u.pathname+'?'+pairs.join('&');
    return {source,id:(market==='returns'?'':market+':')+ids.join(':'),hash:digest(source),row};
  } catch { return null; }
}

export function verifiedResponse(item,result,optionsOnly=false) {
  try {
    if(result.originalUrl!==item.source || result.shortenUrl.length>2048) return false;
    const short=parse(result.shortenUrl), landing=parse(result.landingUrl), original=parse(item.source);
    if(!short || !['link.coupang.com','coupa.ng'].includes(short.hostname) || short.pathname==='/' || !landing) return false;
    const pid=String(item.row.productId), q=landing.searchParams;
    if(landing.hostname==='link.coupang.com') {
      if(original.hostname==='trip.coupang.com' || landing.pathname!=='/re/AFFSDP' || q.get('pageKey')!==pid || (q.get('pageType')??'PRODUCT')!=='PRODUCT') return false;
    } else if(landing.pathname!==original.pathname || landing.hostname!==original.hostname) return false;
    if((q.get('productId')??pid)!==pid || !['itemId','vendorItemId'].every(k=>q.get(k)===original.searchParams.get(k))) return false;
    if(!optionsOnly) return q.get('landingType')===original.searchParams.get('landingType');
    const allowed=new Set(['pageKey','pageType','productId','itemId','vendorItemId','lptag','traceid']);
    return /^\d+:\d+:\d+$/.test(item.id) && original.hostname==='www.coupang.com' &&
      original.searchParams.get('landingType')==='USED_DETAIL' && !q.has('landingType') &&
      landing.hostname==='link.coupang.com' && q.has('lptag') &&
      [...q].every(([k,v])=>allowed.has(k)&&v&&q.getAll(k).length===1) &&
      /^https:\/\/link\.coupang\.com\/a\/[A-Za-z0-9_-]{1,256}$/.test(result.shortenUrl);
  } catch {return false;}
}

// Send only the observed offer fields. The server independently checks the
// catalogue, the official wrapper IDs and the verified account's partner tag.
export function returnOffer(row,now=Date.now()) {
  const {productId,itemId,vendorItemId,conditionLabels,usedLowestPrice,usedOfferSummary,displayedOfferCount,observedAt,soldOut}=row;
  const at=Date.parse(observedAt);
  if(soldOut || !Number.isFinite(at) || at<now-72*3600000 || at>now+300000 ||
     (row.priceCheck&&!row.priceCheck.fields?.includes('usedLowestPrice')) ||
     !Number.isSafeInteger(usedLowestPrice)||usedLowestPrice<=0||!Number.isSafeInteger(displayedOfferCount)||displayedOfferCount<1||
     typeof usedOfferSummary!=='string'||!Array.isArray(conditionLabels)) return null;
  const prices=[...usedOfferSummary.matchAll(/최저\s*([\d,]+)\s*원/g)];
  const grades=[...usedOfferSummary.matchAll(/반품\s*-\s*(최상|상|중|하)(?=\s|,|\(|$)/g)].map(m=>m[1]);
  if(prices.length!==1||prices[0][1].replaceAll(',','')!==String(usedLowestPrice)||
     usedOfferSummary.match(/\(([\d,]+)\)/)?.[1].replaceAll(',','')!==String(displayedOfferCount)||
     !conditionLabels.some(s=>grades.includes(/^반품\s*-\s*(최상|상|중|하)$/.exec(s)?.[1]))) return null;
  return {productId:String(productId),itemId:String(itemId),vendorItemId:String(vendorItemId),
    conditionLabels,usedLowestPrice,usedOfferSummary,displayedOfferCount,observedAt,soldOut};
}

export function preflightClient(server,keys,fetcher=fetch) {
  if(server.serverUrl!==PRODUCTION_UPLOAD || !server.token || !validKeys(keys)) throw Error('운영 업로드 토큰과 PC 딥링크 발급 키를 확인해주세요.');
  const proof=workerProof(keys);
  const request=async(action,data={})=>{
    const res=await fetcher(PRODUCTION_UPLOAD+'rp-preflight.php?action='+action,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),
      headers:{'Content-Type':'application/json','X-RP-Token':server.token,'X-RP-Worker':proof},body:JSON.stringify(data)});
    const reply=await res.json().catch(()=>null);
    if(!res.ok || !reply?.ok) throw Error(res.status===401?'업로드 토큰 인증 실패 (401)':res.status===403?
      '등록한 파트너스 키를 확인해주세요 (403)':'딥링크 서버 확인 실패 ('+res.status+')');
    return reply;
  };
  return {request,proof,issue:urls=>issueOnPc(urls,keys,fetcher)};
}

// Each call takes one shared NAS reservation. Split a rejected group to isolate a bad URL.
// The catalogue, titles and prices stay on the PC until the verified subset is committed.
export async function prepareLinks(batch,client,{notify=()=>{},now=Date.now,stopped=()=>false,maxCalls=6}={}) {
  const {source,data}=batch;
  const index=await client.request('index');
  if(index.version!==1 || !index.ready || !index.review) throw Error('딥링크 서버 버전 확인 필요');
  const ready=new Set(), pending=[], review=[], seen=new Set();
  for(const row of data.products) {
    const item=identify(source,row);
    if(!item || seen.has(item.id)) {review.push(row);continue;}
    seen.add(item.id);
    if(index.ready[item.id]?.includes(item.hash)) ready.add(row);
    else if(source==='returns' && index.options?.[item.id]?.includes(item.hash)) {
      if(returnOffer(row,now())) ready.add(row); else review.push(row);
    }
    else if(index.review[item.id]===item.hash) review.push(row);
    else pending.push(item);
  }
  const reuse=ready.size;
  let calls=0,wait=0,note='';
  const report=()=>notify({source,total:data.products.length,reuse,issued:ready.size-reuse,held:data.products.length-ready.size,calls,note});
  report();
  const groups=[];
  for(let i=0;i<pending.length;i+=10) groups.push(pending.slice(i,i+10));
  while(groups.length && calls<maxCalls && !stopped()) {
    const reservation=await client.request('reserve');
    if(reservation.wait>0) {wait=reservation.wait;note='발급 한도 대기';break;}
    if(reservation.wait!==0) throw Error('발급 예약 확인 실패');
    const group=groups.shift();
    calls++;
    let response;
    try { response=await client.issue(group.map(i=>i.source)); }
    catch { note='쿠팡 응답 지연 · 미발급 상품 재시도';wait=300;break; }
    const {status,body,retryAfter}=response;
    if(status===429 || retryAfter>0) {
      wait=retryAfter||3600;note='쿠팡 요청 제한';
      await client.request('pause',{seconds:wait});break;
    }
    if((body.rCode==='400' && body.rMessage==='url convert failed') || status===400) {
      if(group.length>1) {
        const half=Math.ceil(group.length/2);
        groups.unshift(group.slice(0,half),group.slice(half));
      } else review.push(group[0].row);
      continue;
    }
    if(status!==200 || body.rCode!=='0' || !Array.isArray(body.data)) {
      note='쿠팡 발급 응답 확인 필요 ('+status+' / '+(body.rCode||'-')+')';wait=900;break;
    }
    const rows=[];
    for(const item of group) {
      const matches=body.data.filter(r=>r.originalUrl===item.source);
      if(matches.length!==1) {review.push(item.row);continue;}
      let offer=null;
      if(!verifiedResponse(item,matches[0])) {
        if(!verifiedResponse(item,matches[0],true)||!(offer=returnOffer(item.row,now()))) {review.push(item.row);continue;}
      }
      const {originalUrl,landingUrl,shortenUrl}=matches[0];
      rows.push({id:item.id,originalUrl,landingUrl,shortenUrl,...(offer?{offer}:{})});
    }
    if(rows.length) {
      const {accepted}=await client.request('commit',{rows});
      for(const item of group) if(rows.some(r=>r.id===item.id) && accepted.includes(item.id)) ready.add(item.row);
    }
    report();
  }
  const passed=data.products.filter(p=>ready.has(p));
  // Defer rejected URLs behind untouched work to avoid starving later products.
  const last=new Set(review);
  const held=data.products.filter(p=>!ready.has(p)).sort((a,b)=>Number(last.has(a))-Number(last.has(b)));
  const subset=products=>({...batch,data:{...data,products,productCount:products.length,status:'partial',collectionComplete:false}});
  const wire=passed.length ? (held.length?subset(passed):batch) : null;
  let retry=null;
  if(held.length) {
    retry=subset(held);
    if(passed.length) {
      retry.data.runId='retry-'+randomUUID();
      retry.data.products=held.map(row=>({...row,observedAt:row.observedAt || data.finishedAt}));
    }
    if(!note) note=groups.length?'다음 발급 회차 대기':'옵션·반품 조건 검증 보류';
  }
  report();
  return {wire,retry,wait:Math.max(60,wait || (groups.length?300:21600)),at:now(),note};
}
