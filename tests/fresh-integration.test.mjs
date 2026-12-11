// 1.5.0 stage 5 (Rocket Fresh) integration in the controller: order after stages 1-4, standalone run, shared Coupang
// access cooldown, old-NAS capability gate, DB receipt gate, empty/unconfirmed results and local stop.
// Fixtures only: electron is stubbed, the Fresh engine/browser are fakes, receipts are manual, no network is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';

const electronStub = 'data:text/javascript,' + encodeURIComponent(
  'export const powerSaveBlocker={start:()=>1,isStarted:()=>false,stop(){}};' +
  'export const safeStorage={isEncryptionAvailable:()=>false};' +
  'export const BrowserWindow=class{};export const session={};');
const hook = registerHooks({
  resolve(specifier, context, next) {
    return specifier === 'electron' ? { url: electronStub, shortCircuit: true } : next(specifier, context);
  },
});
const { Collector, freshCooldownUntil, freshAccessBlock, recordSharedCooldown, activeAccessCooldown, clearFreshManualHold, retryAfterMs, FRESH_BLOCK_MIN_MS, MANUAL_HOLD_UNTIL } = await import('../src/controller.mjs');
hook.deregister();
const { loadLedger, runRegisteredCheck, EXPORT_FOLDER } = await import('../src/registered-stage.mjs');
// Real engine module (no Electron in it) for contract checks; only page/context are fixtures.
const realEngine = await import('../src/engine/rocketfresh.mjs');

const H = 3600000;
const FRESH_URL = 'https://www.coupang.com/np/categories/393760';
const TOKEN = 'fixture-only-no-network-0123456789abcdef';
const within = (promise, ms, what) => Promise.race([promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`hang: ${what}`)), ms).unref())]);
const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
const row = n => ({ sourceKey: 'rocketfresh', productId: String(100 + n), itemId: String(200 + n), vendorItemId: String(300 + n), title: `fresh ${n}`,
  listedPrice: 1000 + n, priceBasis: 'listed', originalUrl: `https://www.coupang.com/vp/products/${100 + n}?itemId=${200 + n}&vendorItemId=${300 + n}`,
  deliveryTypes: ['로켓프레시'], observedAt: new Date().toISOString() });

// Fake engine following the agreed contract (initialize/step/close/requestStop/cooldownStatus/recordBlock).
function fakeEngine(env) {
  const write = job => {
    const data = { sourceKey: 'rocketfresh', kind: 'rocketfresh_v1', sourceUrl: FRESH_URL, runId: job.runId, status: job.status, collectionComplete: false,
      productCount: job.products.length, products: job.products, stopReason: job.stopReason ?? null, errors: [], cooldown: job.cooldown ?? null, partnersApiCalled: false };
    fs.mkdirSync(path.dirname(job.checkpointFile), { recursive: true });
    fs.writeFileSync(job.checkpointFile, JSON.stringify(data));
    return { status: job.status, count: job.products.length, actions: job.steps, lastAction: 'fixture page' };
  };
  return {
    SOURCE_URL: FRESH_URL,
    cooldownStatus: () => env.gate ?? { active: false },
    recordBlock: (gateFile, block) => env.recorded.push({ gateFile, ...block }),
    requestStop: job => { job.stopAsked = true; env.events.push('fresh:requestStop'); },
    async initialize({ context, config, checkpointFile, runId, gateFile, seedFile }) {
      env.events.push('fresh:open'); env.gateFile = gateFile; env.config = config; (env.seeds ||= []).push(seedFile ?? null);
      if (env.initThrow) throw env.initThrow;
      await context.newPage();
      const job = { checkpointFile, runId, status: 'running', products: [], steps: 0 };
      write(job); return job;
    },
    async step(job) {
      job.steps++;
      if (env.stepHook) await env.stepHook(job);
      if (job.stopAsked && job.status === 'running') { job.status = 'partial'; job.stopReason = 'user_stop'; }
      if (job.status === 'running') {
        const result = env.script(job);
        Object.assign(job, result);
      }
      return write(job);
    },
    async close(job, interrupted) {
      env.events.push(`fresh:close${interrupted ? ':interrupted' : ''}`);
      if (interrupted && job.status === 'running') { job.status = 'partial'; job.stopReason = 'user_stop_or_error'; }
      return write(job);
    },
  };
}
const fakeBrowser = env => ({
  helpers: {},
  createFreshContext: () => { env.contexts++; return { newPage: async () => ({ show() {} }), page: () => null, close: async () => { env.closed++; } }; },
});

function harness({ config = {}, capable = true, configured = true, outcomes = {}, script } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-int-'));
  const c = new Collector(profile, path.join(profile, 'out'));
  clearInterval(c.timer); clearInterval(c.pollTimer); clearTimeout(c.firstPoll);
  Object.assign(c.config, { checkRegisteredPrices: false, collectRocketFresh: false, uploadEnabled: true, serverUrl: 'https://example.invalid/collector/' }, config);
  c.token = configured ? TOKEN : '';
  const env = { events: [], waits: [], receipts: new Set(), auto: true, receiptStatus: 'confirmed', gate: null, recorded: [], contexts: 0, closed: 0, capable,
    script: script ?? (() => ({ products: [row(1), row(2), row(3)], status: 'partial', stopReason: 'page_limit' })) };
  c.run = async source => {
    env.events.push(`run:${source}`);
    return outcomes[source] ?? { files: [`${source}-batch.json`], disposition: 'queued', count: 5 };
  };
  c.registeredStep = async trigger => { env.events.push(`registered:${trigger}`); return { checked: 0 }; };
  c.pollServer = async () => { env.events.push('poll'); };
  c.loadFresh = async () => { const engine = fakeEngine(env); c.freshEngine = engine; return { engine, browser: fakeBrowser(env) }; };
  c.sync = Object.assign(Object.create(c.sync), {
    async waitForUploads(files, { shouldStop = () => false } = {}) {
      const names = files.map(f => path.basename(f));
      env.events.push(`wait:${names.join(',')}`); env.waits.push(names);
      for (;;) {
        const fresh = names.some(n => n.includes('rocketfresh'));
        if (fresh && env.receiptStatus !== 'confirmed') return { status: env.receiptStatus };
        if (env.auto || names.every(n => env.receipts.has(n))) return { status: 'confirmed', saved: 3 };
        if (shouldStop()) return { status: 'stopped' };
        await tick(5);
      }
    },
  });
  Object.defineProperty(c.sync, 'capabilities', { get: () => env.capable ? ['rocketfresh_v1'] : [] });
  return { c, env, profile };
}
const cleanup = h => fs.rmSync(h.profile, { recursive: true, force: true });
const freshOutbox = h => h.c.sync.pending().filter(name => name.includes('.fresh-'));

test('stage 5 runs only after lists 1-3 receipts and the stage-4 check, in that order', async () => {
  const h = harness({ config: { sourceKey: 'all', checkRegisteredPrices: true, collectRocketFresh: true } });
  try {
    h.env.auto = false;
    h.c.start(); await tick();
    assert.deepEqual(h.env.events, ['run:returns', 'wait:returns-batch.json']);
    for (const s of ['returns', 'goldbox']) { h.env.receipts.add(`${s}-batch.json`); await tick(40); }
    assert.ok(!h.env.events.includes('fresh:open') && !h.env.events.includes('registered:auto'), 'nothing after list 3 before its receipt');
    h.env.receipts.add('specials-batch.json'); h.env.auto = true;
    await within(h.c.running, 3000, 'cycle');
    const order = h.env.events.filter(e => /^(run:|registered:|fresh:open)/.test(e));
    assert.deepEqual(order, ['run:returns', 'run:goldbox', 'run:specials', 'registered:auto', 'fresh:open']);
    assert.ok(h.env.events.indexOf('fresh:open') > h.env.events.indexOf('wait:specials-batch.json'));
    assert.equal(h.c.state.stageHistory.rocketfresh.status, 'confirmed');
    assert.deepEqual(['returns', 'goldbox', 'specials'].map(s => h.c.state.stageHistory[s].status), ['confirmed', 'confirmed', 'confirmed']);
    assert.equal(h.c.state.phase, 'complete');
    assert.equal(freshOutbox(h).length, 1, 'fresh batch went to its own credential-bound outbox file');
    assert.equal(h.env.gateFile, path.join(h.profile, 'checkpoints', 'rocketfresh-gate.json'));
    assert.equal(h.env.config.sourceUrl, FRESH_URL);
    assert.equal(h.env.closed, 1, 'fresh browser context closed');
    assert.ok(fs.existsSync(path.join(h.profile, 'out', 'rocketfresh', 'latest.json')));
  } finally { cleanup(h); }
});

test('stage 5 is off by default: the all-cycle and existing tests keep 1-3 (+4) only', async () => {
  const h = harness({ config: { sourceKey: 'all', checkRegisteredPrices: true } });
  try {
    h.c.start(); await within(h.c.running, 3000, 'cycle');
    assert.ok(!h.env.events.includes('fresh:open'));
    assert.deepEqual(h.env.events.filter(e => /^(run:|registered:)/.test(e)), ['run:returns', 'run:goldbox', 'run:specials', 'registered:auto']);
    assert.equal(h.c.state.stageHistory.rocketfresh, undefined);
  } finally { cleanup(h); }
});

test('standalone Rocket Fresh runs alone (no lists, no stage 4 even when enabled)', async () => {
  const h = harness({ config: { sourceKey: 'rocketfresh', checkRegisteredPrices: true } });
  try {
    h.c.start(); await within(h.c.running, 3000, 'single');
    assert.deepEqual(h.env.events.filter(e => /^(run:|registered:|fresh:open)/.test(e)), ['fresh:open']);
    assert.equal(h.c.state.phase, 'complete'); assert.equal(h.c.state.count, 3);
    assert.equal(h.c.state.stageHistory.rocketfresh.status, 'confirmed');
  } finally { cleanup(h); }
});

test('standalone Rocket Fresh without a configured server saves locally (PC only) and never uploads', async () => {
  const h = harness({ config: { sourceKey: 'rocketfresh' }, configured: false });
  try {
    h.c.start(); await within(h.c.running, 3000, 'single local');
    assert.equal(h.c.state.stageHistory.rocketfresh.status, 'local');
    assert.equal(freshOutbox(h).length, 0); assert.equal(h.env.waits.length, 0);
  } finally { cleanup(h); }
});

test('an active stage-4 access cooldown forbids any Fresh access; stages 1-4 results are kept', async () => {
  const h = harness({ config: { sourceKey: 'all', checkRegisteredPrices: true, collectRocketFresh: true } });
  try {
    const until = Date.now() + 5 * H;
    fs.mkdirSync(path.join(h.profile, EXPORT_FOLDER), { recursive: true });
    fs.writeFileSync(path.join(h.profile, EXPORT_FOLDER, 'state.json'), JSON.stringify({ version: 1, marketCursor: 2, cooldown: { until, reason: 'http_403', status: 403, at: Date.now() }, lastRun: { checked: 1 } }));
    h.c.start(); await within(h.c.running, 3000, 'cooldown');
    assert.ok(!h.env.events.includes('fresh:open'), 'no engine open, no browser');
    assert.equal(h.env.contexts, 0);
    assert.equal(h.c.state.stageHistory.rocketfresh.status, 'blocked');
    assert.match(h.c.state.stageHistory.rocketfresh.message, /접속하지 않았습니다/);
    assert.deepEqual(['returns', 'goldbox', 'specials'].map(s => h.c.state.stageHistory[s].status), ['confirmed', 'confirmed', 'confirmed']);
    assert.equal(h.c.state.phase, 'partial', 'never reported as a complete round');
    assert.equal(h.c.state.fresh.cooldown.until, new Date(until).toISOString());
  } finally { cleanup(h); }
});

test('the Fresh engine gate cooldown and a cooldown in the last Fresh checkpoint also forbid access', async () => {
  const gated = harness({ config: { sourceKey: 'rocketfresh' } });
  try {
    gated.env.gate = { active: true, until: Date.now() + 30 * H, reason: 'blocked_http_429' };
    gated.c.start(); await within(gated.c.running, 3000, 'gate');
    assert.ok(!gated.env.events.includes('fresh:open')); assert.equal(gated.c.state.stageHistory.rocketfresh.status, 'blocked');
    assert.notEqual(gated.c.state.phase, 'complete');
  } finally { cleanup(gated); }
  const checkpointed = harness({ config: { sourceKey: 'rocketfresh' } });
  try {
    fs.mkdirSync(path.join(checkpointed.profile, 'checkpoints'), { recursive: true });
    fs.writeFileSync(checkpointed.c.checkpoint('rocketfresh'), JSON.stringify({ products: [], cooldown: { until: new Date(Date.now() + 2 * H).toISOString() } }));
    checkpointed.c.start(); await within(checkpointed.c.running, 3000, 'checkpoint');
    assert.ok(!checkpointed.env.events.includes('fresh:open'));
  } finally { cleanup(checkpointed); }
});

test('an engine-side RP_FRESH_COOLDOWN at initialize is a blocked stage, not a new block or a success', async () => {
  const h = harness({ config: { sourceKey: 'rocketfresh' } });
  try {
    h.env.initThrow = Object.assign(new Error('cooldown'), { code: 'RP_FRESH_COOLDOWN', until: Date.now() + H });
    h.c.start(); await within(h.c.running, 3000, 'init cooldown');
    assert.equal(h.c.state.stageHistory.rocketfresh.status, 'blocked');
    assert.equal(h.env.recorded.length, 0); assert.equal(freshOutbox(h).length, 0);
    assert.notEqual(h.c.state.phase, 'complete');
  } finally { cleanup(h); }
});

test('old NAS without rocketfresh_v1: Fresh stage is skipped before any access, 1-4 kept, nothing queued', async () => {
  const h = harness({ config: { sourceKey: 'all', checkRegisteredPrices: true, collectRocketFresh: true }, capable: false });
  try {
    h.c.start(); await within(h.c.running, 3000, 'old nas');
    assert.ok(h.env.events.includes('poll'), 'capability refreshed once before deciding');
    assert.ok(!h.env.events.includes('fresh:open')); assert.equal(h.env.contexts, 0);
    assert.equal(h.c.state.stageHistory.rocketfresh.status, 'skipped');
    assert.match(h.c.state.stageHistory.rocketfresh.message, /rocketfresh_v1/);
    assert.deepEqual(['returns', 'goldbox', 'specials'].map(s => h.c.state.stageHistory[s].status), ['confirmed', 'confirmed', 'confirmed']);
    assert.ok(h.env.events.includes('registered:auto'));
    assert.equal(h.c.state.phase, 'partial'); assert.match(h.c.state.lastAction, /건너뜀/);
    assert.equal(freshOutbox(h).length, 0);
    assert.ok(h.c.state.nextRunAt === null || typeof h.c.state.nextRunAt === 'number');
  } finally { cleanup(h); }
});

test('capability lost during the run: rows stay local, stage skipped, nothing sent to the old receiver', async () => {
  const h = harness({ config: { sourceKey: 'rocketfresh' } });
  try {
    h.env.stepHook = () => { h.env.capable = false; };
    h.c.start(); await within(h.c.running, 3000, 'lost capability');
    assert.equal(h.c.state.stageHistory.rocketfresh.status, 'skipped');
    assert.equal(freshOutbox(h).length, 0); assert.equal(h.env.waits.length, 0);
    assert.ok(fs.existsSync(path.join(h.profile, 'out', 'rocketfresh', 'latest.json')));
  } finally { cleanup(h); }
});

test('429 with a long Retry-After: rows go through the DB gate, then a >=24h shared cooldown; the repeat stays booked', async () => {
  const h = harness({ config: { sourceKey: 'all', collectRocketFresh: true, repeat: true, intervalMinutes: 60 },
    script: () => ({ products: [row(1), row(2)], status: 'partial', stopReason: 'blocked_http_429', cooldown: { until: Date.now() + 24 * H, reason: 'blocked_http_429', status: 429, retryAfter: '172800' } }) });
  try {
    fs.mkdirSync(path.join(h.profile, EXPORT_FOLDER), { recursive: true });
    fs.writeFileSync(path.join(h.profile, EXPORT_FOLDER, 'state.json'), JSON.stringify({ version: 1, marketCursor: 1, cooldown: null, lastRun: { checked: 4 } }));
    const before = Date.now();
    h.c.start(); await within(h.c.running, 3000, 'blocked');
    assert.ok(h.env.waits.some(names => names.some(n => n.includes('rocketfresh'))), 'partial rows waited for their own receipt');
    assert.equal(h.c.state.phase, 'partial'); assert.equal(typeof h.c.state.nextRunAt, 'number', 'repeat stays booked; the shared cooldown keeps stages 4-5 away');
    assert.equal(h.c.state.stageHistory.rocketfresh.status, 'blocked');
    const ledger = loadLedger(h.profile);
    assert.ok(ledger.cooldown.until >= before + 48 * H, 'Retry-After 48h honoured');
    assert.equal(ledger.marketCursor, 1); assert.deepEqual(ledger.lastRun, { checked: 4 });
    assert.equal(h.env.recorded.at(-1).reason, 'blocked_http_429');
    // The stage-4 price check now refuses to touch Coupang or even the catalogue.
    let fetched = 0;
    const summary = await runRegisteredCheck({ profile: h.profile, outputDir: path.join(h.profile, 'out'), price: { sourceOption() {}, evaluateObservation() {} },
      openInspector: () => { throw Error('must not open'); }, fetchImpl: async () => { fetched++; throw Error('no network'); } });
    assert.equal(fetched, 0); assert.equal(summary.reasons.cooldown, 1);
    // And a later Fresh round does not open either.
    h.env.events.length = 0; h.c.start(false, 'rocketfresh'); await within(h.c.running, 3000, 'second');
    assert.ok(!h.env.events.includes('fresh:open'));
  } finally { cleanup(h); }
});

test('403 / captcha with no rows: stage blocked, >=24h cooldown, nothing queued', async () => {
  for (const stopReason of ['blocked_http_403', 'blocked_captcha']) {
    const h = harness({ config: { sourceKey: 'rocketfresh' }, script: () => ({ products: [], status: 'partial', stopReason }) });
    try {
      const before = Date.now();
      h.c.start(); await within(h.c.running, 3000, stopReason);
      assert.equal(h.c.state.stageHistory.rocketfresh.status, 'blocked');
      assert.equal(h.c.state.phase, 'error'); assert.equal(freshOutbox(h).length, 0);
      assert.ok(loadLedger(h.profile).cooldown.until >= before + FRESH_BLOCK_MIN_MS);
    } finally { cleanup(h); }
  }
});

test('an empty Fresh result is never a success, and neither is an unconfirmed or rejected receipt', async () => {
  const empty = harness({ config: { sourceKey: 'all', collectRocketFresh: true }, script: () => ({ products: [], status: 'partial', stopReason: 'no_next_link' }) });
  try {
    empty.c.start(); await within(empty.c.running, 3000, 'empty');
    assert.equal(empty.c.state.stageHistory.rocketfresh.status, 'blocked');
    assert.notEqual(empty.c.state.phase, 'complete'); assert.equal(freshOutbox(empty).length, 0);
    assert.equal(loadLedger(empty.profile).cooldown, null, 'an empty page is not an access block');
  } finally { cleanup(empty); }
  for (const receiptStatus of ['unconfirmed', 'rejected', 'unconfigured']) {
    const h = harness({ config: { sourceKey: 'rocketfresh' } });
    try {
      h.env.receiptStatus = receiptStatus;
      h.c.start(); await within(h.c.running, 3000, receiptStatus);
      assert.equal(h.c.state.stageHistory.rocketfresh.status, 'blocked', receiptStatus);
      assert.equal(h.c.state.phase, 'error');
    } finally { cleanup(h); }
  }
});

test('structure/listing failure stops the round after its rows are confirmed', async () => {
  const h = harness({ config: { sourceKey: 'rocketfresh' }, script: () => ({ products: [row(1)], status: 'partial', stopReason: 'list_not_found' }) });
  try {
    h.c.start(); await within(h.c.running, 3000, 'list not found');
    assert.equal(h.c.state.stageHistory.rocketfresh.status, 'confirmed');
    assert.equal(h.c.state.phase, 'error'); assert.match(h.c.state.error, /list_not_found/);
    assert.equal(loadLedger(h.profile).cooldown, null);
  } finally { cleanup(h); }
});

test('stop during the Fresh stage asks the engine to stop at once and starts nothing later', async () => {
  const h = harness({ config: { sourceKey: 'rocketfresh' }, script: () => ({}) });
  try {
    h.env.stepHook = () => tick(10);
    h.c.start(); await tick(60);
    assert.ok(h.env.events.includes('fresh:open'));
    h.c.stop();
    await within(h.c.running, 3000, 'stop');
    assert.ok(h.env.events.includes('fresh:requestStop'));
    assert.ok(h.env.events.includes('fresh:close:interrupted'));
    assert.equal(h.c.state.phase, 'partial'); assert.equal(h.c.state.stageHistory.rocketfresh.status, 'stopped');
  } finally { cleanup(h); }
});

test('cooldown arithmetic: >=24h, Retry-After honoured exactly, unreadable or >730 days is a manual hold, extend-only shared record', () => {
  const now = Date.UTC(2026, 11, 3);
  assert.equal(freshCooldownUntil(null, now), now + 24 * H);
  assert.equal(freshCooldownUntil('', now), now + 24 * H);
  assert.equal(freshCooldownUntil('60', now), now + 24 * H);
  assert.equal(freshCooldownUntil('172800', now), now + 48 * H);
  assert.equal(freshCooldownUntil(new Date(now + 72 * H).toUTCString(), now), now + 72 * H);
  assert.equal(freshCooldownUntil(String(365 * 86400), now), now + 365 * 24 * H, '365 days stays 365 days');
  assert.equal(freshCooldownUntil(String(730 * 86400), now), now + 730 * 24 * H);
  assert.equal(freshCooldownUntil(String(731 * 86400), now), MANUAL_HOLD_UNTIL);
  assert.equal(freshCooldownUntil('garbage', now), MANUAL_HOLD_UNTIL);
  assert.equal(freshCooldownUntil('2026-12-05', now), MANUAL_HOLD_UNTIL, 'non IMF-fixdate is unreadable');
  // Same parsing as the engine.
  for (const v of [null, '', '0', '90', '172800', 'garbage', new Date(now + 5 * H).toUTCString(), '2026-12-05', '1e9'])
    assert.deepEqual(Number.isNaN(retryAfterMs(v, now)) ? 'NaN' : retryAfterMs(v, now), Number.isNaN(realEngine.parseRetryAfter(v, now)) ? 'NaN' : realEngine.parseRetryAfter(v, now), String(v));
  assert.equal(freshAccessBlock({ stopReason: 'blocked_http_429', cooldown: { until: null, manual: true } }, null, now).until, MANUAL_HOLD_UNTIL);
  assert.equal(freshAccessBlock({ stopReason: 'blocked_http_429', cooldown: { until: null, manual: true } }, null, now).manual, true);
  assert.equal(freshAccessBlock({ stopReason: 'page_limit', products: [] }, null, now), null);
  assert.equal(freshAccessBlock({ stopReason: 'blocked_http_429' }, null, now).status, 429);
  assert.equal(freshAccessBlock(null, Object.assign(Error('x'), { status: 403 }), now).until, now + 24 * H);
  assert.equal(freshAccessBlock(null, Object.assign(Error('x'), { challenge: true }), now).reason, 'blocked_captcha');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-cd-'));
  try {
    fs.mkdirSync(path.join(profile, EXPORT_FOLDER), { recursive: true });
    fs.writeFileSync(path.join(profile, EXPORT_FOLDER, 'state.json'), JSON.stringify({ version: 1, marketCursor: 2, cooldown: { until: now + 50 * H, reason: 'http_403' }, lastRun: { x: 1 } }));
    recordSharedCooldown(profile, { until: now + 24 * H, status: 403, reason: 'blocked_http_403' }, now);
    assert.equal(loadLedger(profile).cooldown.until, now + 50 * H, 'never shortened');
    recordSharedCooldown(profile, { until: now + 60 * H, status: 429, reason: 'blocked_http_429' }, now);
    const ledger = loadLedger(profile);
    assert.equal(ledger.cooldown.until, now + 60 * H); assert.equal(ledger.marketCursor, 2); assert.deepEqual(ledger.lastRun, { x: 1 });
    assert.equal(activeAccessCooldown({ profile }, now).until, now + 60 * H);
    assert.equal(activeAccessCooldown({ profile }, now + 61 * H), null);
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

test('renderer snapshot carries no upload token or partner keys', () => {
  const h = harness({ config: { sourceKey: 'all', collectRocketFresh: true } });
  try {
    h.c.token = 'super-secret-upload-token-value-0000000000';
    h.c.partnerKeys = { access: 'partner-access-secret-value', secret: 'partner-secret-secret-value' };
    const text = JSON.stringify(h.c.snapshot());
    for (const secret of [h.c.token, 'partner-access-secret-value', 'partner-secret-secret-value']) assert.ok(!text.includes(secret));
    assert.equal(typeof h.c.snapshot().server.freshSupported, 'boolean');
    assert.ok('fresh' in h.c.snapshot());
  } finally { cleanup(h); }
});

// Contract checks against the real engine module.
function realHarness(goto, config = { sourceKey: 'rocketfresh' }) {
  const h = harness({ config });
  h.env.pages = 0; h.env.gotos = [];
  h.c.loadFresh = async () => {
    h.c.freshEngine = realEngine;
    return { engine: realEngine, browser: { helpers: {}, createFreshContext: () => ({
      newPage: async () => { h.env.pages++; let closed = false, at = 'about:blank';
        return { allowNavigation() {}, async goto(url) { h.env.gotos.push(url); at = url; return goto(url); }, url: () => at, async evaluate() { return { listFound: false }; },
          isClosed: () => closed, async close() { closed = true; }, show() {} }; },
      page: () => null, close: async () => { h.env.closed++; } }) } };
  };
  return h;
}

test('real engine: HTTP 429 + Retry-After on the first page -> gate and shared >=max(24h, RA) cooldown, round stops', async () => {
  const h = realHarness(() => ({ status: 429, retryAfter: String(36 * 3600) }));
  try {
    const before = Date.now();
    h.c.start(); await within(h.c.running, 5000, 'real 429');
    assert.deepEqual(h.env.gotos, [FRESH_URL]);
    assert.equal(h.c.state.stageHistory.rocketfresh.status, 'blocked');
    assert.equal(h.c.state.phase, 'error'); assert.equal(freshOutbox(h).length, 0);
    const gate = realEngine.cooldownStatus(path.join(h.profile, 'checkpoints', 'rocketfresh-gate.json'));
    assert.ok(gate.active && Date.parse(gate.until) >= before + 36 * H);
    assert.ok(loadLedger(h.profile).cooldown.until >= before + 36 * H, 'stage-4 check shares the restriction');
    // A second attempt never opens a page.
    h.env.gotos.length = 0; h.env.pages = 0;
    h.c.start(false, 'rocketfresh'); await within(h.c.running, 3000, 'second');
    assert.equal(h.env.pages, 0); assert.deepEqual(h.env.gotos, []);
    assert.equal(h.c.state.stageHistory.rocketfresh.status, 'blocked');
  } finally { cleanup(h); }
});

test('real engine: 403 without Retry-After -> 24h cooldown; an engine gate cooldown alone also prevents access', async () => {
  const h = realHarness(() => ({ status: 403 }));
  try {
    const before = Date.now();
    h.c.start(); await within(h.c.running, 5000, 'real 403');
    const until = loadLedger(h.profile).cooldown.until;
    assert.ok(until >= before + 24 * H && until <= Date.now() + 24 * H + 1000);
    // Clear only the shared record: the engine gate must still keep the stage closed.
    const state = path.join(h.profile, EXPORT_FOLDER, 'state.json');
    fs.writeFileSync(state, JSON.stringify({ version: 1, marketCursor: 0, cooldown: null, lastRun: null }));
    h.env.gotos.length = 0; h.env.pages = 0;
    h.c.start(false, 'rocketfresh'); await within(h.c.running, 3000, 'gate only');
    assert.equal(h.env.pages, 0);
  } finally { cleanup(h); }
});

test('the Fresh cursor carries over to the next (non-resume) round through the engine checkpoint seed', async () => {
  const h = harness({ config: { sourceKey: 'rocketfresh' } });
  try {
    h.c.start(); await within(h.c.running, 3000, 'first');
    h.c.start(); await within(h.c.running, 3000, 'second (repeat-style, not resume)');
    assert.deepEqual(h.env.seeds, [null, h.c.checkpoint('rocketfresh')]);
  } finally { cleanup(h); }
});

test('real engine: unreadable or >730-day Retry-After is a manual hold everywhere until an explicit operator release', async () => {
  for (const retryAfter of ['soon-ish', String(800 * 86400)]) {
    const h = realHarness(() => ({ status: 429, retryAfter }));
    try {
      h.c.start(); await within(h.c.running, 5000, `manual ${retryAfter}`);
      assert.equal(h.c.state.phase, 'error'); assert.match(h.c.state.error, /수동 해제 전까지/);
      const gateFile = path.join(h.profile, 'checkpoints', 'rocketfresh-gate.json');
      assert.equal(realEngine.cooldownStatus(gateFile).manual, true);
      const shared = loadLedger(h.profile).cooldown;
      assert.equal(shared.until, MANUAL_HOLD_UNTIL); assert.equal(shared.manual, true);
      assert.equal(h.c.state.fresh.cooldown.manual, true); assert.equal(h.c.state.fresh.cooldown.until, null);
      // Years later it is still held (never read as inactive), for Fresh and for the stage-4 check.
      const later = Date.now() + 5 * 365 * 86400000;
      assert.equal(activeAccessCooldown({ profile: h.profile, gateFile, engine: realEngine }, later).manual, true);
      let fetched = 0;
      const summary = await runRegisteredCheck({ profile: h.profile, outputDir: path.join(h.profile, 'out'), price: { sourceOption() {}, evaluateObservation() {} },
        openInspector: () => { throw Error('no'); }, fetchImpl: async () => { fetched++; throw Error('no network'); } });
      assert.equal(fetched, 0); assert.equal(summary.reasons.cooldown, 1);
      h.env.pages = 0; h.c.start(false, 'rocketfresh'); await within(h.c.running, 3000, 'held');
      assert.equal(h.env.pages, 0); assert.match(h.c.state.stageHistory.rocketfresh.message, /수동 해제 전까지/);
      // Only the explicit operator call releases it; a later Fresh round may then open again.
      clearFreshManualHold({ profile: h.profile, engine: realEngine });
      assert.equal(loadLedger(h.profile).cooldown, null); assert.equal(realEngine.cooldownStatus(gateFile).active, false);
      assert.equal(activeAccessCooldown({ profile: h.profile, gateFile, engine: realEngine, checkpointFile: h.c.checkpoint('rocketfresh') }), null);
    } finally { cleanup(h); }
  }
});

test('manual release never removes a dated stage-4 cooldown, and a fake manual gate (until:null) is not read as free', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-manual-'));
  try {
    const until = Date.now() + 10 * H;
    fs.mkdirSync(path.join(profile, EXPORT_FOLDER), { recursive: true });
    fs.writeFileSync(path.join(profile, EXPORT_FOLDER, 'state.json'), JSON.stringify({ version: 1, marketCursor: 0, cooldown: { until, reason: 'http_403' }, lastRun: null }));
    clearFreshManualHold({ profile, engine: { clearCooldown() {} } });
    assert.equal(loadLedger(profile).cooldown.until, until);
    assert.throws(() => clearFreshManualHold({ profile, engine: {} }));
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
  const h = harness({ config: { sourceKey: 'rocketfresh' } });
  try {
    h.env.gate = { active: true, manual: true, until: null, reason: 'http_429' };
    h.c.start(); await within(h.c.running, 3000, 'fake manual');
    assert.ok(!h.env.events.includes('fresh:open')); assert.equal(h.c.state.fresh.cooldown.manual, true);
  } finally { cleanup(h); }
});
