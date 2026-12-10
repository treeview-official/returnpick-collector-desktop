import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { ServerSync, RETRY_MINUTES } from '../src/sync.mjs';

const TOKEN = 'stage-token-0123456789abcdef0123456789';
const KIND = 'registered_price_check_v1';
const MIN = 60000;
const run = (runId = 'stage-run-1') => ({ runId, sourceUrl: 'https://pages.coupang.com/p/54908', collectionComplete: true, status: 'complete',
  productCount: 1, products: [{ productId: '1', itemId: '2', vendorItemId: '3', title: 'test', listedPrice: 1000 }] });
const check = { checkKind: KIND, runId: 'stage-check-1', status: 'partial', sourceKey: 'returns', sourceUrl: 'https://pages.coupang.com/p/54908',
  finishedAt: '2025-01-01T00:00:00.000Z', collectionComplete: false, productCount: 1, products: run().products };
const sha = body => createHash('sha256').update(body).digest('hex');
const unzip = body => JSON.parse(zlib.gunzipSync(body));
const ok = (source, saved = 1, extra = {}) => Response.json({ ok: true, source, saved, ...extra });
const pending = receipt => Response.json({ ok: false, pending: true, receipt }, { status: 202 });
const tick = () => new Promise(setImmediate);

// Injected clock, sleep and network. `respond(call, env, url, opts)` plays the server; calls record the fake time.
function setup(t, respond, { realTime = false } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-stage-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const env = { clock: 1_000_000, calls: [], cap: false, server: { serverUrl: 'https://stage.test/rp/', token: TOKEN, agent: 'pc' } };
  env.sync = new ServerSync({ profile, getServer: () => env.server, now: realTime ? Date.now : () => env.clock,
    sleep: realTime ? undefined : async ms => { await tick(); env.clock += ms; },
    fetchImpl: async (url, opts) => {
      const u = new URL(url), call = { at: env.clock, file: u.pathname.split('/').pop(), query: u.search, body: opts.body };
      env.calls.push(call);
      if (call.file === 'rp-agent.php') return Response.json({ ok: true, commands: [], capabilities: env.cap ? [KIND] : [] });
      return respond(call, env, url, opts);
    } });
  env.uploads = file => env.calls.filter(c => c.file === file);
  return env;
}
const noSecrets = (...values) => values.forEach(v => assert.ok(!JSON.stringify(v).includes(TOKEN)));

test('first attempt is immediate, then 202 pending is followed by receipt checks only, never a forced resend', async t => {
  let receipts = 0;
  const env = setup(t, call => {
    if (!call.query) return pending(sha(call.body));
    return ++receipts < 3 ? pending(call.query.slice(9)) : ok('returns', 1, { runId: 'stage-run-1' });
  });
  const file = env.sync.enqueue('returns', run()), start = env.clock, progress = [];
  const result = await env.sync.waitForUploads(file, { onWaiting: p => progress.push(p) });
  assert.equal(result.status, 'confirmed'); assert.equal(result.confirmed, 1); assert.equal(result.pending, 0);
  assert.equal(result.saved, 1); assert.equal(result.reviewed, null);
  assert.equal(fs.existsSync(file), false);
  const calls = env.uploads('rp-ingest.php');
  assert.equal(calls[0].at, start);                                   // no wait before the first attempt
  assert.equal(calls.filter(c => !c.query).length, 1);                 // payload sent once
  assert.equal(calls.filter(c => c.query.startsWith('?receipt=')).length, 3);
  for (let i = 1; i < calls.length; i++) assert.ok(calls[i].at - calls[i - 1].at >= 30000);
  assert.ok(progress.some(p => p.reason === 'db-pending' && p.pending === 1 && p.nextAttemptAt > start));
  assert.deepEqual(Object.keys(progress[0]).sort(), ['nextAttemptAt', 'pending', 'reason']);
  noSecrets(result, progress);
});

test('offline then recovery over loopback follows RETRY_MINUTES; a new enqueue does not reset the backoff', async t => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = unzip(Buffer.concat(chunks)); seen.push({ url: req.url, auth: req.headers.authorization, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, runId: body.data.runId, source: body.source, saved: body.data.productCount }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  let offline = 2;
  const env = setup(t, (call, env, url, opts) => offline-- > 0 ? Promise.reject(new TypeError('fetch failed')) : fetch(url, opts));
  env.server = { ...env.server, serverUrl: `http://127.0.0.1:${server.address().port}/rp` };
  const file = env.sync.enqueue('returns', run());
  let other, kept;
  const result = await env.sync.waitForUploads([file], { onWaiting: p => {
    if (p.reason === 'retry' && !other) { kept = env.sync.nextAttemptAt; env.clock++; other = env.sync.enqueue('goldbox', run('stage-other')); assert.equal(env.sync.nextAttemptAt, kept); }
  } });
  assert.equal(result.status, 'confirmed');
  assert.equal((await env.sync.waitForUploads(other)).status, 'confirmed');
  const at = env.uploads('rp-ingest.php').map(c => c.at);
  assert.equal(at.length, 4);                                          // 2 offline, then this file and the unrelated one
  assert.ok(at[1] - at[0] >= RETRY_MINUTES[0] * MIN && at[1] - at[0] < RETRY_MINUTES[1] * MIN);
  assert.ok(at[2] - at[1] >= RETRY_MINUTES[1] * MIN);
  assert.deepEqual(seen.map(s => s.body.data.runId), ['stage-run-1', 'stage-other']);
  assert.equal(seen[0].auth, `Bearer ${TOKEN}`);
  assert.equal(env.sync.status().failures, 0);
});

test('a flush already in progress is joined, and a file enqueued after it started is still awaited', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const env = setup(t, async call => {
    const { data } = unzip(call.body);
    if (data.runId === 'stage-run-1') await gate;
    return ok('returns', 1, { runId: data.runId });
  });
  const first = env.sync.enqueue('returns', run());
  const flight = env.sync.flush(true);
  assert.equal(env.sync.flush(), flight);                              // joins; no early "done" status
  const later = env.sync.enqueue('returns', run('stage-run-2'));
  let settled = false;
  const waiting = env.sync.waitForUploads(later).then(r => { settled = true; return r; });
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(settled, false);
  assert.equal(env.uploads('rp-ingest.php').length, 1);
  release();
  assert.equal((await flight).outbox, 1);                              // that flight never saw the later file
  const result = await waiting;
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(env.uploads('rp-ingest.php').map(c => unzip(c.body).data.runId), ['stage-run-1', 'stage-run-2']);
  assert.equal((await env.sync.waitForUploads(first)).status, 'confirmed');
});

test('unrelated files, an empty outbox, unknown paths and a restart are never counted as delivered; rejects keep the gz', async t => {
  const env = setup(t, call => {
    const { source, data } = unzip(call.body);
    return data.runId === 'stage-bad' ? Response.json({ ok: false, error: 'invalid collection' }, { status: 422 }) : ok(source, 1, { runId: data.runId });
  });
  const bad = env.sync.enqueue('returns', run('stage-bad'));
  const good = env.sync.enqueue('specials', run('stage-good'));
  const rejected = await env.sync.waitForUploads(bad);
  assert.equal(rejected.status, 'rejected'); assert.equal(rejected.rejected, 1);
  assert.match(rejected.error, /422/);
  const kept = path.join(env.sync.rejectedDir, path.basename(bad));
  assert.deepEqual(unzip(fs.readFileSync(kept)).data, run('stage-bad'));
  assert.equal((await env.sync.waitForUploads(good)).status, 'confirmed');
  assert.equal((await env.sync.waitForUploads([good, bad])).status, 'rejected');
  assert.deepEqual(env.sync.pending(), []);
  const before = env.calls.length;
  assert.equal((await env.sync.waitForUploads([])).status, 'unconfirmed');
  assert.equal((await env.sync.waitForUploads(path.join(env.sync.outboxDir, '000000000000001-never.json.gz'))).status, 'unconfirmed');
  assert.equal((await env.sync.waitForUploads(path.join(os.tmpdir(), path.basename(good)))).status, 'unconfirmed');
  assert.equal((await env.sync.waitForUploads([good, path.join(env.sync.outboxDir, 'x.json.gz')])).status, 'unconfirmed');
  const restarted = new ServerSync({ profile: path.dirname(env.sync.outboxDir), getServer: () => env.server, fetchImpl: () => assert.fail('no network') });
  assert.equal((await restarted.waitForUploads(good)).status, 'unconfirmed');
  assert.equal(env.calls.length, before);
});

test('unconfigured server, and stop during a hung request or a 30 minute backoff, return promptly', async t => {
  const off = setup(t, () => assert.fail('no network'));
  const queued = off.sync.enqueue('returns', run());
  off.server = { serverUrl: '', token: '' };
  assert.equal((await off.sync.waitForUploads(queued)).status, 'unconfigured');
  off.server = { serverUrl: 'https://stage.test/rp/', token: TOKEN, enabled: false };
  assert.equal((await off.sync.waitForUploads(queued)).status, 'unconfigured');
  assert.equal(off.calls.length, 0);

  const hung = setup(t, () => new Promise(() => {}), { realTime: true });
  const file = hung.sync.enqueue('returns', run());
  let t0 = Date.now();
  let result = await hung.sync.waitForUploads(file, { shouldStop: () => Date.now() - t0 >= 300 });
  assert.equal(result.status, 'stopped'); assert.equal(result.reason, 'uploading');
  assert.ok(Date.now() - t0 < 1000, `stop took ${Date.now() - t0} ms`);
  assert.ok(fs.existsSync(file));

  const slow = setup(t, () => assert.fail('backoff must hold'), { realTime: true });
  const later = slow.sync.enqueue('returns', run());
  slow.sync.failures = 5; slow.sync.nextAttemptAt = Date.now() + 30 * MIN;
  t0 = Date.now();
  result = await slow.sync.waitForUploads(later, { shouldStop: () => Date.now() - t0 >= 200 });
  assert.equal(result.status, 'stopped'); assert.equal(result.reason, 'retry');
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(slow.calls.length, 0);
  noSecrets(result);
});

test('odd 202/pending replies (foreign or missing receipt, mixed with ok:true) only mean waiting, never success or failure', async t => {
  const full = { ok: true, source: 'returns', saved: 9, runId: 'stage-run-1' };
  const odd = [
    () => Response.json({ ...full, pending: true, receipt: 'f'.repeat(64) }, { status: 202 }),
    () => Response.json({ ...full, pending: true }),                       // 200 + pending flag, no receipt
    () => Response.json(full, { status: 202 }),                             // 202 without pending/receipt
    () => new Response('not json', { status: 202 }),
  ];
  const env = setup(t, call => {
    const n = env.uploads('rp-ingest.php').length - 1;
    assert.equal(call.query, '');                                           // never a receipt query for an unmatched receipt
    return n < odd.length ? odd[n]() : ok('returns', 1, { runId: 'stage-run-1' });
  });
  const file = env.sync.enqueue('returns', run()), progress = [];
  const result = await env.sync.waitForUploads(file, { onWaiting: p => progress.push(p) });
  assert.equal(result.status, 'confirmed'); assert.equal(result.saved, 1);
  const at = env.uploads('rp-ingest.php').map(c => c.at);
  assert.equal(at.length, odd.length + 1);
  for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 30000 && at[i] - at[i - 1] < RETRY_MINUTES[0] * MIN);
  assert.equal(env.sync.status().failures, 0);
  assert.ok(progress.some(p => p.reason === 'db-pending'));
});

test('waiting only on a check that is not routable ticks without spinning, so timers, polls and stop still run', async t => {
  const env = setup(t, () => assert.fail('not routable'), { realTime: true });
  env.cap = true;
  await env.sync.poll({});
  const file = env.sync.enqueue('returns', check);
  env.server = { ...env.server, token: 'another-token-0123456789abcdef0123' };
  let flushes = 0, timer = false;
  const flush = env.sync.flush.bind(env.sync);
  env.sync.flush = force => { flushes++; return flush(force); };
  setTimeout(() => { timer = true; }, 50);
  const t0 = Date.now();
  const [result, commands] = await Promise.all([
    env.sync.waitForUploads(file, { shouldStop: () => Date.now() - t0 >= 600 }),
    new Promise(resolve => setTimeout(resolve, 100)).then(() => env.sync.poll({})),
  ]);
  assert.equal(result.status, 'stopped'); assert.equal(result.reason, 'capability');
  assert.ok(Date.now() - t0 < 1200);
  assert.equal(timer, true); assert.deepEqual(commands, []);
  assert.equal(flushes, 0);
  assert.equal(env.uploads('rp-registered-prices.php').length, 0);
  assert.ok(fs.existsSync(file));
});

test('a receipt for another source, run, kind or payload, or zero saved rows, is not success', async t => {
  const wrong = [
    () => ok('goldbox'), () => ok('returns', 1, { runId: 'other-run' }), () => ok('returns', 1, { kind: KIND }),
    () => ok('returns', 1, { receipt: '0'.repeat(64) }), () => ok('returns', 0),
  ];
  let fixed = false;
  const env = setup(t, () => fixed ? ok('returns', 1, { runId: 'stage-run-1' }) : wrong[env.uploads('rp-ingest.php').length - 1]());
  const file = env.sync.enqueue('returns', run());
  const stopped = await env.sync.waitForUploads(file, { shouldStop: () => env.uploads('rp-ingest.php').length >= wrong.length && !env.sync.flushing });
  assert.equal(stopped.status, 'stopped'); assert.equal(stopped.confirmed, 0); assert.equal(stopped.reason, 'retry');
  assert.equal(stopped.saved, null);
  assert.equal(env.sync.status().failures, wrong.length);
  assert.ok(fs.existsSync(file));
  assert.equal(env.sync.status().lastUploadAt, null);
  fixed = true;
  const due = env.sync.nextAttemptAt;
  assert.equal((await env.sync.waitForUploads(file)).status, 'confirmed');
  assert.ok(env.uploads('rp-ingest.php').at(-1).at >= due && due - env.uploads('rp-ingest.php').at(-2).at === RETRY_MINUTES[wrong.length - 1] * MIN); // still honours the backoff
});

test('registered checks only go to the dedicated endpoint for the advertised credential; zero saved is fine there only', async t => {
  const answers = [() => ok('returns', 0, { reviewed: 1 }), call => pending(sha(call.body)), () => ok('returns', 0, { kind: KIND, reviewed: 1 })];
  const env = setup(t, (call, env) => {
    assert.equal(call.file, 'rp-registered-prices.php');
    return answers[env.uploads(call.file).length - 1](call);
  });
  env.cap = true;
  await env.sync.poll({});
  const file = env.sync.enqueue('returns', check);
  assert.match(path.basename(file), /\.verified-[a-f0-9]{64}\.json\.gz$/);
  env.server = { ...env.server, token: 'another-token-0123456789abcdef0123' };   // credential changed: not routable
  let ticks = 0;
  const progress = [];
  const held = await env.sync.waitForUploads(file, { shouldStop: () => ++ticks > 20, onWaiting: p => progress.push(p) });
  assert.equal(held.status, 'stopped'); assert.equal(held.reason, 'capability');
  assert.equal(env.uploads('rp-registered-prices.php').length, 0);
  env.server = { ...env.server, token: TOKEN };
  const result = await env.sync.waitForUploads(file);
  assert.equal(result.status, 'confirmed');
  assert.equal(result.saved, 0); assert.equal(result.reviewed, 1);  // CAS 0-row result stays visible as zero
  const at = env.uploads('rp-registered-prices.php').map(c => c.at);
  assert.equal(at.length, 3);                                          // missing kind -> backoff, 202 -> 30 s, then receipt
  assert.ok(at[1] - at[0] >= RETRY_MINUTES[0] * MIN && at[2] - at[1] >= 30000);
  assert.equal(env.uploads('rp-ingest.php').length, 0);
  noSecrets(held, result, progress);
});
