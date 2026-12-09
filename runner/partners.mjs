import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJson } from '../src/storage.mjs';
import { accessLimit, eligible } from './policy.mjs';

const endpoint = '/v2/providers/affiliate_open_api/apis/openapi/v1/products/goldbox';
export async function pollGoldbox(root, { accessKey, secretKey, persist, request = fetch, now = Date.now() }) {
  if (!accessKey || !secretKey) return 'credentials_missing';
  const dir = path.join(root, 'partners', 'goldbox');
  const stateFile = path.join(dir, 'state.json');
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
  if (!eligible(state, now)) return state.status;
  const checkedAt = new Date(now).toISOString();
  // Reserve the time slot before I/O so a process restart cannot replay the same poll.
  const save = update => writeJson(stateFile, { checkedAt, nextAttempt: now + 3600000, ...update });
  save({status:'checking'});
  const date = checkedAt.slice(2,19).replace(/[-:]/g, '') + 'Z';
  const signature = createHmac('sha256',secretKey).update(date + 'GET' + endpoint).digest('hex');
  try {
    const response = await request('https://api-gateway.coupang.com' + endpoint, {
      headers: {Authorization: `CEA algorithm=HmacSHA256, access-key=${accessKey}, signed-date=${date}, signature=${signature}`},
      redirect:'error', signal:AbortSignal.timeout(20000)
    });
    const limit = accessLimit({status:()=>response.status,headers:()=>({'retry-after':response.headers.get('retry-after')})},now);
    if (limit) { save(limit); return limit.status; }
    if (!response.ok) throw Error('HTTP ' + response.status);
    const body = await response.json();
    if (String(body.rCode) !== '0' || !Array.isArray(body.data) || !body.data.length ||
      !body.data.every(r => r && (typeof r.productId === 'string' ? /^\d+$/.test(r.productId) : Number.isSafeInteger(r.productId) && r.productId > 0) &&
        typeof r.productName === 'string' && r.productName.trim() && Number.isFinite(r.productPrice) && r.productPrice >= 0))
      throw Error('unexpected_product_list');
    // API product IDs may not identify individual options. Keep these observations separate.
    const batch = {source:'coupang-partners-goldbox', observedAt:checkedAt, count:body.data.length, products:body.data};
    await persist('partners_goldbox',batch);
    writeJson(path.join(dir,'latest.json'), batch);
    save({status:'collected', count:body.data.length});
    return 'collected';
  } catch {
    save({status:'failed'});
    return 'failed';
  }
}
