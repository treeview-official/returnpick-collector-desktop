// Real Collector.registeredStep + real registered-stage.mjs + real registered-price.mjs + real ServerSync outbox.
// Faked: the electron import, registered-browser.mjs (page inspector yields fixture observations), globalThis.fetch
// (catalogue fixture only; any other URL throws), the network half of sync (flush) and the wall clock speed
// (Date.now runs fast so the mandatory 3 s page gaps cost milliseconds). Receipts are set by hand on the real sync.
// Guarantee scope: registeredStep must not complete while a queued price batch has no receipt; what the batches
// contain is covered by registered-stage.test.mjs, the receipt/wait mechanics by sync.test.mjs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';

const stub = code => 'data:text/javascript,' + encodeURIComponent(code);
const STUBS = {
  electron: stub('export const powerSaveBlocker={start:()=>1,isStarted:()=>false,stop(){}};export const safeStorage={isEncryptionAvailable:()=>false};export const BrowserWindow=class{};export const session={};'),
  './registered-browser.mjs': stub('export const createInspector=()=>globalThis.__rpInspector();'),
};
const hook = registerHooks({ resolve: (spec, ctx, next) => STUBS[spec] ? { url: STUBS[spec], shortCircuit: true } : next(spec, ctx) });
const { Collector } = await import('../src/controller.mjs');
const { CATALOGUE_URL, EXPORT_FOLDER } = await import('../src/registered-stage.mjs');
const price = await import('../src/registered-price.mjs');
const realNow = Date.now, realFetch = globalThis.fetch, T0 = realNow();
after(() => { hook.deregister(); Date.now = realNow; globalThis.fetch = realFetch; delete globalThis.__rpInspector; });

const ids = n => [String(1000 + n), String(2000 + n), String(3000 + n)];
const product = (market, n, extra = {}) => {
  const [productId, itemId, vendorItemId] = ids(n);
  return { ...(market === 'returns' ? {} : { sourceKey: market }), id: (market === 'returns' ? [productId, itemId, vendorItemId] : [market, productId, itemId, vendorItemId]).join(':'),
    productId, itemId, vendorItemId, title: `${market} 상품`, originalUrl: `https://www.coupang.com/vp/products/${productId}?itemId=${itemId}&vendorItemId=${vendorItemId}`,
    listedPrice: 10000 + n, listedOriginalPrice: 20000, listedDiscountPercent: 50, observedAt: '2026-01-04T00:00:00.000Z', categories: ['c'], ...extra };
};
const block = (...products) => ({ collectedAt: '2026-01-04T00:00:00.000Z', count: products.length, products });
const catalogueOf = ({ returns = [], goldbox = [], specials = [] }) =>
  ({ ...block(...returns), goldbox: block(...goldbox), specials: block(...specials), catalogueRevision: 'fixture-1' });
const MULTI = () => catalogueOf({ goldbox: [product('goldbox', 1)], specials: [product('specials', 2)] });
const COUPON_ONLY = () => catalogueOf({ returns: [product('returns', 3, { usedLowestPrice: 9003, conditionLabels: ['반품 - 최상'] })] });

// A page observation the real evaluateObservation accepts; `offerOnly` yields a coupon-display offer without a price.
const observe = (p, { offerOnly = false } = {}) => ({ httpStatus: 200, observation: { schema: price.OBSERVATION_SCHEMA,
  observedAt: new Date(Date.now() - 200).toISOString(), url: price.sourceOption(p), productId: p.productId, itemId: p.itemId,
  vendorItemId: p.vendorItemId, pageIds: null, mode: null, soldOut: false, blocked: false, notFound: false, usedGrade: null,
  conditionLabels: [], listedPrice: offerOnly ? null : p.listedPrice, listedOriginalPrice: offerOnly ? null : p.listedOriginalPrice,
  listedDiscountPercent: null, usedLowestPrice: null, returnOfferPrice: null, strikethroughPrice: null, displayedOfferCount: null,
  offerRows: offerOnly ? [{ productId: p.productId, itemId: p.itemId, vendorItemId: p.vendorItemId, grade: '반품 - 최상', hidden: false,
    disabled: false, soldOut: false, amountKind: 'coupon_display', amount: 7900 }] : [], evidence: {}, skipped: [] } });

function setup({ catalogue, capable = true, offerOnly = false }) {
  Date.now = () => T0 + (realNow() - T0) * 400;                  // 3 s gap ~ 8 ms
  const urls = [];
  globalThis.fetch = async url => {
    urls.push(String(url));
    if (String(url) !== CATALOGUE_URL) throw new Error('external access blocked by test');
    return new Response(JSON.stringify(catalogue), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const byId = new Map([catalogue, catalogue.goldbox, catalogue.specials].flatMap(b => b.products.map(p => [p.productId, p])));
  globalThis.__rpInspector = () => ({ close() {}, inspect: async (url, { productId }) => observe(byId.get(productId), { offerOnly }) });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-flow-'));
  const c = new Collector(path.join(root, 'profile'), path.join(root, 'out'));
  clearInterval(c.timer); clearInterval(c.pollTimer); clearTimeout(c.firstPoll);
  Object.assign(c.config, { serverUrl: 'https://upload.example.invalid/rp', uploadEnabled: true, pauseMs: 0 });
  c.token = 'x'.repeat(32);
  const env = { c, root, urls, flushes: 0, waits: [], logs: () => c.state.logs.map(l => l.message) };
  Object.defineProperty(c.sync, 'capabilities', { get: () => capable ? ['registered_price_check_v1'] : [] });
  c.sync.tickMs = 5;
  c.sync.flush = async () => { env.flushes++; return c.sync.status(); };          // never touches the network
  const wait = c.sync.waitForUploads.bind(c.sync);
  c.sync.waitForUploads = async (files, opts) => { const r = await wait(files, opts); env.waits.push({ files: [].concat(files), status: r.status }); return r; };
  env.outbox = () => fs.existsSync(c.sync.outboxDir) ? fs.readdirSync(c.sync.outboxDir).filter(n => n.endsWith('.json.gz')).sort() : [];
  env.exports = () => ['goldbox', 'specials', 'returns'].flatMap(m => { const d = path.join(root, 'out', EXPORT_FOLDER, m);
    return fs.existsSync(d) && fs.statSync(d).isDirectory() ? fs.readdirSync(d) : []; });
  env.cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  env.step = () => { env.settled = false; return env.promise = c.registeredStep('manual').then(v => { env.settled = true; return v; }); };
  return env;
}
const until = async (cond, what, ms = 4000) => {
  for (const end = realNow() + ms; realNow() < end;) { if (cond()) return; await new Promise(r => setTimeout(r, 5)); }
  throw new Error('timeout: ' + what);
};
const pause = () => new Promise(r => setTimeout(r, 60));
const confirmed = status => status === 'confirmed';
const claimsServerSaved = env => [env.c.state.lastAction, ...env.logs()].some(text => /서버.{0,6}(저장|확인)/.test(text || ''));

test('multi-market price batches: not finished until the last receipt, only after every batch is ACKed', async () => {
  const env = setup({ catalogue: MULTI() });
  try {
    env.step();
    await until(() => env.outbox().length === 2, 'two price batches queued');
    const [first, second] = env.outbox().map(n => path.join(env.c.sync.outboxDir, n));
    await pause();
    assert.equal(env.settled, false, 'no receipt yet');
    env.c.sync.remember(path.basename(second), 'confirmed');         // only one of the two (and the later one) is ACKed
    await pause();
    assert.equal(env.settled, false, 'one ACK is not enough');
    env.c.sync.remember(path.basename(first), 'confirmed');
    await until(() => env.settled, 'finishes after the last ACK');
    assert.ok(env.waits.length >= 1 && env.waits.every(w => w.files.every(f => [first, second].includes(f))), 'waits only on the batches it queued');
    assert.ok(env.waits.some(w => w.files.length === 2 && confirmed(w.status)), 'one wait covered both queued files');
    assert.deepEqual(env.urls, [CATALOGUE_URL], 'only the fixture catalogue was requested');
  } finally { env.cleanup(); }
});

test('a rejected batch never reads as confirmed', async () => {
  const env = setup({ catalogue: MULTI() });
  try {
    env.step();
    await until(() => env.outbox().length === 2, 'two price batches queued');
    env.c.sync.remember(env.outbox()[0], 'confirmed'); env.c.sync.remember(env.outbox()[1], 'rejected');
    await until(() => env.settled, 'finishes on rejection (no hang)');
    assert.ok(env.waits.length >= 1 && !env.waits.some(w => confirmed(w.status)));
  } finally { env.cleanup(); }
});

test('server without price-check receiving capability: local files only, nothing queued, no wait, no saved claim', async () => {
  const env = setup({ catalogue: MULTI(), capable: false });
  try {
    await env.step();
    assert.equal(env.exports().length, 2, 'results are still kept locally');
    assert.deepEqual(env.outbox(), []);
    assert.equal(env.flushes, 0);
    assert.ok(!env.waits.some(w => w.files.length || confirmed(w.status)));
    assert.equal(claimsServerSaved(env), false);
    assert.deepEqual(env.urls, [CATALOGUE_URL]);
  } finally { env.cleanup(); }
});

test('coupon-display-only observation: no batch, no upload, no wait, no saved claim', async () => {
  const env = setup({ catalogue: COUPON_ONLY(), offerOnly: true });
  try {
    const summary = await env.step();
    assert.equal(summary?.offerVerified, 1, 'the offer was seen (local only)');
    assert.deepEqual(env.exports(), []);
    assert.deepEqual(env.outbox(), []);
    assert.equal(env.flushes, 0);
    assert.ok(!env.waits.some(w => w.files.length || confirmed(w.status)));
    assert.equal(claimsServerSaved(env), false);
  } finally { env.cleanup(); }
});

test('queue failure for every batch: nothing to confirm, never reported confirmed, no hang', async () => {
  const env = setup({ catalogue: MULTI() });
  try {
    env.c.sync.enqueue = () => { throw new Error('outbox full'); };
    await env.step();
    assert.deepEqual(env.outbox(), []);
    assert.ok(!env.waits.some(w => confirmed(w.status)), 'an empty wait must not count as confirmed');
    assert.ok(env.logs().some(m => m.includes('outbox full')), 'failure is logged');
    assert.equal(claimsServerSaved(env), false);
  } finally { env.cleanup(); }
});

test('queue failure for one market: waits only on the batch that really queued', async () => {
  const env = setup({ catalogue: MULTI() });
  try {
    const enqueue = env.c.sync.enqueue.bind(env.c.sync);
    env.c.sync.enqueue = (market, batch) => { if (market === 'goldbox') throw new Error('outbox full'); return enqueue(market, batch); };
    env.step();
    await until(() => env.outbox().length === 1, 'specials batch queued');
    await pause();
    assert.equal(env.settled, false, 'the queued batch is still unconfirmed');
    env.c.sync.remember(env.outbox()[0], 'confirmed');
    await until(() => env.settled, 'finishes after its receipt');
    assert.ok(env.waits.every(w => w.files.length === 1 && w.files[0].includes('registered-specials')));
  } finally { env.cleanup(); }
});

test('save failure for one market: that batch is not queued and never confirmed', async () => {
  const env = setup({ catalogue: MULTI() });
  try {
    const dir = path.join(env.root, 'out', EXPORT_FOLDER);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'goldbox'), 'not a directory');           // goldbox batch cannot be written
    env.step();
    await until(() => env.outbox().length === 1, 'only the saved market queued');
    assert.ok(env.outbox()[0].includes('registered-specials'));
    await pause();
    assert.equal(env.settled, false);
    env.c.sync.remember(env.outbox()[0], 'confirmed');
    await until(() => env.settled, 'finishes after the one real receipt');
    assert.ok(env.logs().some(m => m.includes('저장 실패')), 'save failure is logged');
    assert.ok(env.waits.every(w => w.files.length === 1));
  } finally { env.cleanup(); }
});
