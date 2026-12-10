import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceOption, inspectDocument, evaluateObservation, normalizeGrade, OBSERVATION_SCHEMA } from '../src/registered-price.mjs';

// ---- Minimal offline DOM (descendant selectors, tag/.class/#id/[attr]/[attr="v"]/[attr*="v"]) ----
class El {
  constructor(tag, attrs, nodes) {
    this.tag = tag; this.attrs = attrs; this.nodes = nodes; this.parentElement = null;
    this.children = nodes.filter(n => n instanceof El);
    for (const child of this.children) child.parentElement = this;
  }
  get nodeType() { return 1; }
  get childNodes() { return this.nodes.map(n => typeof n === 'string' ? { nodeType: 3, textContent: n } : n); }
  get tagName() { return this.tag.toUpperCase(); }
  get className() { return this.attrs.class || ''; }
  get textContent() { return this.nodes.map(n => typeof n === 'string' ? n : n.textContent).join(''); }
  getAttribute(name) { return this.attrs[name] ?? null; }
  hasAttribute(name) { return Object.hasOwn(this.attrs, name); }
  descendants() { return this.children.flatMap(c => [c, ...c.descendants()]); }
  matches(selector) { return selector.split(',').some(s => matchComplex(this, s.trim().split(/\s+/))); }
  querySelectorAll(selector) { return this.descendants().filter(n => n.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}
function matchCompound(el, part) {
  if (part === '*') return true;
  const tokens = part.match(/^[a-z][a-z0-9]*|\.[\w-]+|#[\w-]+|\[[\w-]+(?:[*^]?="[^"]*")?\]/gi) || [];
  if (tokens.join('') !== part) throw Error('unsupported selector ' + part);
  return tokens.every(t => {
    if (t[0] === '.') return el.className.split(/\s+/).includes(t.slice(1));
    if (t[0] === '#') return el.attrs.id === t.slice(1);
    if (t[0] === '[') {
      const [, name, op, value] = /^\[([\w-]+)(?:([*^]?)="([^"]*)")?\]$/.exec(t);
      const v = el.getAttribute(name);
      if (value === undefined) return v !== null;
      return v !== null && (op === '*' ? v.includes(value) : op === '^' ? v.startsWith(value) : v === value);
    }
    return el.tag === t.toLowerCase();
  });
}
function matchComplex(el, parts) {
  if (!matchCompound(el, parts.at(-1))) return false;
  let rest = parts.slice(0, -1);
  for (let a = el.parentElement; a && rest.length; a = a.parentElement) if (matchCompound(a, rest.at(-1))) rest = rest.slice(0, -1);
  return !rest.length;
}
const h = (spec, attrs = {}, ...nodes) => {
  const [tag, ...classes] = spec.split('.');
  return new El(tag, classes.length ? { ...attrs, class: classes.join(' ') } : attrs, nodes);
};
const page = (url, body, title = '쿠팡!') => {
  const html = h('html', {}, h('body', {}, ...body));
  return { title, location: { href: url }, querySelectorAll: s => [html, ...html.descendants()].filter(n => n.matches(s)),
    querySelector(s) { return this.querySelectorAll(s)[0] || null; } };
};

// ---- Fixtures ----
const T0 = '2026-12-03T00:00:00.000Z', OBS = '2026-12-03T01:00:00.000Z', NOW = new Date('2026-12-03T01:05:00.000Z');
const URL1 = 'https://www.coupang.com/vp/products/111?itemId=222&vendorItemId=333';
const base = (extra = {}) => ({ id: '111:222:333', productId: '111', itemId: '222', vendorItemId: '333', title: '삼성 청소기 BLP-OE383K',
  imageUrl: 'https://thumbnail6.coupangcdn.com/a.jpg', originalUrl: URL1, affiliateUrl: URL1, categories: ['가전'], order: 4,
  listedPrice: 8000, listedOriginalPrice: 10000, listedDiscountPercent: 20, usedLowestPrice: 6100,
  conditionLabels: ['새 상품', '반품 - 최상', '반품 - 중'], displayedOfferCount: 3, observedAt: T0, firstObservedAt: T0, ...extra });

// Old ordinary layout: semantic sale/origin classes, plus coupon, WOW and installment pitfalls.
const normalBody = ({ sale = '8,000', ids = { 'data-product-id': '111', 'data-item-id': '222', 'data-vendor-item-id': '333' }, extra = [] } = {}) => [
  h('div.prod-atf', ids,
    h('h2.prod-buy-header__title', {}, '삼성 청소기 BLP-OE383K'),
    h('div.prod-price-container', {},
      h('div.prod-origin-price', {}, h('span.discount-rate', {}, '20%'), h('del.origin-price', {}, '10,000원')),
      h('div.prod-sale-price', {}, h('span.total-price', {}, h('strong', {}, sale, h('span.price-unit', {}, '원')))),
      h('div.prod-coupon-price', {}, h('span.total-price', {}, h('strong', {}, '5,500원')), h('span', {}, '쿠폰할인가')),
      h('div.prod-wow-price', {}, h('span', {}, '7,200원')),
      h('div', {}, h('span', {}, '와우할인가'), h('span', {}, '7,100원')),
      h('div', {}, h('span', {}, '월 2,000원 (4개월 무이자)'))),
    ...extra,
    h('button.prod-buy-btn', {}, '바로구매')),
  h('div.prod-used-offer-summary', {}, '반품/중고 상품 (3) 최저 6,100원'),
  h('div.recommend', {}, h('span', {}, '다른 판매자 3,000원'))];

// v2 used-detail layout as seen live: unlabelled twc amounts (50,320 may be a coupon result).
const usedBody = (rows = []) => [h('div.used-detail-atf', { 'data-vendor-item-id': '333' },
  h('h2', {}, '삼성 청소기 BLP-OE383K'), h('span.twc-badge', {}, '반품-중'),
  h('div.price-container.price-container-v2', {}, h('div.price-layout-container.price-layout-normal', {},
    h('div.twc-flex', {}, h('span.twc-text-red', {}, '50,320원')),
    h('div.twc-flex', {}, h('span.twc-line-through', {}, '129,000원')),
    h('div.twc-flex', {}, h('span', {}, '12,580원'), h('span', {}, '할인')),
    h('div.twc-flex', {}, h('span', {}, '62,900원')), ...rows)),
  h('button.prod-buy-btn', {}, '바로구매'))];
const USED_URL = URL1 + '&landingType=USED_DETAIL';
const inspect = (url, body, title) => inspectDocument({ document: page(url, body, title), now: OBS });

test('sourceOption keeps only the exact ordinary production option link', () => {
  assert.equal(sourceOption(base({ originalUrl: URL1 + '&sourceType=srp&traceid=x&q=a#review' })), URL1);
  assert.equal(sourceOption(base({ originalUrl: USED_URL })), USED_URL);
  assert.equal(sourceOption({ ...base({ id: 'goldbox:111:222:333' }), sourceKey: 'goldbox' }), URL1);
  const bad = {
    'https://link.coupang.com/a/abc': 'host', 'https://m.coupang.com/vp/products/111?itemId=222&vendorItemId=333': 'host',
    'http://www.coupang.com/vp/products/111?itemId=222&vendorItemId=333': 'host', 'https://www.coupang.com:8443/vp/products/111?itemId=222&vendorItemId=333': 'host',
    'https://user@www.coupang.com/vp/products/111?itemId=222&vendorItemId=333': 'host', 'https://www.coupang.com.evil.kr/vp/products/111?itemId=222&vendorItemId=333': 'host',
    'https://www.coupang.com/vp/products/112?itemId=222&vendorItemId=333': 'path', 'https://www.coupang.com/vp/products/111/x?itemId=222&vendorItemId=333': 'path',
    'https://www.coupang.com/vp/products/111?itemId=222&itemId=222&vendorItemId=333': 'duplicate', 'https://www.coupang.com/vp/products/111?itemId=222&vendorItemId=334': 'vendorItemId',
    'https://www.coupang.com/vp/products/111?itemId=222': 'vendorItemId', 'https://www.coupang.com/vp/products/111?itemId=222&vendorItemId=333&landingType=SDP': 'landingType',
    ' https://www.coupang.com/vp/products/111?itemId=222&vendorItemId=333': 'original URL',
  };
  for (const [originalUrl, why] of Object.entries(bad)) assert.throws(() => sourceOption(base({ originalUrl })), new RegExp(why), originalUrl);
  assert.throws(() => sourceOption({ ...base({ id: 'goldbox:111:222:333', originalUrl: USED_URL }), sourceKey: 'goldbox' }), /landingType/);
  assert.throws(() => sourceOption(base({ vendorItemId: '0333' })), /incomplete/);
  assert.throws(() => sourceOption(base({ id: '111:222:999' })), /row id/);
  assert.throws(() => sourceOption({ ...base(), sourceKey: 'other' }), /sourceKey/);
});

test('inspectDocument is isolated, serialisable and reads only meaningful option-scoped prices', () => {
  const doc = page(URL1 + '&sourceType=x', normalBody());
  const copy = new Function('return (' + inspectDocument.toString() + ')')();
  const o = inspectDocument({ document: doc, now: OBS });
  assert.deepEqual(copy({ document: doc, now: OBS }), o);
  assert.deepEqual(JSON.parse(JSON.stringify(o)), o);
  assert.equal(o.schema, OBSERVATION_SCHEMA);
  assert.deepEqual([o.productId, o.itemId, o.vendorItemId, o.mode], ['111', '222', '333', 'normal']);
  assert.deepEqual(o.pageIds, { productId: '111', itemId: '222', vendorItemId: '333' });
  assert.equal(o.title, '삼성 청소기 BLP-OE383K');
  assert.deepEqual([o.listedPrice, o.listedOriginalPrice, o.listedDiscountPercent], [8000, 10000, 20]);
  assert.deepEqual([o.usedLowestPrice, o.displayedOfferCount, o.soldOut, o.usedGrade], [6100, 3, false, null]);
  const skipped = o.skipped.map(s => s.amount);
  for (const pitfall of [5500, 7200, 7100]) assert.ok(skipped.includes(pitfall), 'skipped ' + pitfall);
  assert.ok(!skipped.includes(3000) && !JSON.stringify(o).includes('3000'), 'other seller outside scope untouched');
  assert.ok(!JSON.stringify(o).includes('2000'), 'installment is not an amount');
});

test('v2 used-detail: unlabelled/coupon amounts are skipped; strikethrough is reconfirm-only', () => {
  const o = inspect(USED_URL, usedBody());
  assert.equal(o.mode, 'used_detail'); assert.equal(o.usedGrade, '반품 - 중');
  assert.deepEqual([o.listedPrice, o.returnOfferPrice, o.usedLowestPrice, o.listedOriginalPrice], [null, null, null, null]);
  assert.equal(o.strikethroughPrice, 129000);
  assert.deepEqual(o.skipped.map(s => [s.amount, s.reason.split(':')[0]]).sort(), [[12580, 'excluded_label'], [50320, 'unlabelled'], [62900, 'unlabelled']]);
  const product = base({ originalUrl: USED_URL, affiliateUrl: USED_URL, listedPrice: 62900, listedOriginalPrice: 129000, usedLowestPrice: 50320 });
  assert.deepEqual(evaluateObservation(product, o, NOW), { status: 'unknown', reason: 'listedPrice_not_reconfirmed' });
  const onlyOriginal = base({ originalUrl: USED_URL, affiliateUrl: USED_URL, listedPrice: null, listedDiscountPercent: null, listedOriginalPrice: 129000, usedLowestPrice: null });
  const r = evaluateObservation(onlyOriginal, o, NOW);
  assert.equal(r.status, 'confirmed'); assert.equal(r.row.verification.fields.listedOriginalPrice, 'strikethrough_reconfirm');
  assert.equal(r.row.usedLowestPrice, null, 'no minimum inferred from a single listing');
  // Strikethrough never creates or replaces a value.
  assert.equal(evaluateObservation({ ...onlyOriginal, listedOriginalPrice: 130000 }, o, NOW).status, 'unknown');
  // USED_DETAIL is no evidence for the new-product price.
  assert.equal(evaluateObservation(base({ listedOriginalPrice: null, usedLowestPrice: null }), inspect(USED_URL, usedBody()), NOW).reason, 'listedPrice_not_reconfirmed');
});

test('exact return offer price: reconfirms an equal prior minimum, refreshes only when it is the only offer', () => {
  const sold = [h('div.twc-flex', {}, h('span', {}, '판매가'), h('span', {}, '51,000원'))];
  const o = inspect(USED_URL, usedBody(sold));
  assert.equal(o.returnOfferPrice, 51000);
  const p = base({ originalUrl: USED_URL, affiliateUrl: USED_URL, listedPrice: null, listedOriginalPrice: null, listedDiscountPercent: null, usedLowestPrice: 51000 });
  const same = evaluateObservation(p, o, NOW);
  assert.equal(same.status, 'confirmed'); assert.equal(same.row.verification.fields.usedLowestPrice, 'exact_return_offer_equals_prior_minimum');
  assert.deepEqual(evaluateObservation({ ...p, usedLowestPrice: 49000 }, o, NOW), { status: 'unknown', reason: 'usedLowestPrice_not_reconfirmed' });
  const single = evaluateObservation({ ...p, usedLowestPrice: 49000 }, { ...o, displayedOfferCount: 1 }, NOW);
  assert.deepEqual([single.status, single.row.usedLowestPrice], ['changed', 51000]);
  assert.equal(evaluateObservation({ ...p, conditionLabels: ['반품 - 최상'] }, o, NOW).reason, 'grade_not_registered');
  assert.equal(evaluateObservation({ ...p, conditionLabels: [], usedLowestPrice: 51000 }, o, NOW).status, 'unknown', 'grade unverifiable');
});

test('confirmed / changed / new-empty rows preserve non-price data and stamp only proven observations', () => {
  const o = inspect(URL1, normalBody());
  const ok = evaluateObservation(base(), o, NOW);
  assert.equal(ok.status, 'confirmed'); assert.equal(ok.row.observedAt, OBS); assert.equal(ok.row.firstObservedAt, T0);
  for (const k of ['imageUrl', 'affiliateUrl', 'categories', 'order', 'title', 'conditionLabels', 'id']) assert.deepEqual(ok.row[k], base()[k]);
  const changed = evaluateObservation(base({ listedPrice: 9000, listedDiscountPercent: 10 }), o, NOW);
  assert.deepEqual([changed.status, changed.reason, changed.row.listedPrice, changed.row.listedDiscountPercent], ['changed', 'changed:listedPrice', 8000, 20]);
  const fresh = evaluateObservation(base({ listedPrice: null, listedOriginalPrice: null, listedDiscountPercent: null, usedLowestPrice: null, displayedOfferCount: null, observedAt: undefined }), o, NOW);
  assert.deepEqual([fresh.status, fresh.row.listedPrice, fresh.row.usedLowestPrice, fresh.row.displayedOfferCount], ['changed', 8000, 6100, 3]);
  const empty = inspect(URL1, [h('div.prod-atf', {}, h('h2', {}, '상품'), h('button.prod-buy-btn', {}, '구매'))]);
  assert.deepEqual(evaluateObservation(base({ listedPrice: null, listedOriginalPrice: null, usedLowestPrice: null }), empty, NOW), { status: 'unknown', reason: 'no_price_evidence' });
  assert.deepEqual(evaluateObservation(base(), empty, NOW), { status: 'unknown', reason: 'listedPrice_not_reconfirmed' });
  // Missing original price is never cleared.
  const noOrigin = inspect(URL1, [h('div.prod-atf', {}, h('div.prod-price-container', {}, h('div.prod-sale-price', {}, h('span.total-price', {}, '8,000원'))))]);
  assert.deepEqual(evaluateObservation(base(), noOrigin, NOW), { status: 'unknown', reason: 'listedOriginalPrice_not_reconfirmed' });
  // Ambiguous semantic values are dropped.
  const two = inspect(URL1, [h('div.prod-atf', {}, h('div.prod-price-container', {}, h('div.prod-sale-price', {}, h('span.total-price', {}, '8,000원')), h('div.prod-sale-price', {}, h('span.total-price', {}, '7,000원'))))]);
  assert.equal(two.listedPrice, null); assert.equal(two.evidence.listedPrice, 'ambiguous');
});

test('timestamps: missing, future, stale and not-newer observations are unknown', () => {
  const o = inspect(URL1, normalBody());
  assert.equal(evaluateObservation(base(), { ...o, observedAt: undefined }, NOW).reason, 'missing_observed_at');
  assert.equal(evaluateObservation(base(), { ...o, observedAt: '2026-12-03T02:00:00Z' }, NOW).reason, 'future_observation');
  assert.equal(evaluateObservation(base(), o, new Date('2026-12-03T03:00:00Z')).reason, 'stale_observation');
  assert.equal(evaluateObservation(base({ observedAt: OBS }), o, NOW).reason, 'not_newer_than_row');
  assert.equal(evaluateObservation(base(), o, new Date('bad')).reason, 'invalid_now');
  assert.equal(evaluateObservation(base(), { ...o, schema: 'x' }, NOW).reason, 'invalid_observation');
});

test('identity: wrong vendor, redirected product, page markers and condition/market mismatches', () => {
  const wrongUrl = inspect('https://www.coupang.com/vp/products/111?itemId=222&vendorItemId=999', normalBody());
  assert.deepEqual(evaluateObservation(base(), wrongUrl, NOW), { status: 'mismatch', reason: 'vendorItemId_mismatch' });
  const marker = inspect(URL1, normalBody({ ids: { 'data-vendor-item-id': '999' } }));
  assert.equal(evaluateObservation(base(), marker, NOW).reason, 'page_vendorItemId_mismatch');
  const redirected = inspect('https://www.coupang.com/vp/products/555?itemId=222&vendorItemId=333', normalBody());
  assert.equal(evaluateObservation(base(), redirected, NOW).status, 'mismatch');
  const conflict = inspect(URL1, normalBody({ extra: [h('span', { 'data-vendor-item-id': '444' }, 'x')] }));
  assert.equal(evaluateObservation(base(), conflict, NOW).reason, 'page_ids_conflict');
  const gold = { ...base({ id: 'goldbox:111:222:333', usedLowestPrice: null }), sourceKey: 'goldbox' };
  assert.equal(evaluateObservation(gold, inspect(URL1, usedBody()), NOW).reason, 'condition_mismatch');
  assert.equal(evaluateObservation(gold, inspect(URL1, normalBody()), NOW).reason, 'condition_mismatch', 'goldbox never takes a return minimum');
  assert.equal(evaluateObservation(base({ originalUrl: 'https://link.coupang.com/a/x' }), inspect(URL1, normalBody()), NOW).status, 'mismatch');
  assert.equal(evaluateObservation(base({ originalUrl: USED_URL }), inspect(URL1, normalBody()), NOW).reason, 'return_offer_not_shown');
});

test('blocked, not-found and sold-out pages never alter prices', () => {
  const denied = inspect(URL1, [h('h1', {}, 'Access Denied')], 'Access Denied');
  assert.deepEqual(evaluateObservation(base(), denied, NOW), { status: 'blocked', reason: 'access_challenge' });
  const login = inspect('https://login.coupang.com/login/login.pang', []);
  assert.deepEqual(evaluateObservation(base(), login, NOW), { status: 'blocked', reason: 'login_required' });
  const captcha = inspect(URL1, [...normalBody(), h('iframe', { src: 'https://x/captcha' })]);
  assert.equal(evaluateObservation(base(), captcha, NOW).status, 'blocked');
  const gone = inspect(URL1, [h('div.prod-not-find', {}, '상품을 찾을 수 없습니다')]);
  assert.deepEqual(evaluateObservation(base(), gone, NOW), { status: 'unavailable', reason: 'not_found' });
  const soldDoc = inspect(URL1, [h('div.prod-atf', {}, h('div.prod-price-container', {}, h('div.prod-sale-price', {}, h('span.total-price', {}, '1,000원'))), h('div.oos-label', {}, '일시품절'))]);
  assert.equal(soldDoc.soldOut, true);
  const sold = evaluateObservation(base(), soldDoc, NOW);
  assert.equal(sold.status, 'unavailable');
  assert.deepEqual([sold.row.listedPrice, sold.row.usedLowestPrice, sold.row.observedAt, sold.row.soldOut, sold.row.soldOutObservedAt], [8000, 6100, T0, true, OBS]);
});

// ---- Old offer table: coupon display price as separate local-only evidence ----
const offerRow = ({ vid = '333', grade = '반품-중', price = '50,320원', spec = 'tr.offer-item', attrs = {}, href, extra = [] } = {}) =>
  h(spec, attrs,
    h('td', {}, h('a', { href: href || `/vp/products/111?itemId=222&vendorItemId=${vid}&landingType=USED_DETAIL` }, '상세보기')),
    h('td', {}, h('span.offer-item-grade', {}, grade)), h('td.offer-item-option', {}, '블랙 / 1개'),
    h('td.offer-item-price', {}, h('div.offer-item-price__price', {}, h('span.prod-coupon-price', {}, price))), ...extra);
const oldBody = (rows, { prices = false } = {}) => prices
  ? [...normalBody({ extra: [h('table', {}, h('tbody', {}, ...rows))] })]
  : [h('div.prod-atf', {}, h('h2.prod-buy-header__title', {}, '삼성 청소기 BLP-OE383K'), h('table', {}, h('tbody', {}, ...rows)), h('button.prod-buy-btn', {}, '바로구매'))];
const standardRows = () => [offerRow({ vid: '999', price: '54,720원' }), offerRow({ grade: '반품 - 미개봉', price: '48,000원' }), offerRow()];
const graded = (extra = {}) => base({ usedGrade: '반품-중', ...extra });

test('normalizeGrade unifies separators and accepts 미개봉', () => {
  assert.equal(normalizeGrade('반품-중'), '반품 - 중');
  assert.equal(normalizeGrade('반품 – 중'), '반품 - 중');
  assert.equal(normalizeGrade('(반품/최상)'), '반품 - 최상');
  assert.equal(normalizeGrade('반품 미개봉'), '반품 - 미개봉');
  assert.equal(normalizeGrade('새 상품'), null);
  assert.equal(normalizeGrade(undefined), null);
});

test('offer table: unique exact ID+grade row yields offer_verified without touching stored prices', () => {
  const o = inspect(URL1, oldBody(standardRows()));
  assert.equal(o.offerRows.length, 3);
  assert.deepEqual(o.offerRows[0], { productId: '111', itemId: '222', vendorItemId: '999', linkConflict: false, grade: '반품 - 중', gradeConflict: false,
    amount: 54720, amountConflict: false, amountKind: 'coupon_display', disabled: false, hidden: false, soldOut: false, option: '블랙 / 1개' });
  assert.deepEqual([o.usedGrade, o.conditionLabels, o.listedPrice, o.usedLowestPrice], [null, [], null, null], 'row grades/coupon never leak into page fields');
  const product = graded();
  const before = JSON.stringify(product);
  const r = evaluateObservation(product, o, NOW);
  assert.deepEqual(r, { status: 'offer_verified', displayOffer: { amount: 50320, kind: 'coupon_display', grade: '반품 - 중', checkedAt: OBS }, reason: 'price:listedPrice_not_reconfirmed' });
  assert.ok(!('row' in r)); assert.equal(JSON.stringify(product), before);
  // Other grade on the same vendor is a different offer.
  assert.equal(evaluateObservation(graded({ usedGrade: '반품 미개봉' }), o, NOW).displayOffer.amount, 48000);
  // Single registered grade is enough; several registered grades without usedGrade are not.
  assert.equal(evaluateObservation(base({ conditionLabels: ['새 상품', '반품-중'] }), o, NOW).displayOffer.amount, 50320);
  assert.deepEqual(evaluateObservation(base(), o, NOW), { status: 'unknown', reason: 'listedPrice_not_reconfirmed' });
  // Other vendor only → not found; goldbox never gets offer evidence.
  assert.equal(evaluateObservation(graded(), inspect(URL1, oldBody([offerRow({ vid: '999', price: '54,720원' })])), NOW).status, 'unknown');
  const gold = { ...graded({ id: 'goldbox:111:222:333', usedLowestPrice: null }), sourceKey: 'goldbox' };
  assert.deepEqual(evaluateObservation(gold, o, NOW), { status: 'unknown', reason: 'listedPrice_not_reconfirmed' });
});

test('offer table: duplicate, disabled, hidden, sold-out, bad link and ambiguous rows are skipped', () => {
  const skip = (rows, reason, product = graded()) => {
    const r = evaluateObservation(product, inspect(URL1, oldBody(rows)), NOW);
    assert.equal(r.status, 'unknown', reason); assert.equal(r.displayOffer, undefined, reason);
  };
  skip([...standardRows(), offerRow({ price: '51,000원' })], 'same vendor + grade duplicate');
  skip([offerRow({ spec: 'tr.offer-item.is-disabled' })], 'disabled class');
  skip([offerRow({ extra: [h('td', {}, h('button', { disabled: '' }, '구매'))] })], 'disabled button');
  skip([offerRow({ attrs: { style: 'display: none' } })], 'hidden');
  skip([offerRow({ attrs: { hidden: '' } })], 'hidden attr');
  skip([offerRow({ extra: [h('td', {}, h('span', {}, '품절'))] })], 'sold out');
  skip([offerRow({ href: 'https://evil.example/vp/products/111?itemId=222&vendorItemId=333' })], 'foreign link');
  skip([offerRow({ extra: [h('td', {}, h('a', { href: '/vp/products/111?itemId=222&vendorItemId=999' }, 'x'))] })], 'two link targets');
  skip([offerRow({ price: '쿠폰 50,320원' })], 'not a strict amount');
  skip([offerRow({ extra: [h('td', {}, h('span', {}, '반품-상'))] })], 'two grades');
  const pageSold = evaluateObservation(graded(), inspect(URL1, [...oldBody([offerRow()]), h('div.oos-label', {}, '품절')]), NOW);
  assert.equal(pageSold.status, 'unavailable'); assert.equal(pageSold.displayOffer, undefined);
});

test('offer evidence rides beside confirmed rows and never enters the row; v2 unlabelled amounts stay skipped', () => {
  const r = evaluateObservation(graded(), inspect(URL1, oldBody(standardRows(), { prices: true })), NOW);
  assert.equal(r.status, 'confirmed'); assert.equal(r.displayOffer.amount, 50320);
  assert.deepEqual([r.row.listedPrice, r.row.usedLowestPrice, r.row.listedOriginalPrice], [8000, 6100, 10000]);
  assert.ok(!JSON.stringify(r.row).includes('50320'));
  const v2 = evaluateObservation(graded({ originalUrl: USED_URL, affiliateUrl: USED_URL }), inspect(USED_URL, usedBody()), NOW);
  assert.deepEqual([v2.status, v2.displayOffer], ['unknown', undefined]);
  // USED_DETAIL link on the old screen: offer evidence is still allowed, prices are not.
  const legacy = evaluateObservation(graded({ originalUrl: USED_URL, affiliateUrl: USED_URL }), inspect(USED_URL, oldBody(standardRows())), NOW);
  assert.deepEqual([legacy.status, legacy.reason, legacy.displayOffer.amount], ['offer_verified', 'price:return_offer_not_shown', 50320]);
});

test('hidden prices and hidden parts of a visible price are not evidence', () => {
  const obs = inspect(URL1, [h('div.prod-atf', {}, h('div.prod-price-container', {},
    h('div.prod-sale-price', {hidden: ''}, h('span.total-price', {}, h('strong', {}, '19,000원'))),
    h('div.prod-sale-price', {}, h('span.total-price', {}, h('strong', {}, h('span', {'aria-hidden':'true'}, '19,000원'), '32,000원')))))]);
  assert.equal(obs.listedPrice, 32000);
});
