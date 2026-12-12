import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { registerHooks } from 'node:module';
import { recordCoverage, coverageHistory, COVERAGE_LIMITS } from '../src/coverage-watch.mjs';
import { readJson, writeJson } from '../src/storage.mjs';

function profile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-coverage160-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const row = (vendorItemId, more = {}) => ({ productId: '11', itemId: '22', vendorItemId, listedPrice: 921721, title: 'PRIVATE', ...more });
const round = (sourceKey, runId, products, more = {}) => ({ sourceKey, runId, collectionComplete: true, products, ...more });
const file = (dir, market) => path.join(dir, 'checkpoints', `coverage-${market}.json`);

test('exact keys, deduplication, idempotent runs, partial isolation and three complete misses', t => {
  const dir = profile(t);
  const run = (id, rows, opts) => recordCoverage(dir, 'returns', round('returns', id, rows, opts));
  const entries = () => readJson(file(dir, 'returns')).entries;
  const input = [row(3), row('3'), row(3, { itemId: 4 }), row(3, { productId: 5 }), row(4), row(null), row(''), row([8]), row(Number.MAX_SAFE_INTEGER + 1)];
  assert.equal(run('a', input).fresh, 4);
  assert.equal(run('b', [row(3)]).observed, 1);
  assert.equal(entries()['11:22:3'].observations, 2);
  assert.equal(run('a', []), null);
  assert.equal(run('partial', [], { collectionComplete: false }), null);
  assert.equal(run('broken', [], { productCount: 2 }), null);
  assert.equal(entries()['11:22:4'].misses, 1);
  assert.equal(run('c', [row(3)]).pending, 3);
  assert.equal(run('d', [row(3)]).stale, 3);
  assert.equal(run('e', [row(4)]).reappeared, 1);
  assert.equal(entries()['11:22:4'].misses, 0);
  assert.doesNotMatch(fs.readFileSync(file(dir, 'returns'), 'utf8'), /PRIVATE|listedPrice/);
});

test('1.5.9 migration, deadline passed during absence, strict soldOut, no price replay or fake expiry', t => {
  const dir = profile(t);
  for (const market of ['specials', 'goldbox']) {
    writeJson(file(dir, market), { runId: 'legacy', at: new Date(1000).toISOString(), seen: { '11:22:1': 2000, '11:22:2': null }, waiting: { '11:22:3': 7000 } });
    const run = (id, products, now) => recordCoverage(dir, market, round(market, id, products), now);
    const a = run('a', [row(3), row(4, { soldOut: true }), row(5, { soldOut: 'true' })], 1500);
    assert.equal(a.reappeared, 1); assert.equal(a.pending, 2); assert.equal(a.soldOut, 1); assert.equal(a.fresh, 1);
    const b = run('b', [row(4), row(5, { promotionEndAtEstimated: new Date(1999).toISOString() })], 2000);
    assert.equal(b.ended, 2); assert.equal(b.pending, 2); assert.equal(b.reappeared, 1);
    const c = run('c', [], 3000);
    assert.equal(c.ended, 0); assert.equal(c.stale, 1);
    assert.equal(readJson(file(dir, market)).entries['11:22:2'].state, 'stale');
  }
});

test('Fresh normally ends partial; page windows never create absence, outage and stop ignored', t => {
  const dir = profile(t);
  const run = (id, products, stopReason) => recordCoverage(dir, 'rocketfresh', round('rocketfresh', id, products, { collectionComplete: false, status: 'partial', stopReason }));
  assert.equal(run('a', [row(1)], 'page_limit').fresh, 1);
  assert.equal(run('b', [row(2)], 'no_next_link').pending, 0);
  assert.equal(run('c', [row(3)], 'blocked_http_429'), null);
  assert.equal(run('d', [row(3)], 'user_stop'), null);
  assert.equal(run('e', [row(1)], 'page_limit').observed, 1);
  assert.equal(readJson(file(dir, 'rocketfresh')).entries['11:22:2'].misses, 0);
});

test('caps by time, history and entry count; retain recent observations first', t => {
  const dir = profile(t);
  const run = (n, rows) => recordCoverage(dir, 'returns', round('returns', `run${n}`, rows), n);
  for (let n = 1; n < 30; n++) run(n, [row(n)]);
  assert.equal(coverageHistory(dir, 'returns', 30).length, COVERAGE_LIMITS.history);
  const r = run(COVERAGE_LIMITS.ttl + 40, [row(1)]);
  assert.equal(r.fresh, 1); assert.equal(r.history.length, 1);
  const big = run(COVERAGE_LIMITS.ttl + 41, Array.from({ length: COVERAGE_LIMITS.entries }, (_, i) => row(10 + i)));
  assert.equal(big.trimmed, 1);
  const entries = readJson(file(dir, 'returns')).entries;
  assert.equal(Object.keys(entries).length, COVERAGE_LIMITS.entries); assert.equal(entries['11:22:1'], undefined);
});

const hook = registerHooks({ resolve(name, context, next) {
  const stub = code => ({ url: 'data:text/javascript,' + encodeURIComponent(code), shortCircuit: true });
  if (name === 'electron') return stub('export const powerSaveBlocker={start:()=>1,isStarted:()=>false},safeStorage={},BrowserWindow=class{},session={};');
  if (name === './engine/browser.mjs' && context.parentURL.endsWith('/controller.mjs')) return stub(`
    export const SOURCE_URL='offline',initialize=x=>x,close=job=>globalThis.fixture160(job);`);
  return next(name, context);
} });
const { Collector } = await import('../src/controller.mjs');
hook.deregister();

test('actual controller sends unchanged export only, keeps bounded UI history and filters progress', async t => {
  const dir = profile(t);
  for (let i = 0; i < 10; i++) recordCoverage(dir, 'returns', round('returns', `r${i}`, [row(991)]));
  const c = new Collector(dir, path.join(dir, 'out'));
  clearTimeout(c.firstPoll); clearInterval(c.pollTimer); clearInterval(c.timer);
  const idle = c.snapshot().coverage;
  assert.equal(idle.returns.length, 8); assert.doesNotMatch(JSON.stringify(idle), /11:22:991|PRIVATE|entries/);
  let input, sent;
  globalThis.fixture160 = ({ runId, checkpointFile }) => writeJson(checkpointFile, input = round('returns', runId, [row(997)], { productCount: 1 }));
  t.after(() => { delete globalThis.fixture160; });
  c.sync.configured = () => true;
  c.sync.enqueue = (market, data) => { sent = structuredClone(data); return 'offline-file'; };
  assert.equal((await c.run('returns', false)).disposition, 'queued');
  assert.deepEqual(sent, input);
  c.running = true; c.autoLinks = true;
  c.dbLinks.progress = { total: 5, applied: 0, failed: 0, deferred: 3, nextRetryAt: Date.now() + 60000,
    deferredReasons: { option_busy: 3, PRIVATE: 1 }, excludedReasons: { hidden: 4, ended: 2, PRIVATE: 1 }, secret: 'PRIVATE' };
  const snap = c.snapshot();
  assert.equal(snap.coverage.returns.length, 1);
  assert.equal(snap.coverage.returns[0].fresh, 1);
  const progress = snap.server.autoLinks.progress;
  assert.doesNotMatch(JSON.stringify(progress), /PRIVATE/);
  const ui = fs.readFileSync(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const document = { getElementById: () => ({ addEventListener() {} }), querySelectorAll: () => [] };
  const funcs = vm.runInNewContext(ui + '\n;({ retrySummary, comparisonLine })', { document, window: { collector: { onChange() {}, state: () => new Promise(() => {}) } }, setInterval() {} });
  assert.match(funcs.retrySummary(progress), /재시도 보류 3개.*다른 작업 중 3.*재시도.*숨김 4.*마감 2/);
  c.dbLinks.progress = { retryDeferred: 2 };
  assert.match(funcs.retrySummary(c.snapshot().server.autoLinks.progress), /재시도 보류 2개/);
  assert.match(funcs.comparisonLine('returns', snap.coverage.returns[0]), /반품마켓.*신규 1.*재확인 대기 1/);
});
