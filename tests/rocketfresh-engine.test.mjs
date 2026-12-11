// Pure rule tests for the Rocket Fresh engine (no DOM, no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as fresh from '../src/engine/rocketfresh.mjs';

// Observed official badge (same allowed range as NAS fresh-validation officialFreshBadge).
const CDN = 'https://image.coupangcdn.com/image/coupang/rds/logo/xhdpi/logo_fresh_medium.png';
const gateFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rp-fresh-gate-')), 'rocketfresh-gate.json');

test('contract constants', () => {
  assert.equal(fresh.SOURCE_KEY, 'rocketfresh');
  assert.equal(fresh.SOURCE_URL, 'https://www.coupang.com/np/categories/393760');
  assert.equal(fresh.DATA_KIND, 'rocketfresh_v1');
  assert.equal(fresh.MAX_PAGES_PER_RUN, 2);
  assert.equal(fresh.COOLDOWN_MS, 24 * 3600 * 1000);
  assert.ok(fresh.MIN_REQUEST_INTERVAL_MS >= fresh.MIN_REQUEST_INTERVAL_FLOOR_MS);
  for (const name of ['initialize', 'step', 'close', 'checkpoint', 'requestStop', 'readGate', 'cooldownStatus', 'recordBlock', 'waitForTurn', 'extractFreshCards', 'classifyCards'])
    assert.equal(typeof fresh[name], 'function', name);
});

test('product URL must be the exact https www option URL with itemId and vendorItemId', () => {
  assert.deepEqual(fresh.parseProductUrl('https://www.coupang.com/vp/products/123?itemId=45&vendorItemId=67&sourceType=CATEGORY&categoryId=393760'),
    { productId: '123', itemId: '45', vendorItemId: '67', adLink: false, originalUrl: 'https://www.coupang.com/vp/products/123?itemId=45&vendorItemId=67' });
  for (const bad of ['http://www.coupang.com/vp/products/123?itemId=45&vendorItemId=67', 'https://m.coupang.com/vp/products/123?itemId=45&vendorItemId=67',
    'https://www.coupang.com/vp/products/123?itemId=45', 'https://www.coupang.com/vp/products/12a?itemId=45&vendorItemId=67', 'https://www.coupang.com/vp/products/123/x?itemId=45&vendorItemId=67',
    'https://www.coupang.com/vp/products/123?itemId=45&itemId=46&vendorItemId=67', 'https://www.coupang.com:8443/vp/products/123?itemId=45&vendorItemId=67', 'https://www.coupang.com.evil.example/vp/products/1?itemId=1&vendorItemId=1', 'not a url'])
    assert.equal(fresh.parseProductUrl(bad), null, bad);
  assert.equal(fresh.parseProductUrl('https://www.coupang.com/vp/products/1?itemId=2&vendorItemId=3&sourceType=srp_product_ads').adLink, true);
});

test('fresh badge must be the official rds logo URL accepted by the NAS', () => {
  for (const good of [CDN, 'https://t.coupangcdn.com/image/coupang/rds/logo/mdpi/logo_fresh_medium.png', 'https://thumbnail.coupangcdn.com/image/coupang/rds/logo/hdpi/logo_fresh_medium.png',
    'https://thumbnail12.coupangcdn.com/image/coupang/rds/logo/xxhdpi/logo_fresh_medium.png', 'https://static.coupangcdn.com/image/coupang/rds/logo/xhdpi/logo_fresh_medium.png'])
    assert.equal(fresh.isFreshBadgeUrl(good), true, good);
  for (const bad of [CDN.replace('https', 'http'), CDN + '?v=1', CDN + '#x', CDN + '?', CDN.replace('xhdpi', 'ldpi'), CDN.replace('xhdpi/', ''), CDN.replace('/rds/', '/rds2/'),
    'https://image6.coupangcdn.com/image/coupang/rds/logo/xhdpi/logo_fresh_medium.png', 'https://image6.coupangcdn.com/image/delivery_badge/default/pc/logo_fresh_medium.png',
    'https://image10.coupangcdn.com/image/cmm/icon/logo_fresh_medium.png', 'https://img.coupangcdn.com/image/coupang/rds/logo/xhdpi/logo_fresh_medium.png',
    CDN.replace('image.coupangcdn.com', 'image.coupangcdn.com:443'), CDN.replace('https://', 'https://u@'), CDN.replace('logo_fresh_medium', 'logo_rocket_medium'),
    CDN + '.jpg', CDN.replace('logo_fresh_medium', 'logo_fresh_medium@2x'), 'https://image.coupangcdn.com/image/coupang/rds/logo/xhdpi/../xhdpi/logo_fresh_medium.png',
    'https://image.coupangcdn.com.evil.example/image/coupang/rds/logo/xhdpi/logo_fresh_medium.png', 'https://evil.example/image/coupang/rds/logo/xhdpi/logo_fresh_medium.png', '', null])
    assert.equal(fresh.isFreshBadgeUrl(bad), false, String(bad));
});

test('next link must be the same category, the next page number and no narrowing filters', () => {
  assert.equal(fresh.validNextPageUrl('/np/categories/393760?page=2', 1), 'https://www.coupang.com/np/categories/393760?page=2');
  assert.equal(fresh.validNextPageUrl('https://www.coupang.com/np/categories/393760?listSize=60&brand=&page=3&sorter=bestAsc&channel=user&component=393660', 2) !== null, true);
  for (const [href, current] of [['/np/categories/393760?page=3', 1], ['/np/categories/393761?page=2', 1], ['/np/categories/393760?page=2&brand=77', 1], ['/np/categories/393760?page=2&q=x', 1],
    ['/np/categories/393760?page=2#top', 1], ['https://evil.example/np/categories/393760?page=2', 1], ['http://www.coupang.com/np/categories/393760?page=2', 1], ['/np/categories/393760', 0],
    ['/np/categories/393760?page=2&page=2', 1], ['javascript:;', 1], ['/np/categories/393760?page=101', 100]])
    assert.equal(fresh.validNextPageUrl(href, current), null, href);
});

test('prices are strict positive whole-won values', () => {
  assert.equal(fresh.money('20,610'), 20610); assert.equal(fresh.money('8980원'), 8980); assert.equal(fresh.money(' 1,000 원 '), 1000);
  for (const bad of ['0', '9,900원~', '100g당 1,030원', '1,00', '', null, '12.5', '-100', '100,000,000']) assert.equal(fresh.money(bad), null, String(bad));
});

const baseCard = over => ({ visible: true, hrefs: ['https://www.coupang.com/vp/products/1?itemId=2&vendorItemId=3&rank=1'], title: '친환경 시금치 300g', imageUrl: 'https://thumbnail6.coupangcdn.com/a.jpg',
  badges: [{ src: CDN, alt: '로켓프레시', visible: true, loaded: true, inTitle: false, inBadgeArea: true }], badgeTexts: [],
  prices: [{ role: 'sale', text: '3,980', visible: true, context: 'ordinary' }, { role: 'base', text: '4,500', visible: true, context: 'ordinary' }, { role: 'unit', text: '(100g당 1,327원)', visible: true, context: 'unit' }],
  discountText: '11%', adMarked: false, soldOutMarked: false, wowOnly: false, ...over });

test('classification separates ordinary/list prices and rejects ineligible cards with a reason', () => {
  const { row } = fresh.classifyCard(baseCard(), { observedAt: '2026-12-11T00:00:00.000Z', pageNumber: 1 });
  assert.equal(row.listedPrice, 3980); assert.equal(row.listedOriginalPrice, 4500); assert.equal(row.listedDiscountPercent, 11);
  assert.equal(row.priceBasis, 'listed'); assert.equal(row.usedLowestPrice, null); assert.deepEqual(row.deliveryTypes, ['로켓프레시']);
  assert.equal(row.originalUrl, 'https://www.coupang.com/vp/products/1?itemId=2&vendorItemId=3');
  assert.deepEqual(row.freshEvidence, { kind: 'delivery-badge', source: 'image', label: '로켓프레시', badgeUrl: CDN, priceKind: 'ordinary' });
  assert.equal(fresh.validRow(row), true);
  const base = baseCard();
  const reason = over => fresh.classifyCard(baseCard(over), {}).reason;
  assert.equal(reason({ visible: false }), 'hidden');
  assert.equal(reason({ hrefs: [] }), 'no_product_link');
  assert.equal(reason({ adMarked: true }), 'ad');
  assert.equal(reason({ soldOutMarked: true }), 'sold_out');
  assert.equal(reason({ wowOnly: true }), 'wow_only');
  assert.equal(reason({ badges: [{ ...base.badges[0], visible: false }] }), 'not_fresh');
  assert.equal(reason({ badges: [{ ...base.badges[0], loaded: false }] }), 'not_fresh');
  assert.equal(reason({ badges: [{ ...base.badges[0], inTitle: true }] }), 'not_fresh');
  assert.equal(reason({ badges: [{ ...base.badges[0], src: 'https://image6.coupangcdn.com/x/logo_rocket_large.png' }] }), 'not_fresh_rocket');
  assert.equal(reason({ prices: [{ role: 'sale', text: '3,500', visible: true, context: 'wow' }] }), 'wow_or_coupon_price_only');
  assert.equal(reason({ prices: [{ role: 'sale', text: '3,500', visible: true, context: 'coupon' }] }), 'wow_or_coupon_price_only');
  assert.equal(reason({ prices: [{ role: 'sale', text: '3,500', visible: true, context: 'unit' }] }), 'missing_price');
  assert.equal(reason({ prices: [{ role: 'sale', text: '3,500', visible: false, context: 'ordinary' }] }), 'missing_price');
  assert.equal(reason({ prices: [{ role: 'sale', text: '3,500', visible: true, context: 'ordinary' }, { role: 'sale', text: '3,600', visible: true, context: 'ordinary' }] }), 'ambiguous_price');
  assert.equal(reason({ title: '  ' }), 'missing_title');
  const cheaperBase = fresh.classifyCard(baseCard({ prices: [{ role: 'sale', text: '3,980', visible: true, context: 'ordinary' }, { role: 'base', text: '3,980', visible: true, context: 'ordinary' }] }), {}).row;
  assert.equal(cheaperBase.listedOriginalPrice, null); assert.equal(cheaperBase.listedDiscountPercent, null);
  assert.equal(fresh.validRow({ ...row, originalUrl: row.originalUrl + '&x=1' }), false);
  assert.equal(fresh.validRow({ ...row, listedPrice: 0 }), false);
  assert.equal(fresh.validRow({ ...row, freshEvidence: { ...row.freshEvidence, badgeUrl: 'https://evil.example/logo_fresh_medium.png' } }), false);
});

test('Retry-After parsing and idempotent cooldown that only extends', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  assert.equal(fresh.parseRetryAfter('120', now), 120000);
  assert.equal(fresh.parseRetryAfter('Fri, 11 Dec 2026 02:00:00 GMT', now), 2 * 3600 * 1000);
  assert.ok(Number.isNaN(fresh.parseRetryAfter('soon', now)));
  assert.equal(fresh.parseRetryAfter(null, now), null);
  const file = gateFile();
  assert.equal(fresh.recordBlock(file, { status: 429, retryAfter: '60' }, now).until, '2026-12-12T00:00:00.000Z', 'short Retry-After still waits 24h');
  assert.equal(fresh.recordBlock(file, { status: 429, retryAfter: String(72 * 3600) }, now).until, '2026-12-14T00:00:00.000Z');
  assert.equal(fresh.recordBlock(file, { status: 403 }, now).until, '2026-12-14T00:00:00.000Z', 'never shortened');
  const year = fresh.recordBlock(file, { status: 429, retryAfter: String(365 * 86400) }, now);
  assert.equal(year.until, new Date(now + 365 * 86400 * 1000).toISOString(), '365 days honoured exactly');
  assert.equal(year.manual, false);
  const status = fresh.cooldownStatus(file, now);
  assert.equal(status.active, true); assert.equal(status.reason, 'http_429');
  assert.equal(fresh.cooldownStatus(file, now + 364 * 86400 * 1000).active, true);
  assert.equal(fresh.cooldownStatus(file, now + 366 * 86400 * 1000).active, false);
  const dated = gateFile();
  assert.equal(fresh.recordBlock(dated, { status: 429, retryAfter: 'Sat, 11 Dec 2027 00:00:00 GMT' }, now).until, '2027-12-11T00:00:00.000Z');
});

test('huge or unreadable Retry-After fails closed into a manual hold instead of a shorter cooldown', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  for (const value of [String(800 * 86400), '99999999999999999999', 'soon', '-5', '1.5e9', 'Sat, 11 Dec 9999 00:00:00 GMT']) {
    const file = gateFile();
    const result = fresh.recordBlock(file, { status: 429, retryAfter: value }, now);
    assert.equal(result.manual, true, value); assert.equal(result.until, null, value);
    const status = fresh.cooldownStatus(file, now + 10 * 365 * 86400 * 1000);
    assert.equal(status.active, true, value); assert.equal(status.manual, true);
    fresh.recordBlock(file, { status: 403 }, now);
    assert.equal(fresh.cooldownStatus(file, now + 10 * 365 * 86400 * 1000).manual, true, 'a later short block never lifts the manual hold');
    fresh.clearCooldown(file);
    assert.equal(fresh.cooldownStatus(file, now).active, false);
  }
});

test('shared request gate enforces the minimum interval floor and refuses during cooldown', async () => {
  const file = gateFile();
  const clock = { t: Date.parse('2026-12-11T00:00:00Z'), sleeps: [], now: () => clock.t, async sleep(ms) { clock.sleeps.push(ms); clock.t += ms; } };
  await fresh.waitForTurn(file, { minIntervalMs: 1000, clock });
  await fresh.waitForTurn(file, { minIntervalMs: 1000, clock });
  assert.deepEqual(clock.sleeps, [fresh.MIN_REQUEST_INTERVAL_FLOOR_MS], 'configured value below the floor is raised to 10s');
  fresh.recordBlock(file, { status: 401 }, clock.t);
  await assert.rejects(fresh.waitForTurn(file, { clock }), e => e.code === fresh.COOLDOWN_ERROR && !!e.until);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(fresh.waitForTurn(gateFile(), { signal: controller.signal, clock }), e => e.code === fresh.STOPPED_ERROR);
  const abortable = new AbortController();
  const waiting = fresh.sleepFor(60000, abortable.signal);
  abortable.abort();
  await assert.rejects(waiting, e => e.code === fresh.STOPPED_ERROR);
});

test('in-page reader is self-contained (survives toString serialization)', () => {
  const source = fresh.extractFreshCards.toString();
  assert.match(source, /^function extractFreshCards\(/);
  assert.equal(typeof new Function(`return (${source})`)(), 'function');
  assert.doesNotMatch(source, /fetch\(|XMLHttpRequest|sendBeacon|navigator\.|\.click\(|location\s*=|\.submit\(/);
});

test('engine and adapter sources avoid network APIs, CDP and stealth/proxy tooling', () => {
  const root = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..', 'src');
  const engine = fs.readFileSync(path.join(root, 'engine', 'rocketfresh.mjs'), 'utf8');
  const adapter = fs.readFileSync(path.join(root, 'fresh-browser.mjs'), 'utf8');
  for (const source of [engine, adapter]) {
    assert.doesNotMatch(source, /\bfetch\(|XMLHttpRequest|node:https?|debugger\.attach|Network\.enable|setUserAgent|userAgent\s*[:=]|setProxy|stealth|registered-browser|electron-browser/);
  }
  assert.doesNotMatch(engine, /from 'electron'/);
});
