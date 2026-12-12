// Stage 4: re-check prices of options that are already registered (published) on the site.
// No Electron imports here (unit-testable). The browser part lives in registered-browser.mjs and the
// page reading / price decision in registered-price.mjs (injected as `price`).
//
// Safety rules implemented here:
// - The registered list is read from the public catalogue (fixed URL, GET, no credentials, timeout, size cap).
// - Only the public original product URL is opened (never affiliate/partner links), at most 8 per round,
//   at least 3 seconds apart, oldest-attempted first with a persisted ledger and per-market rotation.
// - 401/403/429/challenge stops the round and records a cooldown shared by every later round (manual or automatic).
// - Accepted observations are written as separate partial batches; normal market exports are never touched.
// - A failed check never produces a row, so stored prices and observedAt stay as they were.
import fs from 'node:fs';
import { missingReturnSource } from './registered-price.mjs';
import path from 'node:path';
import { readJson, writeJson } from './storage.mjs';
import { SOURCE_URL as RETURNS_URL } from './engine/browser.mjs';
import { SOURCE_URL as GOLDBOX_URL } from './engine/goldbox.mjs';
import { SOURCE_URL as SPECIALS_URL } from './engine/specials.mjs';

export const CATALOGUE_URL = 'https://todaykeywords.kr/project/returnpick/catalogue.php';
export const CHECK_KIND = 'registered_price_check_v1';
export const MARKETS = ['returns', 'goldbox', 'specials'];
export const MARKET_URLS = Object.freeze({ returns: RETURNS_URL, goldbox: GOLDBOX_URL, specials: SPECIALS_URL });
export const MAX_OPTIONS_PER_ROUND = 8;
export const MIN_GAP_MS = 3000;
export const CATALOGUE_TIMEOUT_MS = 30000;
export const CATALOGUE_MAX_BYTES = 48 * 1024 * 1024;
export const BLOCKED_COOLDOWN_MS = 24 * 3600000;
export const RATE_COOLDOWN_MS = 3600000;
export const LEDGER_MAX_ENTRIES = 100000;
export const EXPORT_FOLDER = 'registered-price-checks';
// Price fields: an existing positive value must be re-verified, otherwise the option is left out of the batch.
export const PRICE_FIELDS = ['listedPrice', 'listedOriginalPrice', 'usedLowestPrice'];
// Derived from listed/original price; taken only with both of those verified, otherwise kept (prices unchanged) or cleared.
export const DERIVED_FIELD = 'listedDiscountPercent';
const PRODUCT_HOSTS = new Set(['www.coupang.com', 'm.coupang.com']);
const PARTNER_PARAMS = /^(lptag|subid|traceid|ptag|affiliate|affiliateid|partnerid)$/i;
const RESULT_STATUSES = ['confirmed', 'changed', 'offer_verified', 'unknown', 'mismatch', 'unavailable', 'blocked'];
const MAX_OFFERS_IN_SUMMARY = MAX_OPTIONS_PER_ROUND;
const ID = /^\d{1,20}$/;

export class AccessError extends Error {
  constructor(message, status, retryAfter = null) { super(message); this.status = status; this.retryAfter = retryAfter; }
}

// ---------- catalogue ----------
export async function fetchCatalogue({ fetchImpl = globalThis.fetch, url = CATALOGUE_URL, timeoutMs = CATALOGUE_TIMEOUT_MS, maxBytes = CATALOGUE_MAX_BYTES } = {}) {
  if (url !== CATALOGUE_URL) throw new Error('허용되지 않은 카탈로그 주소입니다.');
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]);
  // Public GET: no Authorization/X-RP-Token, no cookies, no redirects.
  const response = await fetchImpl(url, { method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
    headers: { Accept: 'application/json', 'User-Agent': 'ReturnPick-Collector' } });
  try {
    if ([401, 403, 429].includes(response.status))
      throw new AccessError(`카탈로그 응답 ${response.status}`, response.status, response.headers?.get?.('retry-after') ?? null);
    if (!response.ok) throw new Error(`카탈로그 응답 ${response.status}`);
    if (response.url && response.url !== url) throw new Error('카탈로그 주소가 바뀌었습니다.');
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) throw new Error('카탈로그 크기가 제한을 넘었습니다.');
    const chunks = [];
    let size = 0;
    if (response.body?.getReader) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) { abort.abort(); throw new Error('카탈로그 크기가 제한을 넘었습니다.'); }
        chunks.push(Buffer.from(value));
      }
    } else {
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > maxBytes) throw new Error('카탈로그 크기가 제한을 넘었습니다.');
      chunks.push(buffer);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('카탈로그 형식이 올바르지 않습니다.');
    return data;
  } catch (error) {
    if (!signal.aborted) abort.abort();
    throw error;
  }
}

function marketBlock(catalogue, market) {
  const block = market === 'returns' ? catalogue : catalogue?.[market];
  return block && typeof block === 'object' && Array.isArray(block.products) ? block : null;
}

// Strict option identity: three numeric IDs and the exact published id format for that market.
export function optionKey(product, market) {
  if (!product || typeof product !== 'object' || !MARKETS.includes(market)) return null;
  if (product.sourceKey !== undefined && product.sourceKey !== market) return null;
  const ids = [product.productId, product.itemId, product.vendorItemId].map(value => typeof value === 'number' ? String(value) : value);
  if (!ids.every(value => typeof value === 'string' && ID.test(value))) return null;
  const expected = market === 'returns' ? ids.join(':') : [market, ...ids].join(':');
  if (product.id !== undefined && product.id !== expected && product.id !== ids.join(':')) return null;
  return [market, ...ids].join(':');
}

export function catalogueOptions(catalogue) {
  const options = [], blocks = {}, seen = new Set();
  let rejected = 0;
  for (const market of MARKETS) {
    const block = marketBlock(catalogue, market);
    if (!block) continue;
    blocks[market] = { collectedAt: typeof block.collectedAt === 'string' ? block.collectedAt : null, count: block.products.length };
    block.products.forEach((product, index) => {
      const key = optionKey(product, market);
      if (!key || seen.has(key)) { rejected++; return; }
      seen.add(key);
      options.push({ key, market, index, product: market === 'returns' ? product : { ...product, sourceKey: market, id: key } });
    });
  }
  return { options, blocks, rejected, revision: typeof catalogue?.catalogueRevision === 'string' ? catalogue.catalogueRevision.slice(0, 200) : null };
}

// ---------- URL rules ----------
function productPath(url) { return url.pathname.match(/^\/vp\/products\/(\d{1,20})$/)?.[1] || null; }

// The URL we may open for an option: https Coupang product page of the same product, never a partner/affiliate link.
export function safeSourceUrl(value, product) {
  if (typeof value !== 'string' || value.length > 2000) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !PRODUCT_HOSTS.has(url.hostname)) return null;
  if (productPath(url) !== String(product.productId)) return null;
  for (const name of url.searchParams.keys()) if (PARTNER_PARAMS.test(name)) return null;
  for (const key of ['itemId', 'vendorItemId']) {
    const given = url.searchParams.get(key);
    if (given !== null && given !== String(product[key])) return null;
  }
  url.hash = '';
  // A distinct affiliate URL is never opened, even if it happens to look like a product page.
  if (typeof product.affiliateUrl === 'string' && product.affiliateUrl && product.affiliateUrl !== product.originalUrl) {
    try { const partner = new URL(product.affiliateUrl); partner.hash = ''; if (partner.href === url.href) return null; } catch {}
    if (product.affiliateUrl === value) return null;
  }
  return url.href;
}

// Main-frame navigation rule for the check window: only the same product page on the same allowlisted hosts.
export function navigationVerdict(target, productId) {
  let url;
  try { url = new URL(target); } catch { return 'blocked'; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !PRODUCT_HOSTS.has(url.hostname)) return 'blocked';
  const id = productPath(url);
  if (!id) return 'blocked';
  return id === String(productId) ? 'allow' : 'other_product';
}

// ---------- page reading (used by registered-browser.mjs; testable without Electron) ----------
// inspectDocument is self-contained and must run inside the sandboxed page, never in Node: it is serialized
// and executed with webContents.executeJavaScript, with no argument (so it reads the page's own document).
export function inspectScript(inspectDocument) {
  if (typeof inspectDocument !== 'function') throw new Error('가격 확인 모듈이 없습니다.');
  return `(${inspectDocument.toString()})()`;
}
export async function runInPage(webContents, inspectDocument, { timeoutMs = 15000, maxBytes = 256 * 1024 } = {}) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('inspect timeout')), timeoutMs); });
  try {
    const observation = await Promise.race([webContents.executeJavaScript(inspectScript(inspectDocument), false), timeout]);
    if (Buffer.byteLength(JSON.stringify(observation ?? null) || '') > maxBytes) throw new Error('result_too_large');
    return observation ?? null;
  } finally { clearTimeout(timer); }
}

// ---------- ledger (persisted fairness state) ----------
function stateDir(profile) { return path.join(profile, EXPORT_FOLDER); }
export function loadLedger(profile) {
  const dir = stateDir(profile);
  const entries = readJson(path.join(dir, 'ledger.json'), {})?.entries;
  const state = readJson(path.join(dir, 'state.json'), {}) || {};
  return { entries: entries && typeof entries === 'object' && !Array.isArray(entries) ? entries : {},
    marketCursor: Number.isInteger(state.marketCursor) ? state.marketCursor % MARKETS.length : 0,
    cooldown: state.cooldown && Number.isFinite(state.cooldown.until) ? state.cooldown : null,
    lastRun: state.lastRun && typeof state.lastRun === 'object' ? state.lastRun : null };
}
function saveEntries(profile, ledger) { writeJson(path.join(stateDir(profile), 'ledger.json'), { version: 1, entries: ledger.entries }); }
function saveState(profile, ledger) {
  writeJson(path.join(stateDir(profile), 'state.json'), { version: 1, marketCursor: ledger.marketCursor, cooldown: ledger.cooldown, lastRun: ledger.lastRun });
}

// Keep machine dates unchanged. All operator-facing access holds use the same explicit zone,
// including the persisted stage-4 report and holds originating from Fresh.
const kst = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' });
export function accessNotice(block, scope = null) {
  const reason = String(block.reason || '');
  const origin = scope || (reason.startsWith('catalogue_') ? '등록 목록' : /^(rocketfresh_|fresh_|blocked_|gate_)/.test(reason) ? '로켓프레시' : '상품 상세');
  const status = Number(reason.match(/_(401|403|429)$/)?.[1] || block.status);
  const cause = ({ 401: 'HTTP 401 인증 필요', 403: 'HTTP 403 접근 거부', 429: 'HTTP 429 요청 한도' })[status]
    || (/captcha|challenge/.test(reason) ? '보안 확인 요청' : reason === 'navigation_blocked' ? '허용되지 않은 이동'
      : reason === 'gate_unreadable' ? '제한 기록 읽기 실패' : reason === 'login_required' ? '로그인 필요'
      : reason === 'no_document' ? '문서 확인 실패' : '접근 제한 기록');
  const until = typeof block.until === 'number' ? block.until : Date.parse(block.until);
  const when = block.manual || until >= Date.UTC(9999, 11, 31) ? '수동 해제 전까지'
    : Number.isFinite(until) ? `${kst.format(until)}(한국시간)까지` : '종료 시각 미확인';
  return `접근 제한 대기 · ${origin} ${cause} · ${when}`;
}

// Small status object for the UI / snapshot (bounded size).
export function registeredStatus(profile, now = Date.now()) {
  const ledger = loadLedger(profile);
  const cooldown = ledger.cooldown && ledger.cooldown.until > now ? { until: new Date(ledger.cooldown.until).toISOString(), reason: ledger.cooldown.reason, notice: accessNotice(ledger.cooldown) } : null;
  return { cooldown, lastRun: ledger.lastRun };
}

export function pruneLedger(ledger, options, maxEntries = LEDGER_MAX_ENTRIES) {
  const present = new Set(options.map(option => option.key));
  const markets = new Set(options.map(option => option.market));
  for (const key of Object.keys(ledger.entries)) {
    if (markets.has(key.split(':')[0]) && !present.has(key)) delete ledger.entries[key];
  }
  const keys = Object.keys(ledger.entries);
  if (keys.length > maxEntries) {
    keys.sort((a, b) => (ledger.entries[a].a || 0) - (ledger.entries[b].a || 0));
    for (const key of keys.slice(0, keys.length - maxEntries)) delete ledger.entries[key];
  }
}

// Globally oldest attempt first (never-attempted first), so every registered option gets the same revisit rate
// whatever the size of its market. Ties (e.g. never attempted) are interleaved across markets, starting from the
// persisted market cursor that moves every round. Failures count as attempts, so a failing option waits its turn.
export function selectOptions(options, ledger, limit = MAX_OPTIONS_PER_ROUND) {
  const attempt = option => ledger.entries[option.key]?.a ?? -1;
  const rank = new Map();
  for (const market of MARKETS) {
    const groups = new Map();
    for (const option of options.filter(item => item.market === market).sort((a, b) => a.index - b.index)) {
      const time = attempt(option);
      if (!groups.has(time)) groups.set(time, []);
      groups.get(time).push(option);
    }
    for (const group of groups.values()) {
      // Break equal-age ties only inside the returns market. Alternate missing and regular
      // prices so other options keep slots even in a large backlog of new arrivals.
      if (market === 'returns' && group.length > 1) {
        const missing = [], regular = [];
        for (const option of group) {
          const url = missingReturnSource(option.product);
          (url && safeSourceUrl(url, option.product) ? missing : regular).push(option);
        }
        let position = 0;
        for (let i = 0; i < Math.max(missing.length, regular.length); i++) {
          if (missing[i]) rank.set(missing[i].key, position++);
          if (regular[i]) rank.set(regular[i].key, position++);
        }
      } else group.forEach((option, index) => rank.set(option.key, index));
    }
  }
  const turn = option => (MARKETS.indexOf(option.market) - ledger.marketCursor + MARKETS.length) % MARKETS.length;
  const selected = [...options].sort((a, b) => attempt(a) - attempt(b) || rank.get(a.key) - rank.get(b.key) || turn(a) - turn(b))
    .slice(0, limit);
  return { selected, nextCursor: (ledger.marketCursor + 1) % MARKETS.length };
}

export function cooldownFor(status, retryAfter, now) {
  if (status === 429) {
    const value = typeof retryAfter === 'string' ? retryAfter.trim() : '';
    const until = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
    return Math.max(now + RATE_COOLDOWN_MS, Number.isFinite(until) ? Math.min(until, now + 7 * 86400000) : 0);
  }
  return now + BLOCKED_COOLDOWN_MS;
}

// ---------- rows and batches ----------
const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const validPrice = value => Number.isSafeInteger(value) && value > 0;

// Never substitute processing time for an absent, stale or future price observation.
export function checkTime(row, from, to) {
  const at = typeof row?.observedAt === 'string' ? Date.parse(row.observedAt) : NaN;
  return Number.isFinite(at) && at >= from - 1000 && at <= to ? new Date(at).toISOString() : null;
}

// Keeps every non-price field of the public row; only the verified price fields and observedAt change.
// `when` is either an ISO string or { from, to } (ms) bounding the page check.
export function buildRow(product, evaluation, market, when) {
  const row = evaluation?.row;
  if (!row || typeof row !== 'object') return { reason: 'no_row' };
  const observedAt = typeof when === 'string' ? when : checkTime(row, when.from, when.to);
  const evidence = row.verification?.fields && typeof row.verification.fields === 'object' ? row.verification.fields : null;
  for (const key of ['productId', 'itemId', 'vendorItemId'])
    if (row[key] !== undefined && row[key] !== null && String(row[key]) !== String(product[key])) return { reason: 'id_mismatch' };
  if (!evidence || (!Object.hasOwn(evidence, 'listedPrice') && !(market === 'returns' && Object.hasOwn(evidence, 'usedLowestPrice')))) return { reason: 'unverified_price' };
  const { id, affiliateUrl, categories, ...prior } = product;
  const result = { ...prior };
  let changed = false;
  for (const field of PRICE_FIELDS) {
    const next = row[field];
    if (positive(prior[field])) {
      if (!Number.isSafeInteger(next) || next <= 0) return { reason: 'unverified_price' };
    } else if (next === undefined || next === null) continue;
    else if (!validPrice(next)) return { reason: 'invalid_price' };
    // When the evaluator reports per-field evidence, every price we take must be in it.
    if (evidence && !Object.hasOwn(evidence, field)) return { reason: 'unverified_price' };
    if (next !== prior[field]) changed = true;
    result[field] = next;
  }
  if (!positive(result.listedPrice) && !(market === 'returns' && positive(result.usedLowestPrice))) return { reason: 'unverified_price' };
  if (!Number.isFinite(Date.parse(observedAt)) || (product.observedAt && !(Date.parse(observedAt) > Date.parse(product.observedAt)))) return { reason: 'unverified_time' };
  const pricesSame = result.listedPrice === prior.listedPrice && result.listedOriginalPrice === prior.listedOriginalPrice;
  const bothProven = !evidence || (Object.hasOwn(evidence, 'listedPrice') && Object.hasOwn(evidence, 'listedOriginalPrice'));
  const discount = row[DERIVED_FIELD];
  if (Number.isSafeInteger(discount) && discount >= 0 && discount <= 100 && (bothProven || (pricesSame && discount === prior[DERIVED_FIELD])))
    result[DERIVED_FIELD] = discount;
  else if (!(pricesSame && (discount === undefined || discount === prior[DERIVED_FIELD]))) result[DERIVED_FIELD] = null; // provably stale
  if ((result[DERIVED_FIELD] ?? null) !== (prior[DERIVED_FIELD] ?? null)) changed = true;
  const names = Array.isArray(categories) ? [...new Set(categories.filter(name => typeof name === 'string' && name))] : [];
  if (names.length) { result.categories = names; result.sections = names; }
  if (market !== 'returns') result.sourceKey = market;
  result.observedAt = observedAt;
  if (!result.firstObservedAt && typeof product.observedAt === 'string') result.firstObservedAt = product.observedAt;
  result.priceCheck = { kind: CHECK_KIND, status: changed ? 'changed' : 'confirmed', checkedAt: observedAt,
    previousListedPrice: positive(prior.listedPrice) ? prior.listedPrice : null,
    previousObservedAt: typeof product.observedAt === 'string' ? product.observedAt : null,
    fields: Object.keys(evidence || {}).filter(field => PRICE_FIELDS.includes(field) || field === DERIVED_FIELD) };
  delete result.verification;
  return { row: result, changed };
}

export function buildBatch(market, rows, { startedAt, catalogueRevision = null, collectedAt = null, checks = {} }) {
  const products = rows.map(entry => entry.row);
  const finishedAt = products.map(row => row.observedAt).sort().at(-1);
  const names = [...new Set(products.flatMap(row => row.sections || []))];
  const runId = `${finishedAt.replace(/[:.]/g, '-').replace('T', '_')}-registered-${market}`;
  return {
    // origin makes the general list receivers (runner/desktop-uploads.mjs) refuse this batch if it is ever misrouted;
    // compatible receivers recognise it by checkKind on their dedicated endpoint.
    runId, sourceKey: market, sourceUrl: MARKET_URLS[market], checkKind: CHECK_KIND, origin: CHECK_KIND,
    status: 'partial', collectionComplete: false, startedAt, finishedAt, updatedAt: finishedAt,
    productCount: products.length, partnersApiCalled: false, affiliateLinksOpened: false,
    scope: '이미 등록된 옵션의 공개 원본 상품 페이지에서 가격만 다시 확인한 부분 결과입니다. 목록 전체 수집이 아닙니다.',
    catalogue: { url: CATALOGUE_URL, revision: catalogueRevision, collectedAt },
    checks: { ...checks },
    coverage: { categories: names.map(name => ({ id: name, name })), carousels: [] },
    errors: [],
    notes: ['가격 필드와 관측 시각만 새로 확인했습니다. 나머지 정보는 공개 목록의 기존 값을 그대로 보존했습니다.',
      '확인하지 못한 옵션과 기존 가격을 다시 확인하지 못한 옵션은 이 배치에 넣지 않았습니다.'],
    products,
  };
}

// ---------- one round ----------
const realSleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function emptyCounts() { return { checked: 0, changed: 0, confirmed: 0, offerVerified: 0, skipped: 0, errors: 0, queued: 0 }; }

// Local-only display offer (coupon display price of the exact same option). Never a price field, never uploaded.
export function displayOffer(value) {
  if (!value || typeof value !== 'object' || value.kind !== 'coupon_display' || !Number.isSafeInteger(value.amount) || value.amount <= 0) return null;
  const checkedAt = typeof value.checkedAt === 'string' && Number.isFinite(Date.parse(value.checkedAt)) ? new Date(Date.parse(value.checkedAt)).toISOString() : null;
  if (!checkedAt) return null;
  return { amount: value.amount, kind: 'coupon_display', grade: typeof value.grade === 'string' ? value.grade.slice(0, 40) : null, checkedAt };
}

// Upload of this batch type only when the user enabled uploads, a token is stored, the server is configured and
// the server advertised that it accepts this kind (sync.capabilities). Otherwise results stay local.
export function uploadGate({ uploadEnabled, token, configured, capabilities }) {
  return uploadEnabled === true && typeof token === 'string' && /^[\x21-\x7e]{24,300}$/.test(token) && configured === true &&
    Array.isArray(capabilities) && capabilities.includes(CHECK_KIND);
}

export async function runRegisteredCheck({ profile, outputDir, price, openInspector, fetchImpl = globalThis.fetch, now = Date.now,
  sleep = realSleep, shouldStop = () => false, log = () => {}, onProgress = () => {}, upload = null, trigger = 'manual',
  limit = MAX_OPTIONS_PER_ROUND, gapMs = MIN_GAP_MS, catalogueOverride = null }) {
  if (!price || typeof price.sourceOption !== 'function' || typeof price.evaluateObservation !== 'function')
    throw new Error('가격 확인 모듈이 없습니다.');
  const ledger = loadLedger(profile);
  const started = now();
  const summary = { trigger, startedAt: new Date(started).toISOString(), finishedAt: null, ...emptyCounts(),
    selected: 0, catalogueOptions: 0, cancelled: false, blocked: false, cooldownUntil: null, reasons: {},
    markets: Object.fromEntries(MARKETS.map(market => [market, emptyCounts()])), offers: [], files: [], message: '' };
  const reason = key => { summary.reasons[key] = (summary.reasons[key] || 0) + 1; };
  const progress = text => { summary.message = text; try { onProgress({ ...summary }); } catch {} };
  const finish = text => {
    summary.finishedAt = new Date(now()).toISOString();
    summary.message = text;
    ledger.lastRun = summary;
    saveState(profile, ledger);
    // Local report of the last round (overwritten each round, bounded).
    try { writeJson(path.join(outputDir, EXPORT_FOLDER, 'last-run.json'), summary); } catch {}
    log(`등록 링크 가격 점검: ${text}`);
    return summary;
  };
  const startCooldown = (status, retryAfter, why) => {
    const at = now();
    ledger.cooldown = { until: cooldownFor(status, retryAfter, at), reason: why, status: status ?? null, at };
    summary.blocked = true;
    summary.access = accessNotice(ledger.cooldown);
    summary.cooldownUntil = new Date(ledger.cooldown.until).toISOString();
  };

  if (ledger.cooldown?.until > started) {
    summary.cooldownUntil = new Date(ledger.cooldown.until).toISOString();
    summary.blocked = true;
    summary.access = accessNotice(ledger.cooldown);
    reason('cooldown');
    return finish(summary.access);
  }
  if (ledger.cooldown) ledger.cooldown = null;

  progress('등록 목록 확인 중');
  let parsed;
  try {
    parsed = catalogueOptions(catalogueOverride ?? await fetchCatalogue({ fetchImpl }));
  } catch (error) {
    summary.errors++;
    if (error instanceof AccessError) { startCooldown(error.status, error.retryAfter, `catalogue_${error.status}`); reason('catalogue_blocked'); }
    else reason('catalogue_error');
    return finish(summary.access || `등록 목록을 읽지 못했습니다: ${error.message}`);
  }
  summary.catalogueOptions = parsed.options.length;
  if (!parsed.options.length) return finish('확인할 등록 옵션이 없습니다.');
  pruneLedger(ledger, parsed.options);
  const { selected, nextCursor } = selectOptions(parsed.options, ledger, Math.min(limit, MAX_OPTIONS_PER_ROUND));
  ledger.marketCursor = nextCursor;
  summary.selected = selected.length;

  const accepted = Object.fromEntries(MARKETS.map(market => [market, []]));
  let inspector = null, lastDone = -Infinity, stopped = false;
  const waitUntil = async target => {
    while (now() < target) {
      if (shouldStop()) return false;
      await sleep(Math.min(250, target - now()));
    }
    return !shouldStop();
  };
  // Resolves the inspection, or rejects soon after a stop request (the window is then closed).
  const raceStop = promise => new Promise((resolve, reject) => {
    let done = false;
    const timer = setInterval(() => {
      if (!done && shouldStop()) { done = true; clearInterval(timer); stopped = true; try { inspector?.close(); } catch {} reject(new Error('stopped')); }
    }, 250);
    promise.then(value => { if (!done) { done = true; clearInterval(timer); resolve(value); } },
      error => { if (!done) { done = true; clearInterval(timer); reject(error); } });
  });

  try {
    for (const option of selected) {
      const counts = summary.markets[option.market];
      // The gap is measured from the end of the previous page check, so two page opens are always >= gap apart.
      if (shouldStop() || !await waitUntil(lastDone + Math.max(MIN_GAP_MS, gapMs))) { summary.cancelled = true; break; }
      let sourceUrl = null;
      try { sourceUrl = safeSourceUrl(price.sourceOption(option.product), option.product); } catch {}
      const entry = ledger.entries[option.key] = { ...(ledger.entries[option.key] || {}), a: now() };
      if (!sourceUrl) {
        entry.s = 'no_source'; summary.skipped++; counts.skipped++; reason('no_source');
        saveEntries(profile, ledger);
        continue;
      }
      saveEntries(profile, ledger);
      summary.checked++; counts.checked++;
      progress(`${option.market} 옵션 확인 중 (${summary.checked}/${selected.length})`);
      let result;
      const checkFrom = now();
      try {
        inspector ||= await openInspector();
        result = await raceStop(Promise.resolve(inspector.inspect(sourceUrl, { productId: String(option.product.productId) })));
        lastDone = now();
      } catch (error) {
        lastDone = now();
        if (stopped || shouldStop()) { summary.cancelled = true; entry.s = 'cancelled'; break; }
        entry.s = 'error'; summary.errors++; counts.errors++; reason('load_error');
        continue;
      }
      const blockedNavigation = result?.blockedNavigation;
      const httpStatus = result?.httpStatus;
      if ([401, 403, 429].includes(httpStatus) || result?.challenge || (blockedNavigation && blockedNavigation.verdict !== 'other_product')) {
        entry.s = 'blocked'; summary.errors++; counts.errors++; reason('blocked');
        startCooldown(httpStatus ?? null, result?.retryAfter ?? null, [401, 403, 429].includes(httpStatus) ? `http_${httpStatus}` : result?.challenge ? 'challenge' : 'navigation_blocked');
        break;
      }
      if (blockedNavigation) { entry.s = 'unavailable'; summary.skipped++; counts.skipped++; reason('redirected'); continue; }
      // Only a successful (2xx) product document may confirm or change a price.
      if (!Number.isInteger(httpStatus) || httpStatus < 200 || httpStatus > 299) { entry.s = 'http_error'; summary.errors++; counts.errors++; reason('http_error'); continue; }
      if (result?.error || result?.observation === undefined) { entry.s = 'error'; summary.errors++; counts.errors++; reason('inspect_error'); continue; }
      const inspectedAt = new Date(now());
      let evaluation;
      try { evaluation = price.evaluateObservation(option.product, result.observation, inspectedAt); }
      catch { entry.s = 'error'; summary.errors++; counts.errors++; reason('evaluate_error'); continue; }
      const status = RESULT_STATUSES.includes(evaluation?.status) ? evaluation.status : 'unknown';
      if (status === 'blocked') {
        entry.s = 'blocked'; summary.errors++; counts.errors++; reason('blocked');
        const why = ['login_required', 'no_document', 'off_product_page'].includes(evaluation.reason) ? evaluation.reason : 'challenge';
        startCooldown(httpStatus ?? null, result?.retryAfter ?? null, why === 'off_product_page' ? 'navigation_blocked' : why);
        break;
      }
      if (status === 'offer_verified') {
        // Local-only: ledger + round report. No price field, no observedAt, no batch, no upload.
        const offer = displayOffer(evaluation.displayOffer);
        if (!offer) { entry.s = 'invalid_offer'; summary.skipped++; counts.skipped++; reason('invalid_offer'); continue; }
        entry.s = 'offer_verified'; entry.o = offer;
        summary.offerVerified++; counts.offerVerified++;
        if (summary.offers.length < MAX_OFFERS_IN_SUMMARY) summary.offers.push({ key: option.key, market: option.market, ...offer });
        continue;
      }
      if (status !== 'confirmed' && status !== 'changed') { entry.s = status; summary.skipped++; counts.skipped++; reason(status); continue; }
      // A sibling displayOffer next to a confirmed/changed row is kept locally only (never inside the row).
      const sideOffer = displayOffer(evaluation.displayOffer);
      if (sideOffer) { entry.o = sideOffer; if (summary.offers.length < MAX_OFFERS_IN_SUMMARY) summary.offers.push({ key: option.key, market: option.market, ...sideOffer }); }
      const built = buildRow(option.product, evaluation, option.market, { from: checkFrom, to: inspectedAt.getTime() });
      if (!built.row) { entry.s = built.reason; summary.skipped++; counts.skipped++; reason(built.reason); continue; }
      entry.s = built.changed ? 'changed' : 'confirmed';
      entry.c = Date.parse(built.row.observedAt);
      if (built.changed) { summary.changed++; counts.changed++; } else { summary.confirmed++; counts.confirmed++; }
      accepted[option.market].push(built);
    }
  } finally {
    try { await inspector?.close(); } catch {}
    saveEntries(profile, ledger);
  }

  for (const market of MARKETS) {
    if (!accepted[market].length) continue;
    try {
      const batch = buildBatch(market, accepted[market], { startedAt: summary.startedAt, catalogueRevision: parsed.revision,
        collectedAt: parsed.blocks[market]?.collectedAt ?? null, checks: { ...summary.markets[market] } });
      const file = path.join(outputDir, EXPORT_FOLDER, market, `${batch.runId}.json`);
      writeJson(file, batch);
      summary.files.push(file);
      if (upload) {
        try { upload(market, batch); summary.queued++; summary.markets[market].queued++; }
        catch (error) { summary.errors++; reason('queue_error'); log(`등록 링크 가격 점검 업로드 대기 실패: ${error.message}`); }
      }
    } catch (error) { summary.errors++; reason('save_error'); log(`등록 링크 가격 점검 저장 실패: ${error.message}`); }
  }
  const text = `확인 ${summary.checked} · 변경 ${summary.changed} · 동일 ${summary.confirmed}` +
    (summary.offerVerified ? ` · 옵션 표시가 확인 ${summary.offerVerified}` : '') + ` · 미확인 ${summary.skipped} · 오류 ${summary.errors} · 업로드 대기 ${summary.queued}` +
    (summary.cancelled ? ' · 중지됨' : '') + (summary.access ? ` · ${summary.access}` : '');
  return finish(text);
}
