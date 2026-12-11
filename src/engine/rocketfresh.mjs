// Rocket Fresh category list engine (DOM only).
// Reads the visible cards of one fixed public category page in an ordinary browser window, at most two pages per run,
// following only a pagination link observed on the page itself. No product detail pages, no internal/listing APIs,
// no request interception, no user-agent or fingerprint changes, no proxy, no automatic retry after a block.
// 401/403/429 or a captcha stops the run and writes a shared cooldown of max(24h, Retry-After).
// No Electron import: the engine is unit-testable with a fake page (see tests/rocketfresh-engine*.test.mjs).
import fs from 'node:fs';
import path from 'node:path';

export const SOURCE_KEY = 'rocketfresh';
export const DATA_KIND = 'rocketfresh_v1';
export const CATEGORY_ID = '393760';
export const SOURCE_URL = `https://www.coupang.com/np/categories/${CATEGORY_ID}`;
export const FRESH_LABEL = '로켓프레시';
export const FRESH_BADGE_FILE = 'logo_fresh_medium.png';
export const MAX_PAGES_PER_RUN = 2;
export const MAX_PAGE_NUMBER = 100;
export const MIN_REQUEST_INTERVAL_MS = 15000;
export const MIN_REQUEST_INTERVAL_FLOOR_MS = 10000;
export const COOLDOWN_MS = 24 * 60 * 60 * 1000;
// Retry-After is honoured exactly up to this bound; anything longer or unreadable becomes a manual hold (fail closed).
export const MAX_RETRY_AFTER_MS = 730 * 24 * 60 * 60 * 1000;
export const RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const BLOCK_STATUSES = Object.freeze([401, 403, 429]);
export const COOLDOWN_ERROR = 'RP_FRESH_COOLDOWN';
export const STOPPED_ERROR = 'RP_FRESH_STOPPED';
const MAX_PRICE = 100_000_000;

// ---------- URL rules ----------

// Exact option URL: https://www.coupang.com/vp/products/{pid}?itemId={i}&vendorItemId={v}. Other query keys are dropped.
const AD_PARAMS = /^(?:adsplatform|clickeventid|koreplacement|adid|adsid|adtype|campaignid|adgroupid)$/i;
export function parseProductUrl(href) {
  let url;
  try { url = new URL(String(href)); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'www.coupang.com' || url.port || url.username || url.password) return null;
  const match = /^\/vp\/products\/(\d{1,20})$/.exec(url.pathname);
  if (!match) return null;
  const items = url.searchParams.getAll('itemId'), vendors = url.searchParams.getAll('vendorItemId');
  if (items.length !== 1 || vendors.length !== 1 || !/^\d{1,20}$/.test(items[0]) || !/^\d{1,20}$/.test(vendors[0])) return null;
  let adLink = false;
  for (const [key, value] of url.searchParams) if (AD_PARAMS.test(key) || (/^sourcetype$/i.test(key) && /ads?(?:$|[_-])/i.test(value))) adLink = true;
  const [productId, itemId, vendorItemId] = [match[1], items[0], vendors[0]];
  return { productId, itemId, vendorItemId, adLink, originalUrl: `https://www.coupang.com/vp/products/${productId}?itemId=${itemId}&vendorItemId=${vendorItemId}` };
}

// Official badge image only, same range as the NAS validation (officialFreshBadge):
// https://{image|t|thumbnailN|static}.coupangcdn.com/image/coupang/rds/logo/{mdpi|hdpi|xhdpi|xxhdpi}/logo_fresh_medium.png
// (observed: https://image.coupangcdn.com/image/coupang/rds/logo/xhdpi/logo_fresh_medium.png). No port, credentials, query or hash.
const BADGE_HOST = /^(?:image|t|thumbnail\d*|static)\.coupangcdn\.com$/;
const BADGE_PATH = /^\/image\/coupang\/rds\/logo\/(?:mdpi|hdpi|xhdpi|xxhdpi)\/logo_fresh_medium\.png$/;
export function isFreshBadgeUrl(src) {
  if (typeof src !== 'string' || /[?#]/.test(src)) return false;
  let url;
  try { url = new URL(src); } catch { return false; }
  return url.protocol === 'https:' && BADGE_HOST.test(url.hostname) && !url.port && !url.username && !url.password
    && !url.search && !url.hash && BADGE_PATH.test(url.pathname) && url.href === src;
}

// Same category, page = current + 1, only known list parameters, and no narrowing filter values.
const NEXT_PARAMS = {
  page: /^\d{1,3}$/, listSize: /^\d{1,3}$/, sorter: /^[A-Za-z]{0,20}$/, channel: /^[a-z]{0,20}$/, component: /^\d{0,12}$/,
  fromComponent: /^[YN]?$/, isPriceRange: /^(?:true|false)?$/, rating: /^0?$/, brand: /^$/, offerCondition: /^$/, filterType: /^$/,
  minPrice: /^$/, maxPrice: /^$/, filter: /^$/, selectedPlpKeepFilter: /^$/,
};
export function validNextPageUrl(href, currentPage) {
  let url;
  try { url = new URL(String(href), SOURCE_URL); } catch { return null; }
  const next = Number(currentPage) + 1;
  if (!Number.isInteger(next) || next < 2 || next > MAX_PAGE_NUMBER) return null;
  if (url.protocol !== 'https:' || url.hostname !== 'www.coupang.com' || url.port || url.username || url.password || url.hash) return null;
  if (url.pathname !== `/np/categories/${CATEGORY_ID}`) return null;
  const pages = url.searchParams.getAll('page');
  if (pages.length !== 1 || pages[0] !== String(next)) return null;
  const seen = new Set();
  for (const [key, value] of url.searchParams) {
    if (!Object.hasOwn(NEXT_PARAMS, key) || seen.has(key) || !NEXT_PARAMS[key].test(value)) return null;
    seen.add(key);
  }
  return url.href;
}

export const money = text => {
  const match = /^\s*([\d]{1,3}(?:,\d{3})+|\d{1,9})\s*원?\s*$/.exec(String(text ?? ''));
  if (!match) return null;
  const value = Number(match[1].replace(/,/g, ''));
  return Number.isSafeInteger(value) && value > 0 && value < MAX_PRICE ? value : null;
};

export function productKey(row) { return `${row.productId}:${row.itemId}:${row.vendorItemId}`; }

// ---------- In-page DOM reader ----------
// Runs inside the list page (serialized with toString, so it must stay self-contained). Tests pass `env`
// ({document, getComputedStyle}) built from HTML fixtures. It only reads the DOM and returns plain data.
export function extractFreshCards(options, env) {
  const doc = (env && env.document) || document;
  const styleOf = (env && env.getComputedStyle) || (el => getComputedStyle(el));
  const maxCards = (options && options.maxCards) || 200;
  const LIST = '#productList, #product-list';
  const TITLE = '.name, [class*="productName" i], [class*="product-name" i]';
  const SALE = '.price-value, [class*="priceValue" i], [class*="salePrice" i], [class*="sale-price" i]';
  const BASE = '.base-price, del, [class*="basePrice" i], [class*="base-price" i]';
  const UNIT = '.unit-price, [class*="unitPrice" i], [class*="unit-price" i]';
  const DISCOUNT = '.instant-discount-rate, [class*="discountRate" i], [class*="discount-rate" i]';
  const AD = '.ad-badge, [class*="ad-badge" i], [class*="adBadge" i], [class*="AdMark" i], [data-ad-badge]';
  const SOLD = '.out-of-stock, [class*="soldout" i], [class*="sold-out" i], [class*="outOfStock" i], [class*="out-of-stock" i]';
  const BADGE_AREA = '.badge, [class*="badge" i], [class*="delivery" i]';
  const PAGINATION = '.page-pagination a, [class*="pagination" i] a, a[rel="next"]';
  const CAPTCHA = 'iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="challenges.cloudflare.com" i], [id*="captcha" i], [class*="captcha" i], [name*="captcha" i]';
  const SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 };
  const clean = value => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  const shown = el => {
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node.hidden) return false;
      const style = styleOf(node);
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || String(style.opacity) === '0')) return false;
    }
    return true;
  };
  const boxed = el => { const rect = el.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; };
  const visible = el => shown(el) && boxed(el);
  const textOf = (node, skip) => {
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1 || SKIP_TAGS[node.tagName] || (skip && skip(node)) || !shown(node)) return '';
    let out = '';
    for (const child of node.childNodes) out += ' ' + textOf(child, skip);
    return out;
  };
  const visibleText = (node, skip) => clean(textOf(node, skip));
  const lists = [...doc.querySelectorAll(LIST)];
  const cards = [];
  for (const list of lists) for (const child of list.children) if (child.tagName === 'LI') cards.push(child);
  const raw = cards.slice(0, maxCards).map((card, index) => {
    // Nearest ancestor-or-self strictly inside the card (the card's own classes, e.g. "renew-badge", never count).
    const closestIn = (el, selector) => { for (let node = el; node && node !== card; node = node.parentElement) if (node.matches(selector)) return node; return null; };
    const inTitle = el => !!closestIn(el, TITLE);
    const titleEl = [...card.querySelectorAll(TITLE)].find(visible);
    const hrefs = [...new Set([...card.querySelectorAll('a[href]')].filter(a => /\/vp\/products\/\d+/.test(a.getAttribute('href') || '')).map(a => a.href))];
    const imgSrc = img => img.currentSrc || img.src || '';
    const badges = [...card.querySelectorAll('img')].map(img => ({
      src: imgSrc(img), alt: clean(img.getAttribute('alt')), visible: visible(img),
      loaded: img.complete !== false && img.naturalWidth !== 0, inTitle: inTitle(img), inBadgeArea: !!closestIn(img, BADGE_AREA),
    })).filter(b => b.inBadgeArea || /logo_|badge|rocket|fresh/i.test(b.src)).slice(0, 12);
    const badgeTexts = [...card.querySelectorAll(BADGE_AREA)].map(el => ({ text: visibleText(el), visible: visible(el), inTitle: inTitle(el) }))
      .filter(b => b.text && b.text.length <= 20).slice(0, 12);
    const context = el => {
      let hint = '';
      for (let node = el; node && node !== card; node = node.parentElement) hint += ' ' + (node.getAttribute('class') || '') + ' ' + (node.getAttribute('data-price-kind') || '');
      const parent = el.parentElement;
      if (parent && parent !== card) hint += ' ' + visibleText(parent).replace(visibleText(el), '');
      if (closestIn(el, UNIT) || /unit[-_]?price|단위\s*가격|[\d.]+\s*(?:g|kg|ml|l|개|매|입|구|봉)\s*당/i.test(hint)) return 'unit';
      if (/wow|와우/i.test(hint)) return 'wow';
      if (/coupon|쿠폰/i.test(hint)) return 'coupon';
      return 'ordinary';
    };
    const prices = [];
    for (const el of card.querySelectorAll(SALE)) if (!el.closest('del') && !inTitle(el)) prices.push({ role: 'sale', text: visibleText(el), visible: visible(el), context: context(el) });
    for (const el of card.querySelectorAll(BASE)) if (!inTitle(el)) prices.push({ role: 'base', text: visibleText(el), visible: visible(el), context: context(el) });
    for (const el of card.querySelectorAll(UNIT)) prices.push({ role: 'unit', text: visibleText(el), visible: visible(el), context: 'unit' });
    const imageEl = [...card.querySelectorAll('img')].find(img => !closestIn(img, BADGE_AREA) && !/logo_|badge/i.test(imgSrc(img)));
    let imageUrl = null;
    if (imageEl) {
      const lazy = imageEl.getAttribute('data-img-src') || imageEl.getAttribute('data-src');
      try { imageUrl = /^https:\/\//.test(imgSrc(imageEl)) ? imgSrc(imageEl) : lazy ? new URL(lazy, doc.baseURI).href : null; } catch { imageUrl = null; }
    }
    const discountEl = [...card.querySelectorAll(DISCOUNT)].find(visible);
    const ownText = el => clean([...el.childNodes].filter(node => node.nodeType === 3).map(node => node.nodeValue).join(' '));
    const rest = visibleText(card, node => !!closestIn(node, TITLE));
    const adMarked = [...card.querySelectorAll(AD)].some(visible)
      || [...card.querySelectorAll('span, em, i, div, strong, b, p, label')].some(el => !inTitle(el) && /^(?:광고|AD|Ad)$/.test(ownText(el)) && visible(el))
      || /(?:^|\s)(?:ad|ads|search-product__ad)(?:$|\s)/i.test(card.getAttribute('class') || '');
    const soldOutMarked = [...card.querySelectorAll(SOLD)].some(visible) || /일시\s*품절|품절|재고\s*없음|sold\s*out/i.test(rest);
    const wowOnly = /와우\s*(?:회원\s*)?전용|wow\s*(?:회원\s*)?(?:전용|only)/i.test(rest);
    return { index, visible: visible(card), hrefs, title: titleEl ? visibleText(titleEl) : null, imageUrl, badges, badgeTexts, prices: prices.slice(0, 24),
      discountText: discountEl ? visibleText(discountEl) : null, adMarked, soldOutMarked, wowOnly };
  });
  const pagination = [...doc.querySelectorAll(PAGINATION)].filter(visible).map(a => ({
    href: a.href || '', text: visibleText(a), rel: a.getAttribute('rel') || '', label: a.getAttribute('aria-label') || a.getAttribute('title') || '',
  })).slice(0, 40);
  const captcha = [...doc.querySelectorAll(CAPTCHA)].some(shown)
    || /captcha|보안\s*문자|자동\s*입력\s*방지|로봇이\s*아닙니다|access\s*denied|비정상적인\s*(?:접근|요청)/i.test(clean(doc.title) + ' ' + (lists.length ? '' : visibleText(doc.body).slice(0, 5000)));
  return { url: (doc.location && doc.location.href) || doc.URL || '', title: clean(doc.title), captcha, listFound: lists.length > 0, cardCount: cards.length, cards: raw, pagination };
}

// ---------- Node-side classification ----------

export function classifyCard(card, { observedAt, pageNumber, allowTextEvidence = false } = {}) {
  if (!card || !card.visible) return { reason: 'hidden' };
  const parsed = (card.hrefs || []).map(parseProductUrl);
  if (!parsed.length) return { reason: 'no_product_link' };
  if (parsed.some(p => !p)) return { reason: 'invalid_url' };
  if (new Set(parsed.map(p => p.originalUrl)).size !== 1) return { reason: 'multiple_products' };
  const url = parsed[0];
  if (card.adMarked || parsed.some(p => p.adLink)) return { reason: 'ad' };
  if (card.soldOutMarked) return { reason: 'sold_out' };
  if (card.wowOnly) return { reason: 'wow_only' };
  const badge = (card.badges || []).find(b => b.visible && b.loaded && !b.inTitle && isFreshBadgeUrl(b.src));
  const text = !badge && allowTextEvidence ? (card.badgeTexts || []).find(t => t.visible && !t.inTitle && t.text === FRESH_LABEL) : null;
  if (!badge && !text) return { reason: (card.badges || []).some(b => /rocket/i.test(b.src || '')) ? 'not_fresh_rocket' : 'not_fresh' };
  const sale = (card.prices || []).filter(p => p.role === 'sale' && p.visible);
  const ordinary = [...new Set(sale.filter(p => p.context === 'ordinary').map(p => money(p.text)).filter(Boolean))];
  if (!ordinary.length) return { reason: sale.some(p => p.context === 'wow' || p.context === 'coupon') ? 'wow_or_coupon_price_only' : 'missing_price' };
  if (ordinary.length !== 1) return { reason: 'ambiguous_price' };
  const title = typeof card.title === 'string' ? card.title.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  if (!title) return { reason: 'missing_title' };
  const listedPrice = ordinary[0];
  const base = (card.prices || []).filter(p => p.role === 'base' && p.visible && p.context !== 'unit').map(p => money(p.text)).find(v => v != null);
  const listedOriginalPrice = base != null && base > listedPrice ? base : null;
  const percent = listedOriginalPrice && card.discountText ? /^(\d{1,2})\s*%$/.exec(card.discountText.trim()) : null;
  let imageUrl = null;
  try { const image = new URL(card.imageUrl); if (image.protocol === 'https:') imageUrl = image.href; } catch {}
  const badgeUrl = badge ? (() => { const u = new URL(badge.src); return u.origin + u.pathname; })() : null;
  return { row: {
    sourceKey: SOURCE_KEY, productId: url.productId, itemId: url.itemId, vendorItemId: url.vendorItemId, title, imageUrl,
    listedPrice, listedOriginalPrice, listedDiscountPercent: percent ? Number(percent[1]) : null, priceBasis: 'listed', usedLowestPrice: null,
    originalUrl: url.originalUrl, deliveryTypes: [FRESH_LABEL], deliveryBadgeUrl: badgeUrl,
    freshEvidence: { kind: 'delivery-badge', source: badge ? 'image' : 'text', label: badge ? (badge.alt || FRESH_LABEL) : text.text, badgeUrl, priceKind: 'ordinary' },
    observedAt, pageNumber, conditionLabels: [], displayedOfferCount: null, remainingStock: null, soldOut: false, sections: [], seenInDom: true,
  } };
}

export function classifyCards(cards, options = {}) {
  const products = [], rejected = {}, seen = new Set();
  for (const card of cards || []) {
    const { row, reason } = classifyCard(card, options);
    if (!row) { rejected[reason] = (rejected[reason] || 0) + 1; continue; }
    const key = productKey(row);
    if (seen.has(key)) { rejected.duplicate = (rejected.duplicate || 0) + 1; continue; }
    seen.add(key); products.push(row);
  }
  return { products, rejected };
}

// Re-checks a stored row (seed resume). Same rules as the upload validation.
export function validRow(row) {
  if (!row || row.sourceKey !== SOURCE_KEY) return false;
  const url = parseProductUrl(row.originalUrl);
  if (!url || url.originalUrl !== row.originalUrl || url.productId !== row.productId || url.itemId !== row.itemId || url.vendorItemId !== row.vendorItemId) return false;
  if (!Number.isSafeInteger(row.listedPrice) || row.listedPrice <= 0 || row.priceBasis !== 'listed' || row.usedLowestPrice !== null) return false;
  if (JSON.stringify(row.deliveryTypes) !== JSON.stringify([FRESH_LABEL]) || !Number.isFinite(Date.parse(row.observedAt))) return false;
  const evidence = row.freshEvidence;
  if (!evidence || evidence.kind !== 'delivery-badge' || evidence.priceKind !== 'ordinary') return false;
  return evidence.source === 'text' ? evidence.label === FRESH_LABEL && evidence.badgeUrl === null : isFreshBadgeUrl(evidence.badgeUrl);
}

// ---------- Shared request gate / cooldown ----------

const defaultClock = { now: () => Date.now(), sleep: (ms, signal) => sleepFor(ms, signal) };
export function sleepFor(ms, signal) {
  return new Promise((resolve, reject) => {
    const stopped = () => Object.assign(new Error('로켓프레시 수집 중단 요청'), { code: STOPPED_ERROR });
    if (signal?.aborted) return reject(stopped());
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, Math.max(0, ms));
    function onAbort() { clearTimeout(timer); reject(stopped()); }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
export function readGate(file) {
  try { const data = JSON.parse(fs.readFileSync(file, 'utf8')); return data && typeof data === 'object' && !Array.isArray(data) ? data : {}; }
  catch { return {}; }
}
function writeGate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(`${file}.tmp`, file);
}
// manual === true: blocked until a person clears it with clearCooldown(); until is null in that case.
export function cooldownStatus(file, now = Date.now()) {
  const gate = readGate(file), until = Date.parse(gate.cooldownUntil || '');
  const manual = gate.manualHold === true;
  const active = manual || (Number.isFinite(until) && until > now);
  return { active, manual, until: active && !manual ? new Date(until).toISOString() : null, reason: active ? gate.cooldownReason || null : null,
    status: active ? gate.blockedStatus ?? null : null, retryAfter: gate.retryAfter ?? null, lastRequestAt: gate.lastRequestAt || null };
}
// Milliseconds to wait, or null when absent. Unreadable or out-of-range values return NaN (caller fails closed).
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null || String(value).trim() === '') return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) { const ms = Number(text) * 1000; return Number.isSafeInteger(ms) ? ms : NaN; }
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) return NaN;
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.max(0, date - now) : NaN;
}
export function cooldownError(until, reason, manual = false) {
  const message = manual ? '로켓프레시 목록 접근 제한으로 수동 확인 전까지 수집을 쉽니다.' : `로켓프레시 목록 접근 제한으로 ${until}까지 수집을 쉽니다.`;
  return Object.assign(new Error(message), { code: COOLDOWN_ERROR, until: manual ? null : until, manual, reason: reason || null });
}
// Idempotent and never shortened. wait = max(24h, Retry-After) honoured exactly; a Retry-After longer than
// MAX_RETRY_AFTER_MS or one that cannot be read turns into a manual hold instead of a shorter cooldown.
export function recordBlock(file, { status = null, retryAfter = null, reason = null } = {}, now = Date.now()) {
  const gate = readGate(file);
  const requestedRetry = parseRetryAfter(retryAfter, now);
  const manual = gate.manualHold === true || Number.isNaN(requestedRetry) || requestedRetry > MAX_RETRY_AFTER_MS;
  const previous = Date.parse(gate.cooldownUntil || '');
  const until = manual ? null : new Date(Math.max(now + Math.max(COOLDOWN_MS, requestedRetry ?? 0), Number.isFinite(previous) ? previous : 0)).toISOString();
  const cause = reason || (status ? `http_${status}` : 'blocked');
  const retryText = retryAfter == null ? null : String(retryAfter).slice(0, 100);
  writeGate(file, { ...gate, cooldownUntil: until, manualHold: manual, cooldownReason: cause, blockedStatus: status, retryAfter: retryText, blockedAt: new Date(now).toISOString() });
  return { until, manual, reason: cause, status, retryAfter: retryText };
}
// Explicit operator action only (never called by the engine).
export function clearCooldown(file) {
  const gate = readGate(file);
  writeGate(file, { ...gate, cooldownUntil: null, manualHold: false, cooldownReason: null, blockedStatus: null, clearedAt: new Date().toISOString() });
}
// Waits until at least minIntervalMs (never below the 10s floor) passed since the last page request recorded in the gate file.
export async function waitForTurn(file, { minIntervalMs = MIN_REQUEST_INTERVAL_MS, signal, clock = defaultClock } = {}) {
  const interval = Math.max(MIN_REQUEST_INTERVAL_FLOOR_MS, Number(minIntervalMs) || 0);
  for (;;) {
    if (signal?.aborted) throw Object.assign(new Error('로켓프레시 수집 중단 요청'), { code: STOPPED_ERROR });
    const now = clock.now(), cooldown = cooldownStatus(file, now);
    if (cooldown.active) throw cooldownError(cooldown.until, cooldown.reason, cooldown.manual);
    const last = Date.parse(readGate(file).lastRequestAt || '');
    const wait = Number.isFinite(last) ? Math.min(interval, last + interval - now) : 0;
    if (wait <= 0) { writeGate(file, { ...readGate(file), lastRequestAt: new Date(now).toISOString() }); return; }
    await clock.sleep(wait, signal);
  }
}

// ---------- Job (controller contract: initialize / step / close / checkpoint, plus requestStop) ----------

const nowIso = job => new Date(job.clock.now()).toISOString();
function finish(job, reason) {
  if (job.status !== 'running') return;
  job.status = 'partial'; job.stopReason = reason; job.finishedAt = nowIso(job);
}
function stopRequested(job) {
  return job.stopRequested || job.abort.signal.aborted || fs.existsSync(path.join(path.dirname(job.checkpointFile), 'stop'));
}
function block(job, { status = null, retryAfter = null, reason }) {
  job.cooldown = recordBlock(job.gateFile, { status, retryAfter, reason }, job.clock.now());
  job.errors.push(`접근 제한 감지(${reason}${status ? ` HTTP ${status}` : ''}) · ${job.cooldown.manual ? '수동 확인 전까지' : `${job.cooldown.until}까지`} 자동 재시도하지 않습니다.`);
  finish(job, status ? `blocked_http_${status}` : 'blocked_captcha');
}
const sameTarget = (actual, target) => {
  try { const a = new URL(actual), b = new URL(target); a.hash = ''; b.hash = ''; return a.href === b.href; } catch { return false; }
};

async function loadNext(job) {
  if (job.status !== 'running') return;
  if (stopRequested(job)) return finish(job, 'user_stop');
  if (job.pagesThisRun >= MAX_PAGES_PER_RUN) return finish(job, 'page_limit');
  const target = job.nextUrl, pageNumber = job.nextPageNumber;
  if (!target) return finish(job, 'no_next_link');
  try { await waitForTurn(job.gateFile, { minIntervalMs: job.minIntervalMs, signal: job.abort.signal, clock: job.clock }); }
  catch (error) {
    if (error.code === COOLDOWN_ERROR) { job.cooldown = { until: error.until, manual: error.manual, reason: error.reason }; return finish(job, 'cooldown_active'); }
    if (error.code === STOPPED_ERROR) return finish(job, 'user_stop');
    throw error;
  }
  if (stopRequested(job)) return finish(job, 'user_stop');
  job.actions++; job.lastAction = `로켓프레시 ${pageNumber}페이지 열기`;
  job.page.allowNavigation?.(target);
  let response;
  try { response = await job.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 }); }
  catch (error) { job.errors.push(`목록을 열지 못했습니다: ${String(error?.message || error).slice(0, 200)}`); return finish(job, 'load_failed'); }
  const status = typeof response?.status === 'function' ? response.status() : response?.status ?? null;
  const retryAfter = response?.retryAfter ?? null;
  if (BLOCK_STATUSES.includes(status)) return block(job, { status, retryAfter, reason: `http_${status}` });
  if (status != null && status >= 400) { job.errors.push(`목록 응답 오류: HTTP ${status}`); return finish(job, 'listing_http_error'); }
  if (response?.blocked) { job.errors.push('허용되지 않은 주소로 이동하려 해 차단했습니다.'); return finish(job, 'unexpected_navigation'); }
  await job.helpers?.waitForPageLoad?.({ page: job.page, timeout: 8000 });
  try { await job.clock.sleep(job.settleMs, job.abort.signal); }
  catch (error) { if (error.code === STOPPED_ERROR) return finish(job, 'user_stop'); throw error; }
  const snap = await job.page.evaluate(extractFreshCards, { maxCards: 200 });
  if (snap?.captcha) return block(job, { status: null, retryAfter, reason: 'captcha' });
  if (!sameTarget(job.page.url(), target)) { job.errors.push('목록 주소가 바뀌어 수집을 멈췄습니다.'); return finish(job, 'unexpected_navigation'); }
  if (!snap?.listFound) { job.errors.push('로켓프레시 상품 목록을 찾지 못했습니다. 화면 구조 변경을 확인해주세요.'); return finish(job, 'list_not_found'); }
  const observedAt = nowIso(job);
  const { products, rejected } = classifyCards(snap.cards, { observedAt, pageNumber, allowTextEvidence: job.allowTextEvidence });
  for (const row of products) {
    const key = productKey(row), previous = job.products.get(key);
    job.products.set(key, { ...row, firstObservedAt: previous?.firstObservedAt || row.observedAt });
  }
  for (const [reason, count] of Object.entries(rejected)) job.rejected[reason] = (job.rejected[reason] || 0) + count;
  job.domCards += snap.cardCount || 0;
  job.pagesThisRun++; job.currentPage = pageNumber;
  if (!job.pagesVisited.includes(pageNumber)) job.pagesVisited.push(pageNumber);
  job.nextUrl = (snap.pagination || []).map(link => validNextPageUrl(link.href, pageNumber)).find(Boolean) || null;
  job.nextPageNumber = pageNumber + 1;
  job.lastAction = `로켓프레시 ${pageNumber}페이지 · 카드 ${snap.cardCount || 0}개 중 ${products.length}개 저장`;
  if (!job.nextUrl) finish(job, 'no_next_link');
  else if (job.pagesThisRun >= MAX_PAGES_PER_RUN) finish(job, 'page_limit');
}

function exportState(job) {
  const products = [...job.products.values()];
  return {
    kind: DATA_KIND, sourceKey: SOURCE_KEY, sourceUrl: SOURCE_URL, runId: job.runId, startedAt: job.startedAt, updatedAt: nowIso(job), finishedAt: job.finishedAt || null,
    status: 'partial', collectionComplete: false, runState: job.status,
    position: { page: job.currentPage, pagesThisRun: job.pagesThisRun, pagesVisited: [...job.pagesVisited], nextUrl: job.nextUrl, nextPage: job.nextUrl ? job.nextPageNumber : null, resumedFrom: job.resumedFrom || null },
    productCount: products.length, actions: job.actions, stopReason: job.stopReason || null, errors: job.errors, cooldown: job.cooldown || null,
    rejected: job.rejected, coverage: { domCards: job.domCards, maxPagesPerRun: MAX_PAGES_PER_RUN }, partnersApiCalled: false,
    scope: '로켓프레시 카테고리(393760) 목록에서 화면에 보인 일반 카드 중 자체 로켓프레시 배송 배지와 일반 판매가가 확인된 상품. 전체 로켓프레시 상품을 의미하지 않음.',
    notes: ['상세페이지와 내부 API를 사용하지 않고 목록 화면만 읽었습니다.', '한 번에 최대 2페이지, 화면에 보인 같은 카테고리 다음 페이지 링크만 따라갑니다.',
      '광고·품절·와우전용·쿠폰/와우가만 있는 카드·일반 로켓배송 카드는 제외합니다. 단위가는 가격으로 쓰지 않습니다.'],
    products,
  };
}
export function checkpoint(job) {
  const data = exportState(job);
  fs.mkdirSync(path.dirname(job.checkpointFile), { recursive: true });
  fs.writeFileSync(`${job.checkpointFile}.tmp`, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(`${job.checkpointFile}.tmp`, job.checkpointFile);
  return { status: job.status, count: data.productCount, actions: job.actions, lastAction: job.lastAction, position: data.position, stopReason: data.stopReason,
    cooldown: data.cooldown, rejected: data.rejected, categoriesVisited: 0, categoriesTotal: 0, missing: {} };
}

// Cursor-only resume: a new run inherits ONLY the observed next-page URL and its page number from the previous
// checkpoint. Rows, productCount, counters and timestamps are never carried over (earlier observations stay in the
// local export/outbox), so every uploaded row is observed inside this run's startedAt..finishedAt.
function loadSeed(job, seedFile) {
  if (!seedFile || !fs.existsSync(seedFile)) return;
  let seed;
  try { seed = JSON.parse(fs.readFileSync(seedFile, 'utf8')); } catch { return; }
  if (seed?.sourceKey !== SOURCE_KEY || seed.sourceUrl !== SOURCE_URL || !seed.position) return;
  const age = job.clock.now() - Date.parse(seed.updatedAt || '');
  const page = seed.position.page;
  const next = Number.isInteger(page) ? validNextPageUrl(seed.position.nextUrl, page) : null;
  if (!next || !(age >= 0 && age <= RESUME_MAX_AGE_MS)) return;
  job.nextUrl = next; job.nextPageNumber = page + 1;
  job.resumedFrom = { page, nextUrl: next, runId: typeof seed.runId === 'string' ? seed.runId.slice(0, 120) : null };
}

export async function initialize({ context, config = {}, helpers, checkpointFile, runId, seedFile, gateFile, signal, clock }) {
  if (config.sourceUrl && config.sourceUrl !== SOURCE_URL) throw new Error('검증된 로켓프레시 카테고리 주소만 지원합니다.');
  if (!checkpointFile) throw new Error('체크포인트 경로가 필요합니다.');
  const jobClock = clock || defaultClock;
  const gate = gateFile || path.join(path.dirname(checkpointFile), 'rocketfresh-gate.json');
  const cooldown = cooldownStatus(gate, jobClock.now());
  if (cooldown.active) throw cooldownError(cooldown.until, cooldown.reason, cooldown.manual);
  const job = {
    page: null, config, helpers, checkpointFile, gateFile: gate, runId, clock: jobClock, abort: new AbortController(),
    minIntervalMs: Math.max(MIN_REQUEST_INTERVAL_FLOOR_MS, Number(config.minRequestIntervalMs) || MIN_REQUEST_INTERVAL_MS),
    settleMs: Math.min(10000, Math.max(3000, Number(config.pauseMs) || 3000)), allowTextEvidence: config.allowTextBadgeEvidence === true,
    startedAt: new Date(jobClock.now()).toISOString(), runStartedAt: jobClock.now(), status: 'running', products: new Map(), rejected: {}, errors: [], cooldown: null,
    actions: 0, domCards: 0, pagesThisRun: 0, pagesVisited: [], currentPage: 0, nextUrl: SOURCE_URL, nextPageNumber: 1, lastAction: '로켓프레시 목록 열기',
  };
  if (signal) { if (signal.aborted) job.abort.abort(); else signal.addEventListener('abort', () => job.abort.abort(), { once: true }); }
  loadSeed(job, seedFile);
  job.page = await context.newPage();
  try { await loadNext(job); }
  catch (error) {
    if (job.page && !job.page.isClosed()) await job.page.close();
    throw error;
  }
  checkpoint(job);
  return job;
}

export async function step(job, limit = 1) {
  for (let i = 0; i < limit && job.status === 'running'; i++) {
    if (job.config.maxRunMinutes && job.clock.now() - job.runStartedAt >= job.config.maxRunMinutes * 60000) { finish(job, 'configured_limit'); break; }
    await loadNext(job);
    checkpoint(job);
  }
  return checkpoint(job);
}

export function requestStop(job) {
  if (!job) return;
  job.stopRequested = true;
  job.abort.abort();
}

export async function close(job, interrupted = false) {
  finish(job, interrupted ? 'user_stop_or_error' : 'closed');
  job.abort.abort();
  const result = checkpoint(job);
  if (job.config.closeTabOnFinish !== false && job.page && !job.page.isClosed()) await job.page.close();
  return result;
}
