import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runRegisteredCheck, fetchCatalogue, catalogueOptions, safeSourceUrl, navigationVerdict, selectOptions, loadLedger,
  cooldownFor, registeredStatus, buildRow, AccessError, CATALOGUE_URL, CHECK_KIND, MARKET_URLS, EXPORT_FOLDER, MARKETS,
  uploadGate, displayOffer, checkTime, inspectScript, runInPage,
} from '../src/registered-stage.mjs';
import { gzipSync } from 'node:zlib';
import vm from 'node:vm';
import { ServerSync } from '../src/sync.mjs';
import { decodeUpload } from '../runner/desktop-uploads.mjs';
import { validateBatch } from '../runner/database.mjs';

const BASE = Date.UTC(2026, 0, 5, 3, 0, 0);
const COLLECTED = '2026-01-04T00:00:00.000Z';
const productUrl = (p, i, v) => `https://www.coupang.com/vp/products/${p}?itemId=${i}&vendorItemId=${v}`;

function option(market, n, extra = {}) {
  const p = String(1000 + n), i = String(2000 + n), v = String(3000 + n);
  return { ...(market === 'returns' ? {} : { sourceKey: market }), id: (market === 'returns' ? [p, i, v] : [market, p, i, v]).join(':'),
    order: n, productId: p, itemId: i, vendorItemId: v, title: `${market} 상품 ${n}`, imageUrl: `https://thumbnail.coupangcdn.com/${n}.jpg`,
    originalUrl: productUrl(p, i, v), affiliateUrl: `https://link.coupang.com/a/partner${n}`,
    listedPrice: 10000 + n, listedOriginalPrice: 20000, listedDiscountPercent: 50, observedAt: COLLECTED, categories: [`${market}-카테고리`],
    ...(market === 'goldbox' ? { soldPercent: 40, remainingTimeDisplay: '02:00:00', promotionEndAtEstimated: '2026-01-04T02:00:00.000Z', deliveryTypes: ['rocket'] } : {}),
    ...(market === 'returns' ? { usedLowestPrice: 9000 + n, displayedOfferCount: 3, conditionLabels: ['반품 - 최상'] } : {}),
    ...(market === 'specials' ? { remainingPercentDisplay: '90% 남음', reviewCount: 120 } : {}),
    ...extra };
}
function fixtureCatalogue() {
  const block = (market, count, start) => ({ sourceUrl: MARKET_URLS[market], complete: true, collectedAt: COLLECTED, count,
    categories: [`${market}-카테고리`], categoryCount: 1, products: Array.from({ length: count }, (_, k) => option(market, start + k)) });
  const returns = block('returns', 6, 0);
  return { ...returns, goldbox: { sourceKey: 'goldbox', ...block('goldbox', 4, 100) }, specials: { sourceKey: 'specials', ...block('specials', 3, 200) },
    catalogueRevision: 'returns-1.goldbox-2.specials-3' };
}
// Stand-in for the agreed src/registered-price.mjs API.
const price = {
  sourceOption: product => product.originalUrl ?? null,
  inspectDocument: () => ({ note: 'serialized in the page' }),
  evaluateObservation(product, observation, now) {
    if (observation.status) return { status: observation.status, reason: 'fixture', displayOffer: observation.displayOffer };
    const evidence = Object.fromEntries(Object.keys(observation.fields || observation.prices).map(key => [key, { text: 'fixture' }]));
    const row = { productId: product.productId, itemId: product.itemId, vendorItemId: product.vendorItemId, ...observation.prices,
      observedAt: observation.observedAt ?? new Date(now.getTime() - 500).toISOString(), verification: { fields: { ...evidence, unrelated: {} } } };
    const same = Object.entries(observation.prices).every(([key, value]) => product[key] === value);
    return { status: same ? 'confirmed' : 'changed', row };
  },
};
const allPrices = product => ({ listedPrice: product.listedPrice, listedOriginalPrice: product.listedOriginalPrice,
  listedDiscountPercent: product.listedDiscountPercent, ...(product.usedLowestPrice ? { usedLowestPrice: product.usedLowestPrice } : {}) });

function harness({ catalogue = fixtureCatalogue(), script = () => null, fetchStatus = 200, stopAfter = Infinity } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-registered-'));
  const env = { root, profile: path.join(root, 'profile'), outputDir: path.join(root, 'exports'), clock: BASE, opened: [], fetches: [], closed: 0, logs: [] };
  fs.mkdirSync(env.profile, { recursive: true });
  const byId = new Map([catalogue, catalogue.goldbox, catalogue.specials].flatMap(block => block.products.map(p => [p.productId, p])));
  env.fetchImpl = async (url, init) => {
    env.fetches.push({ url, init });
    if (fetchStatus !== 200) return new Response('', { status: fetchStatus, headers: { 'Retry-After': '7200' } });
    return new Response(JSON.stringify(catalogue), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  env.options = (extra = {}) => ({
    profile: env.profile, outputDir: env.outputDir, price, fetchImpl: env.fetchImpl,
    now: () => env.clock, sleep: async ms => { env.clock += ms; }, log: message => env.logs.push(message),
    shouldStop: () => env.opened.length >= stopAfter,
    openInspector: () => ({
      inspect: async (url, { productId }) => {
        env.opened.push({ url, at: env.clock, productId });
        env.clock += 1500; // page load time
        const product = byId.get(productId);
        return script(product, env) ?? { httpStatus: 200, observation: { prices: allPrices(product) } };
      },
      close: () => { env.closed++; },
    }),
    ...extra,
  });
  env.cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return env;
}
const batches = env => {
  const dir = path.join(env.outputDir, EXPORT_FOLDER);
  if (!fs.existsSync(dir)) return [];
  return MARKETS.filter(market => fs.existsSync(path.join(dir, market))).flatMap(market => fs.readdirSync(path.join(dir, market)).map(file => JSON.parse(fs.readFileSync(path.join(dir, market, file), 'utf8'))));
};

test('catalogue records need the strict published ID and market; affiliate links are never opened', () => {
  const catalogue = fixtureCatalogue();
  catalogue.products.push({ ...option('returns', 50), id: 'goldbox:1050:2050:3050' });              // wrong id format
  catalogue.goldbox.products.push({ ...option('goldbox', 51), sourceKey: 'specials' });                // wrong market
  catalogue.specials.products.push({ ...option('specials', 52), vendorItemId: '' });                   // missing option id
  catalogue.specials.products.push(option('specials', 200));                                           // duplicate
  const parsed = catalogueOptions(catalogue);
  assert.equal(parsed.options.length, 13);
  assert.equal(parsed.rejected, 4);
  assert.equal(parsed.options[6].key, 'goldbox:1100:2100:3100');
  const product = option('returns', 1);
  assert.equal(safeSourceUrl(product.originalUrl, product), product.originalUrl);
  assert.equal(safeSourceUrl(product.affiliateUrl, product), null);
  assert.equal(safeSourceUrl('http://www.coupang.com/vp/products/1001', product), null);
  assert.equal(safeSourceUrl('https://www.coupang.com/vp/products/9999', product), null);
  assert.equal(safeSourceUrl('https://www.coupang.com/vp/products/1001?lptag=AF123', product), null);
  assert.equal(safeSourceUrl('https://www.coupang.com/vp/products/1001?vendorItemId=1', product), null);
  assert.equal(safeSourceUrl('https://evil.example/vp/products/1001', product), null);
  assert.equal(safeSourceUrl(productUrl(1001, 2001, 3001), { ...product, affiliateUrl: productUrl(1001, 2001, 3001) + '&x=1', originalUrl: 'other' }), productUrl(1001, 2001, 3001));
  assert.equal(navigationVerdict(productUrl(1001, 2, 3), '1001'), 'allow');
  assert.equal(navigationVerdict('https://www.coupang.com/vp/products/77', '1001'), 'other_product');
  assert.equal(navigationVerdict('https://login.coupang.com/login/login.pang', '1001'), 'blocked');
  assert.equal(navigationVerdict('https://link.coupang.com/a/abc', '1001'), 'blocked');
});

test('catalogue GET is the fixed public URL without credentials, with redirect, size and status limits', async () => {
  let seen;
  const ok = async (url, init) => { seen = { url, init }; return Response.json({ products: [] }); };
  await fetchCatalogue({ fetchImpl: ok });
  assert.equal(seen.url, CATALOGUE_URL);
  assert.equal(seen.init.method, 'GET'); assert.equal(seen.init.redirect, 'error'); assert.equal(seen.init.credentials, 'omit');
  assert.ok(seen.init.signal instanceof AbortSignal);
  assert.equal(Object.keys(seen.init.headers).some(name => /authorization|token|cookie/i.test(name)), false);
  let called = false;
  await assert.rejects(fetchCatalogue({ url: 'https://example.org/catalogue.php', fetchImpl: () => { called = true; } }), /허용되지 않은/);
  assert.equal(called, false);
  await assert.rejects(fetchCatalogue({ maxBytes: 10, fetchImpl: async () => new Response('x'.repeat(100)) }), /크기/);
  await assert.rejects(fetchCatalogue({ maxBytes: 10, fetchImpl: async () => new Response(new ReadableStream({ start(c) { for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(4)); c.close(); } })) }), /크기/);
  await assert.rejects(fetchCatalogue({ fetchImpl: async () => new Response('', { status: 429, headers: { 'Retry-After': '60' } }) }),
    error => error instanceof AccessError && error.status === 429 && error.retryAfter === '60');
  await assert.rejects(fetchCatalogue({ fetchImpl: async () => new Response('not json') }));
});

test('one round: at most 8 options, >=3 s apart, per-market rotation, separate local partial batches', async () => {
  const env = harness({ script: (product) => {
    if (product.productId === '1001') return { httpStatus: 200, observation: { prices: { ...allPrices(product), listedPrice: 8000, listedDiscountPercent: 60 } } };
    if (product.productId === '1100') return { httpStatus: 200, observation: { prices: { listedPrice: product.listedPrice } } }; // other positive prices not re-verified
    if (product.productId === '1200') return { httpStatus: 200, observation: { status: 'unavailable' } };
    if (product.productId === '1101') throw new Error('load failed');
    return null;
  } });
  try {
    // Something already in the normal market folder must stay as it is.
    fs.mkdirSync(path.join(env.outputDir, 'returns'), { recursive: true });
    fs.writeFileSync(path.join(env.outputDir, 'returns', 'latest.json'), '{"keep":true}');
    const summary = await runRegisteredCheck(env.options());
    assert.equal(env.fetches.length, 1);
    assert.equal(env.opened.length, 8);
    for (let k = 1; k < env.opened.length; k++) assert.ok(env.opened[k].at - env.opened[k - 1].at >= 3000 + 1500);
    assert.ok(env.opened.every(entry => entry.url.startsWith('https://www.coupang.com/vp/products/') && !entry.url.includes('link.coupang')));
    assert.deepEqual(env.opened.map(entry => entry.productId), ['1000', '1100', '1200', '1001', '1101', '1201', '1002', '1102']);
    assert.equal(env.closed, 1);
    assert.deepEqual({ checked: summary.checked, changed: summary.changed, confirmed: summary.confirmed, skipped: summary.skipped, errors: summary.errors, queued: summary.queued },
      { checked: 8, changed: 1, confirmed: 4, skipped: 2, errors: 1, queued: 0 });
    assert.deepEqual(summary.reasons, { unverified_price: 1, unavailable: 1, load_error: 1 });
    assert.equal(fs.readFileSync(path.join(env.outputDir, 'returns', 'latest.json'), 'utf8'), '{"keep":true}');
    assert.equal(fs.existsSync(path.join(env.outputDir, 'returns', 'latest-complete.json')), false);
    const saved = batches(env);
    assert.deepEqual(saved.map(batch => [batch.sourceKey, batch.productCount]).sort(), [['goldbox', 1], ['returns', 3], ['specials', 1]]);
    const returns = saved.find(batch => batch.sourceKey === 'returns');
    assert.equal(returns.checkKind, CHECK_KIND);
    assert.equal(returns.collectionComplete, false); assert.equal(returns.status, 'partial');
    assert.equal(returns.sourceUrl, MARKET_URLS.returns);
    assert.equal(returns.productCount, returns.products.length);
    const changed = returns.products.find(row => row.productId === '1001');
    const before = option('returns', 1);
    assert.equal(changed.listedPrice, 8000); assert.equal(changed.listedDiscountPercent, 60);
    for (const key of ['title', 'imageUrl', 'originalUrl', 'usedLowestPrice', 'displayedOfferCount', 'conditionLabels', 'order', 'listedOriginalPrice'])
      assert.deepEqual(changed[key], before[key], key);
    assert.deepEqual(changed.categories, before.categories); assert.deepEqual(changed.sections, before.categories);
    assert.equal(changed.affiliateUrl, undefined); assert.equal(changed.id, undefined);
    assert.equal(changed.firstObservedAt, COLLECTED);
    assert.equal(changed.priceCheck.kind, CHECK_KIND); assert.equal(changed.priceCheck.status, 'changed');
    assert.equal(changed.priceCheck.previousListedPrice, 10001);
    assert.equal(changed.observedAt, changed.priceCheck.checkedAt);
    assert.equal(changed.priceCheck.previousObservedAt, COLLECTED);
    assert.deepEqual(changed.priceCheck.fields, ['listedPrice', 'listedOriginalPrice', 'listedDiscountPercent', 'usedLowestPrice']);
    assert.equal(changed.verification, undefined);
    assert.ok(Date.parse(changed.observedAt) > Date.parse(COLLECTED));
    // The evaluator's own check time (500 ms before the end of the page check) is used, not the end of local processing.
    assert.equal(Date.parse(changed.observedAt) % 1000, 500);
    const goldbox = saved.find(batch => batch.sourceKey === 'goldbox').products[0];
    assert.equal(goldbox.productId, '1102'); // 1100 (unverified) and 1101 (error) are not in the batch
    assert.equal(goldbox.remainingTimeDisplay, '02:00:00'); assert.equal(goldbox.soldPercent, 40); assert.equal(goldbox.sourceKey, 'goldbox');
    assert.equal(saved.find(batch => batch.sourceKey === 'specials').products[0].productId, '1201');
    // If a batch were ever misrouted to the general list receiver, it is refused there; its structure still
    // satisfies the MariaDB batch contract (count, timestamps, unique option keys) for a dedicated receiver.
    const sync = new ServerSync({ profile: env.profile, now: (() => { let n = 1; return () => n++; })(),
      getServer: () => ({ serverUrl: 'https://example.org/', token: 'x'.repeat(40), agent: 'home-pc' }) });
    for (const batch of saved) {
      // Without the advertised capability the normal outbox refuses it, so it stays local.
      assert.throws(() => sync.enqueue(batch.sourceKey, batch));
      assert.equal(sync.pending().length, 0);
      const raw = gzipSync(JSON.stringify({ agent: 'home-pc', source: batch.sourceKey, data: batch }));
      assert.throws(() => decodeUpload(raw), /Invalid desktop run/);
      assert.equal(validateBatch(batch.sourceKey, batch).complete, false);
    }
    assert.equal(new Set(saved.map(batch => batch.finishedAt)).size, saved.length);
    const status = registeredStatus(env.profile, env.clock);
    assert.equal(status.cooldown, null); assert.equal(status.lastRun.checked, 8);
    assert.ok(env.logs.some(message => message.includes('확인 8')));
  } finally { env.cleanup(); }
});

test('later rounds take the oldest attempts first across markets; failures are not retried ahead of others', async () => {
  const env = harness({ script: product => product.productId === '1000' ? { httpStatus: 200, observation: { status: 'unknown' } } : null });
  try {
    await runRegisteredCheck(env.options());
    const first = env.opened.map(entry => entry.productId);
    env.opened.length = 0;
    await runRegisteredCheck(env.options());
    const second = env.opened.map(entry => entry.productId);
    assert.equal(second.length, 8);
    // The 5 never-attempted options first (interleaved across markets), then the 3 oldest attempts of round 1,
    // including the one that failed, which is not retried ahead of anything older.
    assert.deepEqual(second.slice(0, 5).sort(), ['1003', '1004', '1005', '1103', '1202']);
    assert.deepEqual(second.slice(5), first.slice(0, 3));
    env.opened.length = 0;
    await runRegisteredCheck(env.options());
    const third = env.opened.map(entry => entry.productId);
    assert.deepEqual(third, [...first.slice(3), ...second.slice(0, 3)]);
    const ledger = loadLedger(env.profile);
    assert.equal(ledger.marketCursor, 0);
    assert.equal(Object.keys(ledger.entries).length, 13);
    // Ledger shrinks with the catalogue (bounded state).
    const smaller = fixtureCatalogue(); smaller.products = smaller.products.slice(0, 2);
    const env2 = { ...env };
    await runRegisteredCheck({ ...env.options(), fetchImpl: async () => Response.json(smaller) });
    assert.equal(Object.keys(loadLedger(env2.profile).entries).length, 9);
  } finally { env.cleanup(); }
});

test('selection rotates markets and honours ledger order', () => {
  const parsed = catalogueOptions(fixtureCatalogue());
  const ledger = { entries: { 'returns:1000:2000:3000': { a: 5 }, 'returns:1001:2001:3001': { a: 1 } }, marketCursor: 1 };
  const { selected, nextCursor } = selectOptions(parsed.options, ledger, 4);
  assert.deepEqual(selected.map(item => item.product.productId), ['1100', '1200', '1002', '1101']);
  assert.equal(nextCursor, 2);
});

test('403/challenge stops the round, keeps accepted rows and blocks every later round without network', async () => {
  const env = harness({ script: (product) => product.productId === '1200' ? { httpStatus: 403 } : null });
  try {
    const summary = await runRegisteredCheck(env.options());
    assert.equal(env.opened.length, 3);
    assert.equal(summary.blocked, true);
    assert.ok(Date.parse(summary.cooldownUntil) >= BASE + 23 * 3600000);
    assert.equal(batches(env).length, 2); // returns + goldbox rows observed before the block are kept
    const fetches = env.fetches.length;
    const again = await runRegisteredCheck(env.options({ trigger: 'auto' }));
    assert.equal(env.fetches.length, fetches); assert.equal(env.opened.length, 3);
    assert.equal(again.reasons.cooldown, 1);
    assert.ok(registeredStatus(env.profile, env.clock).cooldown);
  } finally { env.cleanup(); }
  const challenge = harness({ script: () => ({ httpStatus: 200, observation: { status: 'blocked' } }) });
  try {
    const summary = await runRegisteredCheck(challenge.options());
    assert.equal(challenge.opened.length, 1); assert.equal(summary.blocked, true);
    assert.equal(batches(challenge).length, 0);
  } finally { challenge.cleanup(); }
  const redirect = harness({ script: () => ({ blockedNavigation: { verdict: 'blocked' } }) });
  try {
    assert.equal((await runRegisteredCheck(redirect.options())).blocked, true);
    assert.equal(redirect.opened.length, 1);
  } finally { redirect.cleanup(); }
  const catalogueLimited = harness({ fetchStatus: 429 });
  try {
    const summary = await runRegisteredCheck(catalogueLimited.options());
    assert.equal(summary.blocked, true); assert.equal(catalogueLimited.opened.length, 0);
    assert.equal(Date.parse(summary.cooldownUntil), BASE + 7200000);
  } finally { catalogueLimited.cleanup(); }
  assert.equal(cooldownFor(429, '10', 0), 3600000);
  assert.equal(cooldownFor(429, 'Thu, 01 Jan 1970 05:00:00 GMT', 0), 5 * 3600000);
  assert.equal(cooldownFor(403, null, 0), 24 * 3600000);
});

test('upload gate: only with uploads on, a token, a configured server and the advertised capability', () => {
  const ok = { uploadEnabled: true, token: 'x'.repeat(40), configured: true, capabilities: [CHECK_KIND] };
  assert.equal(uploadGate(ok), true);
  for (const change of [{ uploadEnabled: false }, { uploadEnabled: undefined }, { token: '' }, { token: 'short' }, { token: 'x'.repeat(30) + ' y' },
    { configured: false }, { capabilities: undefined }, { capabilities: [] }, { capabilities: ['something_else'] }])
    assert.equal(uploadGate({ ...ok, ...change }), false, JSON.stringify(change));
});

test('offer_verified is recorded locally only; sourceOption errors and non-2xx pages never change prices', async () => {
  const env = harness({ script: (product) => {
    if (product.productId === '1000') return { httpStatus: 200, observation: { status: 'offer_verified', displayOffer: { amount: 7900, kind: 'coupon_display', grade: '최상', checkedAt: '2026-01-05T03:00:01.000Z' } } };
    if (product.productId === '1100') return { httpStatus: 503, observation: { prices: { ...allPrices(product), listedPrice: 1 } } };
    if (product.productId === '1200') return { httpStatus: 404, observation: { prices: { ...allPrices(product), listedPrice: 1 } } };
    if (product.productId === '1001') return { httpStatus: 200, observation: { status: 'offer_verified', displayOffer: { amount: -1, kind: 'coupon_display' } } };
    return null;
  } });
  try {
    const throwing = { ...price, sourceOption: product => { if (product.productId === '1101') throw new Error('bad'); return product.originalUrl; } };
    const summary = await runRegisteredCheck(env.options({ price: throwing }));
    assert.equal(summary.offerVerified, 1);
    assert.deepEqual(summary.offers, [{ key: 'returns:1000:2000:3000', market: 'returns', amount: 7900, kind: 'coupon_display', grade: '최상', checkedAt: '2026-01-05T03:00:01.000Z' }]);
    assert.equal(summary.reasons.http_error, 2);
    assert.equal(summary.reasons.no_source, 1);
    assert.equal(summary.reasons.invalid_offer, 1);
    assert.equal(summary.selected, 8);
    assert.equal(env.opened.length, 7); // the throwing option is skipped individually, the round continues
    const rows = batches(env).flatMap(batch => batch.products);
    assert.deepEqual(rows.map(row => row.productId).sort(), ['1002', '1102', '1201']);
    assert.equal(rows.some(row => 'displayOffer' in row), false);
    const ledger = loadLedger(env.profile);
    assert.equal(ledger.entries['returns:1000:2000:3000'].s, 'offer_verified');
    assert.equal(ledger.entries['returns:1000:2000:3000'].o.amount, 7900);
    assert.equal(ledger.entries['returns:1000:2000:3000'].c, undefined);
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.outputDir, EXPORT_FOLDER, 'last-run.json'), 'utf8')).offerVerified, 1);
  } finally { env.cleanup(); }
  assert.equal(displayOffer({ amount: 1, kind: 'other', checkedAt: '2026-01-01T00:00:00Z' }), null);
  assert.equal(checkTime({ observedAt: '2020-01-01T00:00:00Z' }, BASE, BASE + 2000), null);
  assert.equal(checkTime({}, BASE, BASE + 2000), null);
  assert.equal(checkTime({ observedAt: new Date(BASE + 1000).toISOString() }, BASE, BASE + 2000), new Date(BASE + 1000).toISOString());
});

test('stop request ends the round early and still saves accepted observations; uploads only through the given gate', async () => {
  const env = harness({ stopAfter: 2 });
  try {
    const queued = [];
    const summary = await runRegisteredCheck(env.options({ upload: (market, batch) => queued.push([market, batch.runId]) }));
    assert.equal(summary.cancelled, true);
    assert.equal(env.opened.length, 2);
    assert.equal(summary.queued, 2);
    assert.deepEqual(queued.map(([market]) => market).sort(), ['goldbox', 'returns']);
    assert.equal(batches(env).length, 2);
  } finally { env.cleanup(); }
});

test('rows: changed IDs or unverified existing prices are rejected, failed checks never yield a row', () => {
  const product = option('returns', 1);
  assert.equal(buildRow(product, { status: 'changed', row: { productId: '9', listedPrice: 1 } }, 'returns', 'x').reason, 'id_mismatch');
  assert.equal(buildRow(product, { status: 'changed', row: { listedPrice: 5000 } }, 'returns', 'x').reason, 'unverified_price');
  assert.equal(buildRow(product, { status: 'changed', row: { ...allPrices(product), listedPrice: -1 } }, 'returns', 'x').reason, 'unverified_price');
  assert.equal(buildRow(product, { status: 'confirmed' }, 'returns', 'x').reason, 'no_row');
  assert.equal(buildRow(product, { status: 'confirmed', row: allPrices(product) }, 'returns', '2026-01-05T00:00:00.000Z').reason, 'unverified_price');
  const prices=allPrices(product), fields=Object.fromEntries(Object.keys(prices).map(k=>[k,'visible_label']));
  const verified={status:'confirmed',row:{...prices,verification:{fields}}};
  assert.equal(buildRow(product,verified,'returns',{from:BASE,to:BASE}).reason,'unverified_time');
  const ok = buildRow(product, verified, 'returns', new Date(BASE + 600000).toISOString());
  assert.equal(ok.changed, false); assert.equal(ok.row.priceCheck.status, 'confirmed');
  // With per-field evidence, a positive price missing from the evidence is not accepted.
  const partialEvidence = { status: 'confirmed', row: { ...allPrices(product), verification: { fields: { listedPrice: {} } } } };
  assert.equal(buildRow(product, partialEvidence, 'returns', 'x').reason, 'unverified_price');
});

test('works end to end with the real registered-price.mjs decision (goldbox option, page observation)', async () => {
  const real = await import('../src/registered-price.mjs');
  const env = harness({ script: (product, state) => ({ httpStatus: 200, observation: {
    schema: real.OBSERVATION_SCHEMA, observedAt: new Date(state.clock - 200).toISOString(), url: real.sourceOption(product),
    productId: product.productId, itemId: product.itemId, vendorItemId: product.vendorItemId, pageIds: null, mode: null,
    soldOut: false, blocked: false, notFound: false, usedGrade: null, conditionLabels: [],
    listedPrice: product.productId === '1100' ? 9000 : product.listedPrice, listedOriginalPrice: product.listedOriginalPrice,
    listedDiscountPercent: product.productId === '1100' ? 55 : product.listedDiscountPercent,
    usedLowestPrice: null, returnOfferPrice: null, strikethroughPrice: null, displayedOfferCount: null, offerRows: [], evidence: {}, skipped: [] } }) });
  try {
    const catalogue = fixtureCatalogue();
    catalogue.products = []; catalogue.specials.products = [];
    const summary = await runRegisteredCheck(env.options({ price: real, catalogueOverride: catalogue }));
    assert.equal(summary.checked, 4); assert.equal(summary.changed, 1); assert.equal(summary.confirmed, 3);
    const [batch] = batches(env);
    const row = batch.products.find(item => item.productId === '1100');
    const before = option('goldbox', 100);
    assert.equal(row.listedPrice, 9000); assert.equal(row.listedDiscountPercent, 55); assert.equal(row.listedOriginalPrice, 20000);
    for (const key of ['title', 'imageUrl', 'originalUrl', 'soldPercent', 'remainingTimeDisplay', 'promotionEndAtEstimated', 'deliveryTypes', 'sourceKey'])
      assert.deepEqual(row[key], before[key], key);
    assert.deepEqual(row.priceCheck.fields, ['listedPrice', 'listedOriginalPrice']);
    assert.equal(row.verification, undefined);
    assert.equal(row.observedAt, new Date(env.opened[0].at + 1500 - 200).toISOString());
  } finally { env.cleanup(); }
});

test('row shape: every non-price field of the public row is carried unchanged (no legacy publish path involved)', async () => {
  const env = harness({ script: product => product.productId === '1100'
    ? { httpStatus: 200, observation: { prices: { ...allPrices(product), listedPrice: 7777 } } } : null });
  try {
    await runRegisteredCheck(env.options());
    const published = new Map(Object.values({ r: fixtureCatalogue(), g: fixtureCatalogue().goldbox, s: fixtureCatalogue().specials })
      .flatMap(block => block.products).map(product => [product.productId, product]));
    const rows = batches(env).flatMap(batch => batch.products);
    assert.ok(rows.length >= 5);
    const priceOrProof = new Set(['listedPrice', 'listedOriginalPrice', 'listedDiscountPercent', 'usedLowestPrice', 'observedAt', 'priceCheck', 'sections', 'firstObservedAt']);
    for (const row of rows) {
      const before = published.get(row.productId);
      for (const [key, value] of Object.entries(before)) {
        if (['id', 'affiliateUrl'].includes(key) || priceOrProof.has(key)) continue;
        assert.deepEqual(row[key], value, `${row.productId}.${key}`);
      }
      assert.deepEqual(Object.keys(row).filter(key => !(key in before) && !priceOrProof.has(key)), []);
    }
    assert.equal(rows.find(row => row.productId === '1100').listedPrice, 7777);
  } finally { env.cleanup(); }
});

// Regression: the real inspectDocument(arg) has arity 1 and must still run inside the page, never in Node.
test('the real inspectDocument runs serialized in an isolated page context (VM with a synthetic document, no Node globals)', async () => {
  const real = await import('../src/registered-price.mjs');
  const scripts = [];
  const pageDocument = { title: 'synthetic', location: { href: productUrl(1100, 2100, 3100) },
    querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, body: null, documentElement: null };
  const webContents = { executeJavaScript: async (code, userGesture) => {
    scripts.push(code); assert.equal(userGesture, false);
    return vm.runInNewContext(code, { document: pageDocument, location: pageDocument.location, URL, URLSearchParams }, { timeout: 2000 });
  } };
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(real.inspectDocument.length, 1);
  const observation = await runInPage(webContents, real.inspectDocument);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0], `(${real.inspectDocument.toString()})()`);
  assert.equal(inspectScript(real.inspectDocument), scripts[0]);
  assert.equal(observation.schema, real.OBSERVATION_SCHEMA);
  assert.deepEqual([observation.productId, observation.itemId, observation.vendorItemId], ['1100', '2100', '3100']);
  assert.equal(observation.listedPrice, null); // nothing on the synthetic page → no price, therefore no row
  const evaluation = real.evaluateObservation(option('goldbox', 100), observation, new Date(Date.parse(observation.observedAt) + 1000));
  assert.equal(evaluation.status, 'unknown'); assert.equal(evaluation.row, undefined);
  // Results that are too large or never arrive are refused.
  await assert.rejects(runInPage({ executeJavaScript: async () => ({ big: 'x'.repeat(300 * 1024) }) }, real.inspectDocument), /result_too_large/);
  await assert.rejects(runInPage({ executeJavaScript: () => new Promise(() => {}) }, real.inspectDocument, { timeoutMs: 20 }), /inspect timeout/);
  // The Electron inspector only reaches the page through runInPage and registers session listeners once.
  const browserSource = fs.readFileSync(new URL('../src/registered-browser.mjs', import.meta.url), 'utf8');
  assert.match(browserSource, /runInPage\(wc, inspectDocument/);
  assert.doesNotMatch(browserSource, /inspectDocument\(wc\)|inspectDocument\.length/);
  assert.match(browserSource, /if \(sessionReady\) return sessionReady;/);
  assert.equal(browserSource.match(/on\('will-download'/g).length, 1);
});