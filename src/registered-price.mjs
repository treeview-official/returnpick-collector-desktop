// Existing-link refresh (stage 4): validate a registered option link, read the visible
// official product page, and decide whether a catalogue row may be refreshed.
// - sourceOption(product): canonical ordinary product URL for the exact registered option.
// - inspectDocument(arg): self-contained DOM observation (safe to pass to page.evaluate);
//   reads only what the selected option area visibly shows. No requests, no private APIs.
// - evaluateObservation(product, observation, now): pure decision. Never invents, infers or
//   clears a known price; anything not directly proven yields status 'unknown' and no row.

export const OBSERVATION_SCHEMA = 'returnpick.pdp-observation/1';
export const MARKETS = Object.freeze(['returns', 'goldbox', 'specials']);
export const MAX_OBSERVATION_AGE_MS = 30 * 60 * 1000;
export const MAX_CLOCK_SKEW_MS = 2 * 60 * 1000;
export const PRICE_FIELDS = Object.freeze(['listedPrice', 'listedOriginalPrice', 'usedLowestPrice']);

const HOST = 'www.coupang.com';
const ID = /^[1-9]\d{0,19}$/;
const textId = value => (typeof value === 'string' || (Number.isSafeInteger(value) && value > 0)) && ID.test(String(value)) ? String(value) : null;
const price = value => Number.isSafeInteger(value) && value > 0 ? value : null;
const known = value => typeof value === 'number' && Number.isFinite(value);

function market(product) {
  const key = product?.sourceKey ?? 'returns';
  if (!MARKETS.includes(key)) throw Error('unsupported sourceKey');
  return key;
}

/** Canonical https://www.coupang.com/vp/products/<productId>?itemId=..&vendorItemId=..[&landingType=USED_DETAIL]
 *  Only the recorded ordinary original link is accepted; tracking parameters are dropped. Throws otherwise. */
export function sourceOption(product) {
  if (!product || typeof product !== 'object') throw Error('product required');
  const source = market(product);
  const productId = textId(product.productId), itemId = textId(product.itemId), vendorItemId = textId(product.vendorItemId);
  if (!productId || !itemId || !vendorItemId) throw Error('incomplete option ID');
  if (product.id != null && product.id !== [...(source === 'returns' ? [] : [source]), productId, itemId, vendorItemId].join(':'))
    throw Error('row id does not match option');
  if (typeof product.originalUrl !== 'string' || product.originalUrl !== product.originalUrl.trim()) throw Error('original URL required');
  let url;
  try { url = new URL(product.originalUrl); } catch { throw Error('invalid original URL'); }
  if (url.protocol !== 'https:' || url.hostname !== HOST || url.port || url.username || url.password)
    throw Error('not an ordinary coupang product host');
  if (url.pathname !== `/vp/products/${productId}`) throw Error('product path mismatch');
  const one = name => {
    const values = url.searchParams.getAll(name);
    if (values.length > 1) throw Error(`duplicate ${name}`);
    return values[0] ?? null;
  };
  if (one('itemId') !== itemId) throw Error('itemId mismatch');
  if (one('vendorItemId') !== vendorItemId) throw Error('vendorItemId mismatch');
  const landing = one('landingType');
  if (landing !== null && (landing !== 'USED_DETAIL' || source !== 'returns')) throw Error('unsupported landingType');
  const out = new URL(`https://${HOST}/vp/products/${productId}`);
  out.searchParams.set('itemId', itemId);
  out.searchParams.set('vendorItemId', vendorItemId);
  if (landing) out.searchParams.set('landingType', landing);
  return out.href;
}

// Scheduling hint only. Never infer a price from a coupon, grade or different option.
export function missingReturnSource(product) {
  if (!product || (product.sourceKey ?? 'returns') !== 'returns' || product.soldOut === true || price(product.usedLowestPrice) !== null) return null;
  try { return sourceOption(product); } catch { return null; }
}

/** Self-contained (no closure references) so it can be serialised with page.evaluate(inspectDocument, arg).
 *  arg: { profile?, document?, url?, now? } — document/url/now only for offline fixtures. */
export function inspectDocument(arg) {
  const opts = arg || {};
  const doc = opts.document || globalThis.document;
  const P = Object.assign({
    selectedRoots: ['.used-detail-atf', '.prod-atf', '.prod-buy'],
    usedRoot: '.used-detail-atf',
    title: ['h2', 'h1', '.prod-buy-header__title'],
    documentTitle: ['h1.prod-buy-header__title', 'h2.prod-buy-header__title'],
    priceScopes: ['.price-container .price-layout-container', '.price-container', '.prod-price-container', '.prod-price'],
    semanticSale: ['.prod-sale-price .total-price strong', '.prod-sale-price .total-price'],
    semanticOriginal: ['.prod-origin-price .origin-price'],
    semanticDiscount: ['.prod-origin-price .discount-rate'],
    usedSummaries: ['.prod-used-offer-summary', '.used-offer-summary', '.other-seller-used'],
    soldOut: ['.oos-label', '.prod-not-find-known__buy__button', '.out-of-stock', '.sold-out'],
    buyable: ['.prod-buy-btn', '.prod-cart-btn', 'button.buy-now'],
    notFound: ['.prod-not-find', '.error-page-404'],
    challenge: ['iframe[src*="captcha"]', '#sec-if-cpt-container', '#px-captcha'],
    // Old return-offer table: one row per offer with its own detail link, grade and coupon display price.
    offerRows: 'tr.offer-item',
    offerLink: 'a[href*="/vp/products/"]',
    offerPrice: '.offer-item-price__price .prod-coupon-price',
    offerOption: '.offer-item-option',
  }, opts.profile || {});
  const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();
  const amount = s => { const m = /^(\d{1,3}(?:,\d{3})+|\d+)\s*원$/.exec(clean(s)); return m ? Number(m[1].replace(/,/g, '')) : null; };
  const percent = s => { const m = /^(\d{1,2})\s*%$/.exec(clean(s)); return m ? Number(m[1]) : null; };
  const all = (root, sel) => root ? Array.from(root.querySelectorAll(sel)) : [];
  const first = (root, list) => { for (const s of list) { const n = root && root.querySelector(s); if (n) return n; } return null; };
  const visible = node => {
    if (node.checkVisibility && !node.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    for (let p = node; p; p = p.parentElement) {
      if (p.hasAttribute('hidden') || p.getAttribute('aria-hidden') === 'true' ||
          /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(p.getAttribute('style') || '')) return false;
    }
    return true;
  };
  const visibleText = node => {
    if (!visible(node)) return '';
    if (!node.children?.length) return node.textContent;
    return Array.from(node.childNodes).map(child => child.nodeType === 3 ? child.textContent :
      child.nodeType === 1 ? visibleText(child) : '').join('');
  };
  const firstVisible = (root, selectors) => {
    for (const selector of selectors) {
      const match = all(root, selector).find(visible);
      if (match) return match;
    }
    return null;
  };
  const leaves = root => all(root, '*').filter(n => (!n.children || n.children.length === 0) && visible(n));
  const cls = n => typeof n.className === 'string' ? n.className : (n.getAttribute && n.getAttribute('class')) || '';
  const within = (n, root, test) => { for (let x = n; x && x !== root; x = x.parentElement) if (test(x)) return true; return false; };
  const EXCLUDED_CLASS = /coupon|wow|ccid|installment|reward|cashback|benefit|card-?discount|membership/i;
  const EXCLUDED_LABEL = /쿠폰|와우|WOW|할인|할부|적립|최종|카드|캐시|혜택|최대|개월|월\s/;
  const SALE_LABEL = /^(판매가|판매 가격)$/, ORIGINAL_LABEL = /^(정가|정상가|원가|기준가)$/;
  const GRADE = /^[([]?\s*(반품|중고)\s*[-‐‑–—·/:]?\s*(미개봉|최상|상|중|하)\s*[)\]]?$/;
  const inOfferRow = (n, top) => within(n, top, x => typeof x.matches === 'function' && x.matches(P.offerRows));
  const out = { schema: 'returnpick.pdp-observation/1', observedAt: opts.now || new Date().toISOString(),
    url: null, productId: null, itemId: null, vendorItemId: null, pageIds: null, landingType: null, mode: null,
    title: null, usedGrade: null, conditionLabels: [], soldOut: null, blocked: false, blockReason: null, notFound: false,
    listedPrice: null, listedOriginalPrice: null, listedDiscountPercent: null, returnOfferPrice: null,
    strikethroughPrice: null, usedLowestPrice: null, displayedOfferCount: null, offerRows: [], evidence: {}, skipped: [] };
  const href = String(opts.url ?? (doc && doc.location && doc.location.href) ?? (globalThis.location && globalThis.location.href) ?? '');
  out.url = href || null;
  let loc = null;
  try { loc = new URL(href); } catch { /* handled below */ }
  const docTitle = clean(doc && doc.title);
  if (!doc || !loc) { out.blocked = true; out.blockReason = 'no_document'; return out; }
  if (/access denied|request blocked|captcha|robot|보안\s*(문자|확인)|접근(이)?\s*(거부|제한|차단)/i.test(docTitle) || first(doc, P.challenge)) {
    out.blocked = true; out.blockReason = 'access_challenge'; return out;
  }
  if (loc.protocol !== 'https:' || loc.hostname !== 'www.coupang.com' || loc.port) {
    out.blocked = true; out.blockReason = /login/.test(loc.hostname + loc.pathname) ? 'login_required' : 'off_product_page'; return out;
  }
  const path = /^\/vp\/products\/([1-9]\d{0,19})$/.exec(loc.pathname);
  const single = name => { const v = loc.searchParams.getAll(name); return v.length === 1 ? v[0] : null; };
  out.productId = path ? path[1] : null;
  out.itemId = /^[1-9]\d{0,19}$/.test(single('itemId') || '') ? single('itemId') : null;
  out.vendorItemId = /^[1-9]\d{0,19}$/.test(single('vendorItemId') || '') ? single('vendorItemId') : null;
  out.landingType = single('landingType');
  if (/찾을 수 없|존재하지 않|판매\s*(중지|종료)된/.test(docTitle) || first(doc, P.notFound)) { out.notFound = true; return out; }

  const root = firstVisible(doc, P.selectedRoots);
  out.mode = root ? (root.matches ? root.matches(P.usedRoot) : cls(root).split(/\s+/).includes(P.usedRoot.slice(1))) ? 'used_detail' : 'normal' : null;
  if (root) {
    const ids = { productId: 'data-product-id', itemId: 'data-item-id', vendorItemId: 'data-vendor-item-id' };
    const found = {};
    let conflict = false;
    for (const [key, attr] of Object.entries(ids)) {
      const values = new Set(all(root, `[${attr}]`).concat(root.hasAttribute && root.hasAttribute(attr) ? [root] : []).map(n => clean(n.getAttribute(attr))));
      if (values.size > 1) conflict = true;
      if (values.size === 1) found[key] = [...values][0];
    }
    if (conflict || Object.keys(found).length) out.pageIds = { ...found, ...(conflict ? { conflict: true } : {}) };
    const heading = firstVisible(root, P.title);
    out.title = heading ? clean(visibleText(heading)) || null : null;
    const grades = new Set();
    for (const leaf of leaves(root)) {
      if (inOfferRow(leaf, root)) continue;
      const m = GRADE.exec(clean(leaf.textContent));
      if (m) grades.add(`${m[1]} - ${m[2]}`);
    }
    out.conditionLabels = [...grades];
    if (grades.size === 1) { out.usedGrade = [...grades][0]; out.evidence.usedGrade = 'selected_area_badge'; }
  }
  if (!out.title) { const t = firstVisible(doc, P.documentTitle); out.title = t ? clean(visibleText(t)) || null : null; }

  const scopeRoot = root || doc;
  const scope = firstVisible(scopeRoot, P.priceScopes);
  const bound = new Set();
  const take = (field, value, source, node) => {
    if (value == null) return;
    if (out[field] != null && out[field] !== value) { out[field] = null; out.evidence[field] = 'ambiguous'; return; }
    if (out.evidence[field] === 'ambiguous') return;
    out[field] = value; out.evidence[field] = source; if (node) bound.add(node);
  };
  if (scope) {
    const excluded = n => within(n, scope.parentElement || scope, x => EXCLUDED_CLASS.test(cls(x)));
    // Old layout: class names with a public meaning (sale/origin price).
    if (out.mode === 'normal') {
      for (const [list, field, parse] of [[P.semanticSale, 'listedPrice', amount], [P.semanticOriginal, 'listedOriginalPrice', amount], [P.semanticDiscount, 'listedDiscountPercent', percent]]) {
        for (const sel of list) {
          const nodes = all(scope, sel).filter(n => visible(n) && !excluded(n));
          const values = new Set(nodes.map(n => parse(visibleText(n))).filter(v => v != null));
          if (values.size === 1) { take(field, [...values][0], 'semantic_class:' + sel); nodes.forEach(n => leaves(n).concat([n]).forEach(x => bound.add(x))); break; }
          if (values.size > 1) { out.evidence[field] = 'ambiguous'; break; }
        }
      }
    }
    // Labelled rows (e.g. a visible price-detail breakdown): label leaf + exactly one amount nearby.
    for (const leaf of leaves(scope)) {
      const text = clean(leaf.textContent);
      const inline = /^(.+?)\s+((?:\d{1,3}(?:,\d{3})+|\d+)\s*원)$/.exec(text);
      const label = inline ? clean(inline[1]) : text;
      const kind = EXCLUDED_LABEL.test(label) ? 'excluded' : SALE_LABEL.test(label) ? 'sale' : ORIGINAL_LABEL.test(label) ? 'original' : null;
      if (!kind || amount(label) != null) continue;
      let target = null, value = inline ? amount(inline[2]) : null;
      if (inline) target = leaf;
      for (let box = leaf.parentElement, depth = 0; value == null && box && depth < 2 && box !== scope.parentElement; box = box.parentElement, depth++) {
        const amounts = leaves(box).filter(n => n !== leaf && amount(visibleText(n)) != null);
        if (amounts.length === 1) { target = amounts[0]; value = amount(target.textContent); }
        if (amounts.length) break;
      }
      if (value == null) continue;
      if (kind === 'excluded' || excluded(target)) { out.skipped.push({ amount: value, reason: 'excluded_label:' + label }); bound.add(target); continue; }
      const field = kind === 'original' ? 'listedOriginalPrice' : out.mode === 'used_detail' ? 'returnOfferPrice' : 'listedPrice';
      if (kind === 'original' && out.mode === 'used_detail') { out.skipped.push({ amount: value, reason: 'used_detail_original_not_option_scoped' }); bound.add(target); continue; }
      take(field, value, 'label:' + label, target);
    }
    // Strikethrough amounts are reconfirm-only evidence (never create/replace a value).
    const struck = new Set();
    for (const leaf of leaves(scope)) {
      const value = amount(leaf.textContent);
      if (value == null || bound.has(leaf)) continue;
      const strike = within(leaf, scope.parentElement || scope, x => /^(DEL|S|STRIKE)$/i.test(x.tagName || '') || /line-through/.test(cls(x)));
      if (strike && !excluded(leaf)) { struck.add(value); continue; }
      out.skipped.push({ amount: value, reason: excluded(leaf) ? 'excluded_class' : 'unlabelled' });
    }
    if (struck.size === 1) { out.strikethroughPrice = [...struck][0]; out.evidence.strikethroughPrice = 'single_strikethrough_in_price_scope'; }
    else if (struck.size > 1) for (const v of struck) out.skipped.push({ amount: v, reason: 'multiple_strikethrough' });
  }
  if (out.mode === 'used_detail') { out.listedPrice = null; out.listedOriginalPrice = null; out.listedDiscountPercent = null; }

  // Return-market summary: only an explicit "최저 N원" inside a return summary block.
  const summaries = P.usedSummaries.flatMap(sel => all(doc, sel)).filter(n => /반품/.test(clean(visibleText(n))));
  const minima = new Set(), counts = new Set();
  for (const n of summaries) {
    const text = clean(visibleText(n));
    for (const m of text.matchAll(/최저\s*(\d{1,3}(?:,\d{3})+|\d+)\s*원/g)) minima.add(Number(m[1].replace(/,/g, '')));
    const c = /\(\s*(\d{1,3}(?:,\d{3})*|\d+)\s*\)|(\d+)\s*개/.exec(text);
    if (c) counts.add(Number((c[1] || c[2]).replace(/,/g, '')));
  }
  if (minima.size === 1) { out.usedLowestPrice = [...minima][0]; out.evidence.usedLowestPrice = 'explicit_return_minimum'; }
  else if (minima.size > 1) out.evidence.usedLowestPrice = 'ambiguous';
  if (counts.size === 1) { out.displayedOfferCount = [...counts][0]; out.evidence.displayedOfferCount = 'return_summary'; }

  // Offer rows are reported raw (IDs from the row's own detail link, normalised grade, coupon display
  // amount, state flags). The caller decides; nothing here becomes a listed/lowest price.
  for (const row of all(doc, P.offerRows).slice(0, 100)) {
    const triples = new Set();
    for (const a of all(row, P.offerLink)) {
      let key = 'invalid';
      try {
        const u = new URL(a.getAttribute('href'), loc.href);
        const m = /^\/vp\/products\/([1-9]\d{0,19})$/.exec(u.pathname);
        const q = name => { const v = u.searchParams.getAll(name); return v.length === 1 && /^[1-9]\d{0,19}$/.test(v[0]) ? v[0] : null; };
        if (u.protocol === 'https:' && u.hostname === 'www.coupang.com' && !u.port && m && q('itemId') && q('vendorItemId')) key = [m[1], q('itemId'), q('vendorItemId')].join(':');
      } catch { /* invalid */ }
      triples.add(key);
    }
    const ids = triples.size === 1 && !triples.has('invalid') ? [...triples][0].split(':') : [null, null, null];
    const grades = new Set(leaves(row).map(n => GRADE.exec(clean(visibleText(n)))).filter(Boolean).map(m => `${m[1]} - ${m[2]}`));
    const amounts = new Set(all(row, P.offerPrice).map(n => amount(visibleText(n))).filter(v => v != null));
    const marked = (test) => [row, ...all(row, '*')].some(test);
    let hidden = false;
    for (let x = row; x && x.getAttribute; x = x.parentElement)
      if (x.hasAttribute('hidden') || x.getAttribute('aria-hidden') === 'true' || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(x.getAttribute('style') || '')) hidden = true;
    if (!hidden && typeof row.checkVisibility === 'function') hidden = !row.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    const option = row.querySelector(P.offerOption);
    out.offerRows.push({ productId: ids[0], itemId: ids[1], vendorItemId: ids[2], linkConflict: triples.size !== 1 || triples.has('invalid'),
      grade: grades.size === 1 ? [...grades][0] : null, gradeConflict: grades.size > 1,
      amount: amounts.size === 1 ? [...amounts][0] : null, amountConflict: amounts.size > 1, amountKind: 'coupon_display',
      disabled: marked(n => n.hasAttribute('disabled') || n.getAttribute('aria-disabled') === 'true' || /(^|[\s_-])disabled($|[\s_-])/i.test(cls(n))),
      hidden, soldOut: marked(n => /sold-?out|(^|[\s_-])oos($|[\s_-])/i.test(cls(n)) || ((!n.children || !n.children.length) && /^(일시\s*)?품절$/.test(clean(visibleText(n))))),
      option: option ? clean(visibleText(option)) || null : null });
  }

  const sold = firstVisible(scopeRoot, P.soldOut) || firstVisible(doc, P.soldOut);
  if (sold && /품절|판매\s*(종료|중지)|재고\s*없/.test(clean(visibleText(sold)))) { out.soldOut = true; out.evidence.soldOut = 'sold_out_marker'; }
  else {
    const buy = firstVisible(scopeRoot, P.buyable);
    if (buy && !(buy.hasAttribute && buy.hasAttribute('disabled'))) { out.soldOut = false; out.evidence.soldOut = 'enabled_buy_button'; }
  }
  return out;
}

const result = (status, reason, row) => row ? { status, row, ...(reason ? { reason } : {}) } : { status, reason };

const GRADE_TEXT = /^[([]?\s*(반품|중고)\s*[-‐‑–—·/:]?\s*(미개봉|최상|상|중|하)\s*[)\]]?$/;
/** '반품-중', '반품 – 중', '(반품/중)' → '반품 - 중'; anything else → null. */
export function normalizeGrade(value) {
  const m = typeof value === 'string' ? GRADE_TEXT.exec(value.replace(/\s+/g, ' ').trim()) : null;
  return m ? `${m[1]} - ${m[2]}` : null;
}

/** Unique visible, enabled, in-stock old-table row whose own link IDs and grade match exactly.
 *  Returns { offer } or { reason }. The amount is a coupon display price: evidence only, never a stored price. */
export function verifyDisplayOffer(product, o) {
  if ((product?.sourceKey ?? 'returns') !== 'returns') return { reason: 'not_returns' };
  if (!Array.isArray(o?.offerRows) || !o.offerRows.length) return { reason: 'no_offer_rows' };
  const registered = (product.conditionLabels || []).map(normalizeGrade).filter(Boolean);
  const expected = normalizeGrade(product.usedGrade) ?? (new Set(registered).size === 1 ? registered[0] : null);
  if (!expected) return { reason: 'grade_unknown' };
  const ids = [product.productId, product.itemId, product.vendorItemId].map(String);
  const matches = o.offerRows.filter(r => r && [r.productId, r.itemId, r.vendorItemId].every((v, i) => v === ids[i]) && normalizeGrade(r.grade) === expected);
  if (!matches.length) return { reason: 'offer_row_not_found' };
  if (matches.length > 1) return { reason: 'offer_row_duplicate' };
  const r = matches[0];
  if (r.linkConflict || r.gradeConflict || r.amountConflict) return { reason: 'offer_row_ambiguous' };
  if (r.hidden !== false) return { reason: 'offer_row_hidden' };
  if (r.disabled !== false) return { reason: 'offer_row_disabled' };
  if (r.soldOut !== false) return { reason: 'offer_row_sold_out' };
  if (r.amountKind !== 'coupon_display' || !Number.isSafeInteger(r.amount) || r.amount <= 0) return { reason: 'offer_amount_missing' };
  return { offer: { amount: r.amount, kind: 'coupon_display', grade: expected, checkedAt: o.observedAt } };
}

/** Pure decision. status: confirmed | changed | unknown | mismatch | unavailable | blocked. */
export function evaluateObservation(product, observation, now = new Date()) {
  let canonical, source;
  try { canonical = sourceOption(product); source = market(product); }
  catch (error) { return result('mismatch', 'invalid_source:' + error.message); }
  const o = observation;
  if (!o || typeof o !== 'object' || o.schema !== OBSERVATION_SCHEMA) return result('unknown', 'invalid_observation');
  const nowMs = now instanceof Date ? now.getTime() : NaN;
  const at = typeof o.observedAt === 'string' ? Date.parse(o.observedAt) : NaN;
  if (!Number.isFinite(nowMs)) return result('unknown', 'invalid_now');
  if (!Number.isFinite(at)) return result('unknown', 'missing_observed_at');
  if (at > nowMs + MAX_CLOCK_SKEW_MS) return result('unknown', 'future_observation');
  if (nowMs - at > MAX_OBSERVATION_AGE_MS) return result('unknown', 'stale_observation');
  if (product.observedAt != null && !(at > Date.parse(product.observedAt))) return result('unknown', 'not_newer_than_row');
  if (o.blocked === true) return result('blocked', o.blockReason || 'blocked');

  const want = new URL(canonical);
  let page;
  try { page = new URL(o.url); } catch { return result('mismatch', 'page_url_invalid'); }
  if (page.protocol !== 'https:' || page.hostname !== HOST || page.port || page.pathname !== want.pathname) return result('mismatch', 'page_url_not_registered_product');
  const ids = { productId: String(product.productId), itemId: String(product.itemId), vendorItemId: String(product.vendorItemId) };
  for (const [key, value] of Object.entries(ids)) {
    if (o[key] !== value) return result('mismatch', key + '_mismatch');
    if (o.pageIds && o.pageIds[key] != null && String(o.pageIds[key]) !== value) return result('mismatch', 'page_' + key + '_mismatch');
  }
  if (o.pageIds?.conflict) return result('mismatch', 'page_ids_conflict');
  if (o.notFound === true) return result('unavailable', 'not_found');

  const usedPage = o.mode === 'used_detail' || o.usedGrade != null;
  if (source !== 'returns' && usedPage) return result('mismatch', 'condition_mismatch');
  const registeredGrades = (product.conditionLabels || []).map(normalizeGrade).filter(Boolean);
  const gradeVerified = source === 'returns' && o.mode === 'used_detail' && o.usedGrade != null && registeredGrades.includes(o.usedGrade);
  if (source === 'returns' && o.usedGrade != null && registeredGrades.length && !registeredGrades.includes(o.usedGrade))
    return result('mismatch', 'grade_not_registered');
  // Page-level sold out skips offer evidence too.
  const display = o.soldOut === true ? {} : verifyDisplayOffer(product, o);
  // 'offer_verified' is local-only: no row, so listed/lowest/original prices, history and observedAt stay untouched.
  const finish = res => !display.offer ? res
    : res.status === 'unknown' ? { status: 'offer_verified', displayOffer: display.offer, reason: 'price:' + res.reason }
    : (res.status === 'confirmed' || res.status === 'changed') ? { ...res, displayOffer: display.offer } : res;
  if (want.searchParams.get('landingType') === 'USED_DETAIL' && o.mode !== 'used_detail') return finish(result('unknown', 'return_offer_not_shown'));

  if (o.soldOut === true) {
    return result('unavailable', 'sold_out', { ...product, soldOut: true, soldOutObservedAt: o.observedAt });
  }

  const evidence = {};
  const candidate = {};
  const listed = o.mode === 'used_detail' ? null : price(o.listedPrice);
  if (listed != null) { candidate.listedPrice = listed; evidence.listedPrice = o.evidence?.listedPrice || 'observation'; }
  const original = o.mode === 'used_detail' ? null : price(o.listedOriginalPrice);
  if (original != null) { candidate.listedOriginalPrice = original; evidence.listedOriginalPrice = o.evidence?.listedOriginalPrice || 'observation'; }
  else if (price(o.strikethroughPrice) != null && o.strikethroughPrice === product.listedOriginalPrice) {
    candidate.listedOriginalPrice = o.strikethroughPrice; evidence.listedOriginalPrice = 'strikethrough_reconfirm';
  }
  if (source === 'returns') {
    const minimum = price(o.usedLowestPrice), offer = gradeVerified ? price(o.returnOfferPrice) : null;
    if (minimum != null && o.evidence?.usedLowestPrice === 'explicit_return_minimum') { candidate.usedLowestPrice = minimum; evidence.usedLowestPrice = 'explicit_return_minimum'; }
    else if (offer != null && offer === product.usedLowestPrice) { candidate.usedLowestPrice = offer; evidence.usedLowestPrice = 'exact_return_offer_equals_prior_minimum'; }
    else if (offer != null && o.displayedOfferCount === 1) { candidate.usedLowestPrice = offer; evidence.usedLowestPrice = 'only_return_offer'; }
  } else if (price(o.usedLowestPrice) != null) return result('mismatch', 'condition_mismatch');

  // A formerly known price that this page did not directly re-prove blocks the whole update.
  for (const field of PRICE_FIELDS) {
    if (known(product[field]) && !(field in candidate)) return finish(result('unknown', field + '_not_reconfirmed'));
  }
  if (!Object.keys(candidate).length) return finish(result('unknown', 'no_price_evidence'));
  const changes = PRICE_FIELDS.filter(f => f in candidate && candidate[f] !== product[f]);
  const row = { ...product, ...candidate, observedAt: o.observedAt,
    verification: { method: 'visible_product_page', observedAt: o.observedAt, fields: evidence } };
  if (Number.isInteger(o.listedDiscountPercent) && o.mode !== 'used_detail' && evidence.listedPrice && evidence.listedOriginalPrice) row.listedDiscountPercent = o.listedDiscountPercent;
  else if (changes.includes('listedPrice') || changes.includes('listedOriginalPrice')) row.listedDiscountPercent = null; // old percent is provably stale
  if (source === 'returns' && Number.isInteger(o.displayedOfferCount) && o.evidence?.displayedOfferCount) row.displayedOfferCount = o.displayedOfferCount;
  if (o.soldOut === false) row.soldOut = false;
  return finish(result(changes.length ? 'changed' : 'confirmed', changes.length ? 'changed:' + changes.join(',') : undefined, row));
}
