import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PRODUCTION_UPLOAD } from './settings.mjs';
import { writeJson } from './storage.mjs';

const apiPath = '/v2/providers/affiliate_open_api/apis/openapi/v1/deeplink';
const mac = (value, secret) => createHmac('sha256', secret).update(value).digest('hex');
export const workerProof = (keys) => mac('returnpick:pc-worker:v1:' + keys.access, keys.secret);
export function validKeys(keys) {
  return [keys?.access,keys?.secret].every(value => typeof value === 'string' && /^[A-Za-z0-9_-]{4,256}$/.test(value));
}

export async function issueOnPc(source, keys, fetcher = fetch, now = new Date()) {
  const sources = Array.isArray(source) ? source : [source];
  if (!sources.length || sources.length>10) throw Error('한 번에 최대 10개를 발급할 수 있습니다.');
  for (const item of sources) {
    const url = new URL(item);
    if (!validKeys(keys) || url.protocol !== 'https:' || url.username || url.password || url.port ||
      !['www.coupang.com','coupang.com','trip.coupang.com'].includes(url.hostname)) throw Error('발급할 쿠팡 주소를 확인해주세요.');
  }
  const date = now.toISOString().slice(2,19).replace(/[-:]/g,'') + 'Z';
  const signature = mac(date+'POST'+apiPath, keys.secret);
  const response = await fetcher('https://api-gateway.coupang.com'+apiPath, {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(20000),
    headers:{'Content-Type':'application/json',Authorization:`CEA algorithm=HmacSHA256, access-key=${keys.access}, signed-date=${date}, signature=${signature}`},
    body:JSON.stringify({coupangUrls:sources})
  });
  const retryAfter = Math.min(86400, Math.max(0, Number(response.headers.get('retry-after')) || 0));
  const data = response.ok ? await response.json().catch(()=>null) : null;
  const body = {};
  if (data && (typeof data.rCode === 'string' || Number.isInteger(data.rCode))) {
    body.rCode = String(data.rCode).slice(0,12);
    if (String(data.rMessage).trim().toLowerCase() === 'url convert failed') body.rMessage = 'url convert failed';
    if (Array.isArray(data.data) && data.data.length === sources.length) {
      body.data = data.data.map(row=>Object.fromEntries(['originalUrl','shortenUrl','landingUrl'].filter(key =>
        typeof row?.[key] === 'string' && row[key].length <= 8192 && ![keys.access,keys.secret].some(k => row[key].includes(k))
      ).map(key => [key,row[key]])));
    }
  }
  return {status:response.status, retryAfter, body};
}

export function partnerRelay(server,keys,fetcher = fetch) {
  if (server.serverUrl !== PRODUCTION_UPLOAD || !server.token) throw Error('운영 서버 연결을 설정해주세요.');
  return async (action, data) => {
    if (action !== 'download' && !validKeys(keys)) throw Error('수집 탭에서 PC 딥링크 발급 키를 먼저 등록해주세요.');
    const res = await fetcher(PRODUCTION_UPLOAD+'rp-partner.php?action='+action, {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(15000),
      headers:{'Content-Type':'application/json','X-RP-Token':server.token,...(action==='download'?{}:{'X-RP-Worker':workerProof(keys)})},body:JSON.stringify(data)
    });
    const reply = await res.json().catch(()=>null);
    if (!res.ok || !reply) {
      const error = Error(res.status===401?'업로드 토큰 인증 실패 (401) · 상품 수집에서 서버 연결 확인':res.status===403?'PC 딥링크 발급 키 확인 필요 (403)':'발급 서버 응답 '+res.status);
      error.code = typeof reply?.error === 'string' ? reply.error : '';
      throw error;
    }
    if (reply.ok !== true) throw Error('발급 서버 응답을 확인해주세요.');
    return reply;
  };
}

export async function runPartnerWork({profile, server, keys, fetcher = fetch}) {
  if (server.serverUrl !== PRODUCTION_UPLOAD || !server.token || !validKeys(keys)) return;
  const relay = partnerRelay(server,keys,fetcher);
  const file = path.join(profile,'partner-receipt.json');
  let receipt;
  if (fs.existsSync(file)) receipt = JSON.parse(fs.readFileSync(file,'utf8'));
  else {
    const {job} = await relay('claim',{});
    if (!job) return;
    if (![job.id,job.nonce].every(x=>typeof x === 'string' && /^[0-9a-f]{48}$/.test(x))) throw Error('발급 작업 형식 오류');
    let response;
    try { response = await issueOnPc(job.source, keys, fetcher); }
    catch { response = {status:0, body:{}}; }
    receipt = {id:job.id,nonce:job.nonce,response};
    writeJson(file,receipt);
  }
  const ack = await relay('finish', receipt);
  fs.unlinkSync(file);
  if (ack.expired) return 'PC 발급 요청이 만료되어 서버가 다시 확인합니다.';
  return receipt.response.status === 200 && receipt.response.body.rCode === '0'
    ? '이 PC에서 딥링크를 발급했습니다. 서버에서 상품과 옵션을 검증합니다.'
    : '이 PC에서 받은 쿠팡 응답을 서버에 전달했습니다. 발급 상태를 확인해주세요.';
}
