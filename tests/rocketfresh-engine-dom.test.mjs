// DOM fixture tests for the Rocket Fresh engine. No network: a tiny HTML parser/DOM below stands in for the page,
// and a fake page object replaces the Electron window. The in-page reader is re-created from its source text
// (as fresh-browser.mjs does) to prove it is self-contained.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as fresh from '../src/engine/rocketfresh.mjs';

// ---------- minimal DOM ----------
const VOID = new Set(['img', 'br', 'input', 'meta', 'link', 'hr', 'source']);
const decode = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const inlineStyle = el => Object.fromEntries(String(el.getAttribute('style') || '').split(';').map(p => p.split(':').map(x => x.trim().toLowerCase())).filter(p => p[0]));
class TextNode { constructor(value, parent) { this.nodeType = 3; this.nodeValue = value; this.parentElement = parent; } get textContent() { return this.nodeValue; } }
class El {
  constructor(tag, attrs, parent, doc) { this.nodeType = 1; this.tagName = tag.toUpperCase(); this.attrs = attrs; this.parentElement = parent; this.childNodes = []; this.doc = doc; }
  get children() { return this.childNodes.filter(n => n.nodeType === 1); }
  getAttribute(name) { return Object.hasOwn(this.attrs, name.toLowerCase()) ? this.attrs[name.toLowerCase()] : null; }
  hasAttribute(name) { return Object.hasOwn(this.attrs, name.toLowerCase()); }
  get hidden() { return this.hasAttribute('hidden'); }
  get textContent() { return this.childNodes.map(n => n.textContent).join(''); }
  resolve(name) { const v = this.getAttribute(name); if (v == null) return ''; try { return new URL(v, this.doc.baseURI).href; } catch { return v; } }
  get href() { return this.resolve('href'); }
  get src() { return this.resolve('src'); }
  get currentSrc() { return this.src; }
  get complete() { return !this.hasAttribute('data-test-loading'); }
  get naturalWidth() { return this.hasAttribute('data-test-broken') || this.hasAttribute('data-test-loading') ? 0 : 40; }
  getBoundingClientRect() { const s = inlineStyle(this); const zero = v => v === '0' || v === '0px'; return { width: zero(s.width) ? 0 : 100, height: zero(s.height) ? 0 : 20 }; }
  matches(selector) { return parseSelector(selector).some(parts => matchComplex(this, parts, parts.length - 1)); }
  closest(selector) { for (let n = this; n; n = n.parentElement) if (n.matches(selector)) return n; return null; }
  querySelectorAll(selector) {
    const list = parseSelector(selector), out = [];
    const walk = node => { for (const child of node.children) { if (list.some(parts => matchComplex(child, parts, parts.length - 1))) out.push(child); walk(child); } };
    walk(this); return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}
function parseSelector(selector) {
  return selector.split(',').map(complex => {
    const parts = [], tokens = complex.trim().match(/\s*>\s*|\s+|(?:[^\s>[]|\[[^\]]*\])+/g);
    for (const token of tokens) {
      if (/^\s*>\s*$/.test(token)) parts.push('>');
      else if (/^\s+$/.test(token)) { if (typeof parts.at(-1) === 'object') parts.push(' '); }
      else {
        if (typeof parts.at(-1) === 'object') parts.push(' ');
        const compound = { tag: null, id: null, classes: [], attrs: [] };
        for (const piece of token.match(/^[a-zA-Z][\w-]*|\*|#[\w-]+|\.[\w-]+|\[[^\]]*\]/g)) {
          if (piece[0] === '#') compound.id = piece.slice(1);
          else if (piece[0] === '.') compound.classes.push(piece.slice(1));
          else if (piece[0] === '[') {
            const m = /^\[\s*([\w-]+)\s*(?:([*^$]?=)\s*"([^"]*)"\s*(i)?)?\s*\]$/.exec(piece);
            compound.attrs.push({ name: m[1], op: m[2] || null, value: m[3], insensitive: !!m[4] });
          } else if (piece !== '*') compound.tag = piece.toUpperCase();
        }
        parts.push(compound);
      }
    }
    while (typeof parts.at(-1) === 'string') parts.pop();
    return parts;
  });
}
function matchCompound(el, c) {
  if (c.tag && el.tagName !== c.tag) return false;
  if (c.id && el.getAttribute('id') !== c.id) return false;
  const classes = String(el.getAttribute('class') || '').split(/\s+/);
  if (c.classes.some(cls => !classes.includes(cls))) return false;
  return c.attrs.every(a => {
    let v = el.getAttribute(a.name); if (v == null) return false; if (!a.op) return true;
    let w = a.value; if (a.insensitive) { v = v.toLowerCase(); w = w.toLowerCase(); }
    return a.op === '=' ? v === w : a.op === '*=' ? v.includes(w) : a.op === '^=' ? v.startsWith(w) : v.endsWith(w);
  });
}
function matchComplex(el, parts, i) {
  if (!matchCompound(el, parts[i])) return false;
  if (i === 0) return true;
  if (parts[i - 1] === '>') return !!el.parentElement && matchComplex(el.parentElement, parts, i - 2);
  for (let p = el.parentElement; p; p = p.parentElement) if (matchComplex(p, parts, i - 2)) return true;
  return false;
}
function parseHtml(html, url) {
  const doc = { baseURI: url, URL: url, location: { href: url } };
  const root = new El('#root', {}, null, doc);
  let current = root;
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-zA-Z0-9]+)\s*>|<([a-zA-Z0-9]+)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>|([^<]+)/gi;
  for (const m of html.matchAll(re)) {
    if (m[4] != null) { current.childNodes.push(new TextNode(decode(m[4]), current)); continue; }
    if (m[1]) { const tag = m[1].toUpperCase(); for (let n = current; n && n !== root; n = n.parentElement) if (n.tagName === tag) { current = n.parentElement; break; } continue; }
    if (!m[2]) continue;
    const attrs = {};
    for (const a of (m[3] || '').matchAll(/([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs[a[1].toLowerCase()] = decode(a[2] ?? a[3] ?? a[4] ?? '');
    const el = new El(m[2], attrs, current === root ? null : current, doc);
    current.childNodes.push(el);
    if (!VOID.has(m[2].toLowerCase())) current = el;
  }
  const htmlEl = root.children.find(n => n.tagName === 'HTML');
  htmlEl.parentElement = null;
  Object.assign(doc, {
    documentElement: htmlEl, body: htmlEl.querySelector('body'), title: htmlEl.querySelector('title')?.textContent || '',
    querySelectorAll: s => [htmlEl, ...htmlEl.querySelectorAll(s)].filter((n, i) => i > 0 || n.matches(s)), querySelector: s => doc.querySelectorAll(s)[0] || null,
  });
  return { document: doc, getComputedStyle: el => { const s = inlineStyle(el); return { display: el.hidden ? 'none' : s.display || 'block', visibility: s.visibility || 'visible', opacity: s.opacity || '1' }; } };
}

// ---------- fixtures ----------
const CDN = 'https://image.coupangcdn.com/image/coupang/rds/logo/xhdpi/';
const FRESH_IMG = `<span class="badge rocket"><img src="${CDN}logo_fresh_medium.png" alt="로켓프레시" height="16"></span>`;
const link = (pid, item, vendor, extra = '&sourceType=CATEGORY&categoryId=393760') => `/vp/products/${pid}?itemId=${item}&amp;vendorItemId=${vendor}${extra.replace(/&/g, '&amp;')}`;
const card = ({ pid = 1, item = 11, vendor = 111, href, name = '국산 친환경 대추방울토마토 500g', price = '<em class="sale"><strong class="price-value">20,610</strong>원</em>', badge = FRESH_IMG, extra = '', liAttrs = '' } = {}) => `
  <li class="baby-product renew-badge" ${liAttrs}>
    <a class="baby-product-link" href="${href || link(pid, item, vendor)}">
      <dl class="baby-product-wrap">
        <dt class="image"><img src="https://thumbnail6.coupangcdn.com/thumbnails/remote/230x230ex/image/${pid}.jpg" alt="상품 이미지"></dt>
        <dd class="descriptions"><div class="descriptions-inner">
          <div class="name">${name}</div>
          <div class="price-area"><div class="price-wrap"><div class="price">${price}</div>
            <div class="delivery">${badge}</div></div></div>
          ${extra}
        </div></dd>
      </dl>
    </a>
  </li>`;
const page1Cards = [
  card({ pid: 1001, item: 2001, vendor: 3001, price: '<span class="price-info"><span class="instant-discount-rate">10%</span><del class="base-price">22,900</del></span><em class="sale discount isInstantDiscount"><strong class="price-value">20,610</strong>원</em><span class="unit-price">(100g당 4,122원)</span>' }),
  card({ pid: 1002, item: 2002, vendor: 3002, name: '무항생제 신선한 특란 30구', price: '<em class="sale"><strong class="price-value">8,980</strong>원</em>', badge: `<span class="badge"><img src="${CDN}logo_fresh_medium.png"></span>` }),
  card({ pid: 1003, item: 2003, vendor: 3003, extra: '<span class="ad-badge"><span class="ad-badge-text">광고</span></span>' }),
  card({ pid: 1004, item: 2004, vendor: 3004, badge: `<span class="badge rocket"><img src="${CDN}logo_rocket_large@3x.png" alt="로켓배송"></span>` }),
  card({ pid: 1005, item: 2005, vendor: 3005, name: '로켓프레시 logo_fresh_medium.png 사과', badge: '' }),
  card({ pid: 1006, item: 2006, vendor: 3006, badge: `<span class="badge" style="display:none"><img src="${CDN}logo_fresh_medium.png" alt="로켓프레시"></span>` }),
  card({ pid: 1007, item: 2007, vendor: 3007, badge: '<span class="badge"><img src="https://cdn.example.com/logo_fresh_medium.png" alt="로켓프레시"></span>' }),
  card({ pid: 1008, item: 2008, vendor: 3008, extra: '<div class="out-of-stock">일시품절</div>' }),
  card({ pid: 1009, item: 2009, vendor: 3009, price: '<em class="sale wow-price"><span class="wow-label">와우회원가</span><strong class="price-value">7,900</strong>원</em>' }),
  card({ pid: 1010, item: 2010, vendor: 3010, price: '<em class="coupon-price"><strong class="price-value">6,900</strong>원</em>' }),
  card({ pid: 1011, item: 2011, vendor: 3011, extra: '<span class="benefit">와우회원 전용 상품</span>' }),
  card({ pid: 1012, item: 2012, vendor: 3012, price: '' }),
  card({ pid: 1013, item: 2013, vendor: 3013, price: '<span class="unit-price">(<strong class="price-value">1,030</strong>원)</span>' }),
  card({ pid: 1014, item: 2014, vendor: 3014, liAttrs: 'style="display:none"' }),
  card({ pid: 1015, item: 2015, vendor: 3015, extra: `<a href="${link(1999, 1, 2)}">다른 상품</a>` }),
  card({ pid: 1016, href: '/vp/products/1016?itemId=2016' }),
  card({ pid: 1017, item: 2017, vendor: 3017, price: '<em class="sale"><strong class="price-value">12,500</strong>원</em><em class="sale wow-price"><span>와우할인가</span><strong class="price-value">11,000</strong>원</em>' }),
  card({ pid: 1018, item: 2018, vendor: 3018, badge: `<span class="badge"><img src="${CDN}logo_fresh_medium.png" alt="로켓프레시" data-test-broken></span>` }),
  card({ pid: 1019, item: 2019, vendor: 3019, name: `오이 <img src="${CDN}logo_fresh_medium.png" alt="로켓프레시">`, badge: '' }),
  card({ pid: 1001, item: 2001, vendor: 3001, href: link(1001, 2001, 3001, '&rank=2') }),
  card({ pid: 1021, item: 2021, vendor: 3021, price: '<em class="sale"><strong class="price-value">9,900원~</strong></em>' }),
  card({ pid: 1022, item: 2022, vendor: 3022, href: link(1022, 2022, 3022, '&sourceType=srp_product_ads&clickEventId=abc') }),
  card({ pid: 1023, item: 2023, vendor: 3023, badge: `<span class="badge"><img src="${CDN}logo_fresh_medium.png" alt="로켓프레시" data-test-loading></span>` }),
  card({ pid: 1024, item: 2024, vendor: 3024, badge: '<span class="badge"><img src="https://image6.coupangcdn.com/image/delivery_badge/default/pc/logo_fresh_medium.png" alt="로켓프레시"></span>' }),
  card({ pid: 1025, item: 2025, vendor: 3025, badge: '<span class="badge"><img src="https://image.coupangcdn.com/image/coupang/rds/logo/xhdpi/logo_fresh_medium.png?v=2" alt="로켓프레시"></span>' }),
].join('');
const pageHtml = ({ cards = page1Cards, pagination = '', title = '로켓프레시 - 쿠팡!', extraBody = '', list = true } = {}) => `<!doctype html>
<html><head><title>${title}</title></head><body>
  <section class="recommend-carousel"><ul>${card({ pid: 9001, item: 9002, vendor: 9003 })}</ul></section>
  ${list ? `<ul id="productList" class="baby-product-list">${cards}</ul>` : '<div class="empty">상품이 없습니다</div>'}
  <div class="page-pagination">${pagination}</div>${extraBody}
</body></html>`;
const PAGE2_HREF = 'https://www.coupang.com/np/categories/393760?listSize=60&channel=user&page=2';
const PAGE3_HREF = 'https://www.coupang.com/np/categories/393760?listSize=60&channel=user&page=3';
const pager = (current, next) => `<a class="btn-prev" href="javascript:;">이전</a><a class="selected" href="/np/categories/393760?page=${current}">${current}</a>`
  + `<a href="/np/categories/194176?page=${current + 1}">${current + 1}</a><a href="https://evil.example/np/categories/393760?page=${current + 1}">${current + 1}</a>`
  + `<a href="/np/categories/393760?page=${current + 1}&amp;brand=123">${current + 1}</a>`
  + (next ? `<a href="${next.replace(/&/g, '&amp;')}">${current + 1}</a>` : '');

const runInPageLike = (fn, arg, env) => JSON.parse(JSON.stringify(new Function(`return (${fn.toString()})`)()(JSON.parse(JSON.stringify(arg ?? null)), env)));

// Fake Electron page: serves fixtures by URL, records navigation, never touches the network.
function fakeContext(routes) {
  const state = { gotos: [], pages: [], approved: new Set() };
  const context = { async newPage() {
    let current = '';
    const page = {
      closed: false,
      allowNavigation(url) { state.approved.add(url); },
      async goto(url) {
        assert.ok(url === fresh.SOURCE_URL || state.approved.has(url), `navigation not approved: ${url}`);
        state.gotos.push(url);
        const route = routes[url];
        if (!route) throw new Error(`no fixture for ${url}`);
        current = route.finalUrl || url;
        page.html = route.html || '<html><head><title>x</title></head><body></body></html>';
        return { status: route.status ?? 200, retryAfter: route.retryAfter ?? null, url: current, blocked: null };
      },
      async evaluate(fn, arg) { return runInPageLike(fn, arg, parseHtml(page.html, current)); },
      url: () => current, isClosed: () => page.closed, async close() { page.closed = true; },
    };
    state.pages.push(page); return page;
  } };
  return { context, state };
}
function fakeClock(start = Date.parse('2026-12-11T01:00:00Z')) {
  const clock = { t: start, sleeps: [], now: () => clock.t, async sleep(ms, signal) { if (signal?.aborted) throw Object.assign(new Error('stop'), { code: fresh.STOPPED_ERROR }); clock.sleeps.push(ms); clock.t += ms; } };
  return clock;
}
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rp-fresh-'));
const realFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = () => { throw new Error('network is not allowed in tests'); }; });
test.after(() => { globalThis.fetch = realFetch; });

async function runToEnd(args) {
  const job = await fresh.initialize(args);
  while (job.status === 'running') await fresh.step(job, 1);
  await fresh.close(job, false);
  return { job, data: JSON.parse(fs.readFileSync(args.checkpointFile, 'utf8')) };
}

// ---------- tests ----------
test('extractor reads only visible list cards and classification keeps only eligible Rocket Fresh ordinary prices', () => {
  const snap = runInPageLike(fresh.extractFreshCards, {}, parseHtml(pageHtml({ pagination: pager(1, PAGE2_HREF) }), fresh.SOURCE_URL));
  assert.equal(snap.listFound, true); assert.equal(snap.captcha, false);
  assert.equal(snap.cardCount, 25, 'recommendation carousel cards outside #productList are not read');
  const { products, rejected } = fresh.classifyCards(snap.cards, { observedAt: '2026-12-11T01:00:05.000Z', pageNumber: 1 });
  assert.deepEqual(products.map(p => p.productId), ['1001', '1002', '1017']);
  assert.deepEqual(rejected, { ad: 2, not_fresh_rocket: 1, not_fresh: 8, sold_out: 1, wow_or_coupon_price_only: 2, wow_only: 1, missing_price: 3, hidden: 1, multiple_products: 1, invalid_url: 1, duplicate: 1 });
  const [first, second, third] = products;
  assert.deepEqual(first, {
    sourceKey: 'rocketfresh', productId: '1001', itemId: '2001', vendorItemId: '3001', title: '국산 친환경 대추방울토마토 500g',
    imageUrl: 'https://thumbnail6.coupangcdn.com/thumbnails/remote/230x230ex/image/1001.jpg',
    listedPrice: 20610, listedOriginalPrice: 22900, listedDiscountPercent: 10, priceBasis: 'listed', usedLowestPrice: null,
    originalUrl: 'https://www.coupang.com/vp/products/1001?itemId=2001&vendorItemId=3001', deliveryTypes: ['로켓프레시'],
    deliveryBadgeUrl: `${CDN}logo_fresh_medium.png`,
    freshEvidence: { kind: 'delivery-badge', source: 'image', label: '로켓프레시', badgeUrl: `${CDN}logo_fresh_medium.png`, priceKind: 'ordinary' },
    observedAt: '2026-12-11T01:00:05.000Z', pageNumber: 1, conditionLabels: [], displayedOfferCount: null, remainingStock: null, soldOut: false, sections: [], seenInDom: true,
  });
  assert.equal(second.listedOriginalPrice, null); assert.equal(second.listedDiscountPercent, null);
  assert.equal(second.freshEvidence.label, '로켓프레시', 'empty alt falls back to the fixed label');
  assert.equal(third.listedPrice, 12500, 'ordinary price is kept apart from the WOW price on the same card');
  for (const row of products) assert.equal(fresh.validRow(row), true);
  const next = snap.pagination.map(l => fresh.validNextPageUrl(l.href, 1)).filter(Boolean);
  assert.deepEqual(next, [PAGE2_HREF], 'only the observed same-category next link qualifies');
});

test('strict delivery-badge text evidence is opt-in and tied to the card', () => {
  const html = pageHtml({ cards: card({ pid: 5001, item: 5002, vendor: 5003, badge: '<span class="badge fresh-text">로켓프레시</span>' }) + card({ pid: 5101, item: 5102, vendor: 5103, name: '로켓프레시 상추', badge: '' }) });
  const snap = runInPageLike(fresh.extractFreshCards, {}, parseHtml(html, fresh.SOURCE_URL));
  assert.equal(fresh.classifyCards(snap.cards, { observedAt: 'x', pageNumber: 1 }).products.length, 0);
  const { products, rejected } = fresh.classifyCards(snap.cards, { observedAt: '2026-12-11T01:00:00.000Z', pageNumber: 1, allowTextEvidence: true });
  assert.deepEqual(products.map(p => [p.productId, p.freshEvidence.source, p.freshEvidence.label, p.freshEvidence.badgeUrl]), [['5001', 'text', '로켓프레시', null]]);
  assert.deepEqual(rejected, { not_fresh: 1 }, 'product name text never counts as a badge');
});

test('captcha markers are detected from the page', () => {
  const snap = runInPageLike(fresh.extractFreshCards, {}, parseHtml(pageHtml({ extraBody: '<div class="captcha-wrap"><iframe src="https://www.google.com/recaptcha/api2/anchor"></iframe></div>' }), fresh.SOURCE_URL));
  assert.equal(snap.captcha, true);
  const blocked = runInPageLike(fresh.extractFreshCards, {}, parseHtml(pageHtml({ list: false, title: 'Access Denied' }), fresh.SOURCE_URL));
  assert.equal(blocked.captcha, true); assert.equal(blocked.listFound, false);
});

test('one run reads at most two pages through the observed next link, waits between requests and the next round inherits only the page cursor', async () => {
  const dir = tmpDir(), checkpointFile = path.join(dir, 'rocketfresh.json'), clock = fakeClock();
  const routes = {
    [fresh.SOURCE_URL]: { html: pageHtml({ pagination: pager(1, PAGE2_HREF) }) },
    [PAGE2_HREF]: { html: pageHtml({ cards: card({ pid: 7001, item: 7002, vendor: 7003 }) + card({ pid: 1001, item: 2001, vendor: 3001 }), pagination: pager(2, PAGE3_HREF) }) },
    [PAGE3_HREF]: { html: pageHtml({ cards: card({ pid: 8001, item: 8002, vendor: 8003 }) + card({ pid: 1001, item: 2001, vendor: 3001 }), pagination: pager(3, null) }) },
  };
  const { context, state } = fakeContext(routes);
  const { data } = await runToEnd({ context, config: { sourceUrl: fresh.SOURCE_URL, pauseMs: 3000, maxRunMinutes: 180 }, checkpointFile, runId: 'r1', clock });
  assert.deepEqual(state.gotos, [fresh.SOURCE_URL, PAGE2_HREF]);
  assert.ok(clock.sleeps.includes(fresh.MIN_REQUEST_INTERVAL_MS - 3000), 'second request waits out the 15s minimum interval');
  assert.equal(data.kind, 'rocketfresh_v1'); assert.equal(data.sourceKey, 'rocketfresh'); assert.equal(data.sourceUrl, fresh.SOURCE_URL);
  assert.equal(data.status, 'partial'); assert.equal(data.collectionComplete, false); assert.equal(data.stopReason, 'page_limit');
  assert.deepEqual(data.position, { page: 2, pagesThisRun: 2, pagesVisited: [1, 2], nextUrl: PAGE3_HREF, nextPage: 3, resumedFrom: null });
  assert.deepEqual(data.products.map(p => p.productId), ['1001', '1002', '1017', '7001']);
  assert.equal(data.productCount, 4);
  const repeat = data.products.find(p => p.productId === '1001');
  assert.ok(Date.parse(repeat.observedAt) > Date.parse(repeat.firstObservedAt), 'seen again on page 2 keeps first observation');
  for (const row of data.products) {
    assert.ok(Date.parse(data.startedAt) <= Date.parse(row.observedAt) && Date.parse(row.observedAt) <= Date.parse(data.finishedAt));
    assert.equal(fresh.validRow(row), true);
  }
  assert.equal(state.pages[0].closed, true);
  assert.ok(fresh.readGate(path.join(dir, 'rocketfresh-gate.json')).lastRequestAt);

  clock.t += 60 * 60 * 1000;
  const second = fakeContext(routes);
  const resumed = await runToEnd({ context: second.context, config: { sourceUrl: fresh.SOURCE_URL }, checkpointFile, runId: 'r2', seedFile: checkpointFile, clock });
  assert.deepEqual(second.state.gotos, [PAGE3_HREF], 'next round skips pages 1-2 and opens only the observed next page cursor');
  const next = resumed.data;
  assert.equal(next.runId, 'r2'); assert.equal(next.stopReason, 'no_next_link'); assert.equal(next.status, 'partial'); assert.equal(next.collectionComplete, false);
  assert.deepEqual(next.position, { page: 3, pagesThisRun: 1, pagesVisited: [3], nextUrl: null, nextPage: null, resumedFrom: { page: 2, nextUrl: PAGE3_HREF, runId: 'r1' } });
  assert.ok(Date.parse(next.startedAt) > Date.parse(data.finishedAt), 'new run has its own start time');
  assert.equal(next.actions, 1);
  assert.deepEqual(next.products.map(p => p.productId), ['8001', '1001'], 'no rows carried over from the previous round');
  assert.equal(next.productCount, 2);
  assert.deepEqual(next.rejected, {});
  const previousObservations = new Set(data.products.map(p => `${p.originalUrl}|${p.observedAt}`));
  for (const row of next.products) {
    assert.ok(Date.parse(next.startedAt) <= Date.parse(row.observedAt) && Date.parse(row.observedAt) <= Date.parse(next.finishedAt));
    assert.equal(row.firstObservedAt, row.observedAt, 'first observation is from this run only');
    assert.equal(row.pageNumber, 3);
    assert.equal(previousObservations.has(`${row.originalUrl}|${row.observedAt}`), false, 'no duplicate observation from another run');
  }

  // A finished cursor (no next link) or a stale checkpoint starts again from page 1 with nothing inherited.
  for (const [label, advance] of [['finished cursor', 60 * 60 * 1000], ['stale cursor', 0]]) {
    clock.t += advance;
    if (label === 'stale cursor') {
      const stale = { ...JSON.parse(fs.readFileSync(checkpointFile, 'utf8')) };
      stale.position = { ...stale.position, page: 2, nextUrl: PAGE3_HREF }; stale.updatedAt = new Date(clock.t - fresh.RESUME_MAX_AGE_MS - 1000).toISOString();
      fs.writeFileSync(checkpointFile, JSON.stringify(stale));
    }
    const third = fakeContext(routes);
    const restarted = await runToEnd({ context: third.context, config: {}, checkpointFile, runId: 'r3', seedFile: checkpointFile, clock });
    assert.deepEqual(third.state.gotos, [fresh.SOURCE_URL, PAGE2_HREF], label);
    assert.equal(restarted.data.position.resumedFrom, null, label);
    assert.deepEqual(restarted.data.products.map(p => p.productId), ['1001', '1002', '1017', '7001'], label);
    for (const row of restarted.data.products) assert.ok(Date.parse(row.firstObservedAt) >= Date.parse(restarted.data.startedAt), label);
  }
});

test('429 with Retry-After stops immediately, writes a shared cooldown of at least 24h and is not retried', async () => {
  const dir = tmpDir(), checkpointFile = path.join(dir, 'rocketfresh.json'), clock = fakeClock();
  const { context, state } = fakeContext({ [fresh.SOURCE_URL]: { status: 429, retryAfter: '172800' } });
  const { data } = await runToEnd({ context, config: {}, checkpointFile, runId: 'b1', clock });
  assert.deepEqual(state.gotos, [fresh.SOURCE_URL]);
  assert.equal(data.stopReason, 'blocked_http_429'); assert.equal(data.productCount, 0);
  assert.equal(data.cooldown.until, new Date(clock.t + 172800 * 1000).toISOString());
  const again = fakeContext({ [fresh.SOURCE_URL]: { html: pageHtml() } });
  await assert.rejects(fresh.initialize({ context: again.context, config: {}, checkpointFile, runId: 'b2', clock }), e => e.code === fresh.COOLDOWN_ERROR);
  assert.equal(again.state.gotos.length, 0); assert.equal(again.state.pages.length, 0, 'no browser window during cooldown');
});

test('403 without Retry-After and captcha pages cool down for 24h', async () => {
  for (const [route, reason] of [[{ status: 403 }, 'blocked_http_403'], [{ html: pageHtml({ extraBody: '<div id="captcha-area">보안 문자</div>' }) }, 'blocked_captcha']]) {
    const dir = tmpDir(), checkpointFile = path.join(dir, 'rocketfresh.json'), clock = fakeClock();
    const { context } = fakeContext({ [fresh.SOURCE_URL]: route });
    const { data } = await runToEnd({ context, config: {}, checkpointFile, runId: 'c', clock });
    assert.equal(data.stopReason, reason); assert.equal(data.productCount, 0);
    assert.equal(data.cooldown.until, new Date(clock.t + fresh.COOLDOWN_MS).toISOString());
  }
});

test('stop request during the wait ends the run without another request', async () => {
  const dir = tmpDir(), checkpointFile = path.join(dir, 'rocketfresh.json'), clock = fakeClock();
  const { context, state } = fakeContext({ [fresh.SOURCE_URL]: { html: pageHtml({ pagination: pager(1, PAGE2_HREF) }) } });
  const job = await fresh.initialize({ context, config: {}, checkpointFile, runId: 's', clock });
  fresh.requestStop(job);
  await fresh.step(job, 1); await fresh.close(job, true);
  assert.deepEqual(state.gotos, [fresh.SOURCE_URL]);
  assert.equal(JSON.parse(fs.readFileSync(checkpointFile, 'utf8')).stopReason, 'user_stop');
  // stop file written by the controller works too
  const dir2 = tmpDir(), file2 = path.join(dir2, 'rocketfresh.json');
  const other = fakeContext({ [fresh.SOURCE_URL]: { html: pageHtml({ pagination: pager(1, PAGE2_HREF) }) } });
  const job2 = await fresh.initialize({ context: other.context, config: {}, checkpointFile: file2, runId: 's2', clock });
  fs.writeFileSync(path.join(dir2, 'stop'), 'stop');
  await fresh.step(job2, 1);
  assert.equal(job2.stopReason, 'user_stop'); assert.deepEqual(other.state.gotos, [fresh.SOURCE_URL]);
});

test('redirects away from the list and missing list structure stop the run', async () => {
  const cases = [[{ html: pageHtml(), finalUrl: 'https://login.coupang.com/login/login.pang' }, 'unexpected_navigation'], [{ html: pageHtml({ list: false }) }, 'list_not_found'], [{ status: 500 }, 'listing_http_error']];
  for (const [route, reason] of cases) {
    const dir = tmpDir(), clock = fakeClock();
    const { context } = fakeContext({ [fresh.SOURCE_URL]: route });
    const { data } = await runToEnd({ context, config: {}, checkpointFile: path.join(dir, 'rocketfresh.json'), runId: 'n', clock });
    assert.equal(data.stopReason, reason); assert.equal(data.productCount, 0);
    assert.equal(fresh.cooldownStatus(path.join(dir, 'rocketfresh-gate.json'), clock.t).active, false);
  }
});

test('only the canonical category URL is accepted', async () => {
  await assert.rejects(fresh.initialize({ context: fakeContext({}).context, config: { sourceUrl: 'https://www.coupang.com/np/categories/194176' }, checkpointFile: path.join(tmpDir(), 'x.json') }));
});

test('an absurd Retry-After on the list page becomes a manual hold and blocks later runs', async () => {
  const dir = tmpDir(), checkpointFile = path.join(dir, 'rocketfresh.json'), clock = fakeClock();
  const { context } = fakeContext({ [fresh.SOURCE_URL]: { status: 429, retryAfter: '99999999999' } });
  const { data } = await runToEnd({ context, config: {}, checkpointFile, runId: 'm1', clock });
  assert.equal(data.stopReason, 'blocked_http_429'); assert.equal(data.cooldown.manual, true); assert.equal(data.cooldown.until, null);
  clock.t += 5 * 365 * 86400 * 1000;
  const again = fakeContext({ [fresh.SOURCE_URL]: { html: pageHtml() } });
  await assert.rejects(fresh.initialize({ context: again.context, config: {}, checkpointFile, runId: 'm2', clock }), e => e.code === fresh.COOLDOWN_ERROR && e.manual === true && e.until === null);
  assert.equal(again.state.pages.length, 0);
});
