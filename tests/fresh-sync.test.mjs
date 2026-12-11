// 1.5.0 Rocket Fresh delivery protocol (ServerSync). Injected clock and fake fetch only; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { ServerSync, RETRY_MINUTES, FRESH_KIND } from '../src/sync.mjs';

const TOKEN = 'fresh-token-0123456789abcdef0123456789';
const PRICE = 'registered_price_check_v1';
const sha = body => createHash('sha256').update(body).digest('hex');
const unzip = body => JSON.parse(zlib.gunzipSync(body));
const tick = () => new Promise(setImmediate);
const fresh = (runId = '2026-12-03_00-00-00-000Z-rocketfresh', n = 2) => ({ sourceKey: 'rocketfresh', kind: FRESH_KIND, runId, status: 'partial',
  collectionComplete: false, stopReason: 'page_limit', productCount: n,
  products: Array.from({ length: n }, (_, i) => ({ sourceKey: 'rocketfresh', productId: String(10 + i), itemId: '2', vendorItemId: '3', listedPrice: 1000, priceBasis: 'listed' })) });
const list = (runId = 'list-run-1') => ({ runId, collectionComplete: true, status: 'complete', productCount: 1, products: [{ productId: '1', itemId: '2', vendorItemId: '3', listedPrice: 1000 }] });
const good = (call, extra = {}) => { const body = unzip(call.body); return Response.json({ ok: true, source: body.source, runId: body.data.runId, receipt: sha(call.body), kind: FRESH_KIND, saved: body.data.productCount, ...extra }); };

function setup(t, respond, caps = [FRESH_KIND]) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-fresh-sync-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const env = { clock: 1_000_000, calls: [], caps, server: { serverUrl: 'https://fresh.test/rp/', token: TOKEN, agent: 'pc' } };
  env.sync = new ServerSync({ profile, getServer: () => env.server, now: () => env.clock,
    sleep: async ms => { await tick(); env.clock += ms; },
    fetchImpl: async (url, opts) => {
      const u = new URL(url), call = { at: env.clock, file: u.pathname.split('/').pop(), query: u.search, body: opts.body, headers: opts.headers };
      env.calls.push(call);
      if (call.file === 'rp-agent.php') return Response.json({ ok: true, commands: [], capabilities: env.caps });
      return respond(call, env);
    } });
  env.ingest = () => env.calls.filter(c => c.file === 'rp-ingest.php');
  return env;
}

test('old NAS (no rocketfresh_v1), unconfigured or empty/invalid data: Fresh is never queued', async t => {
  const env = setup(t, () => { throw Error('must not send'); }, [PRICE]);
  await env.sync.poll({});
  assert.deepEqual(env.sync.capabilities, [PRICE]);
  assert.throws(() => env.sync.enqueue('rocketfresh', fresh()), /rocketfresh_v1/);
  env.caps = [FRESH_KIND]; await env.sync.poll({});
  assert.throws(() => env.sync.enqueue('rocketfresh', fresh('empty-run', 0)), /없습니다/);
  assert.throws(() => env.sync.enqueue('rocketfresh', { ...fresh(), kind: undefined }), /없습니다/);
  assert.throws(() => env.sync.enqueue('rocketfresh', { ...fresh(), productCount: 5 }), /없습니다/);
  assert.throws(() => env.sync.enqueue('rocketfresh', { ...fresh(), checkKind: PRICE }));
  env.server = { ...env.server, token: '' };
  assert.throws(() => env.sync.enqueue('rocketfresh', fresh()));
  assert.equal(env.sync.pending().length, 0);
  assert.equal(env.ingest().length, 0);
});

test('a capable server gets a gzip POST on rp-ingest.php?market=rocketfresh; only an exact receipt confirms it', async t => {
  const env = setup(t, call => good(call));
  await env.sync.poll({});
  const file = env.sync.enqueue('rocketfresh', fresh());
  assert.match(path.basename(file), /\.fresh-[a-f0-9]{64}\.json\.gz$/);
  const result = await env.sync.waitForUploads(file);
  assert.equal(result.status, 'confirmed'); assert.equal(result.saved, 2);
  const [call] = env.ingest();
  assert.equal(call.query, '?market=rocketfresh');
  assert.equal(call.headers['Content-Encoding'], 'gzip');
  const body = unzip(call.body);
  assert.equal(body.source, 'rocketfresh'); assert.equal(body.data.kind, FRESH_KIND); assert.equal(body.agent, 'pc');
  assert.equal(fs.existsSync(file), false);
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});

test('202 pending keeps the file and asks by receipt (same rp-ingest.php?receipt=<sha>) until saved', async t => {
  let polls = 0, body = null;
  const env = setup(t, call => {
    if (call.query === '?market=rocketfresh') { body = call.body; return Response.json({ ok: false, pending: true, receipt: sha(call.body) }, { status: 202 }); }
    assert.equal(call.query, `?receipt=${sha(body)}`);
    return ++polls < 2 ? Response.json({ pending: true, receipt: sha(body) }, { status: 202 }) : good({ body });
  });
  await env.sync.poll({});
  const file = env.sync.enqueue('rocketfresh', fresh());
  const result = await env.sync.waitForUploads(file);
  assert.equal(result.status, 'confirmed');
  assert.equal(env.ingest().filter(c => c.query === '?market=rocketfresh').length, 1, 'payload sent once');
  for (let i = 1; i < env.ingest().length; i++) assert.ok(env.ingest()[i].at - env.ingest()[i - 1].at >= 30000);
});

test('mismatched Fresh receipts (no kind, foreign run/receipt, saved 0) never confirm and back off', async t => {
  for (const extra of [{ kind: undefined }, { kind: null }, { runId: 'other-run' }, { receipt: 'f'.repeat(64) }, { saved: 0 }, { source: 'returns' }, { runId: undefined }, { receipt: undefined }]) {
    const env = setup(t, call => good(call, extra));
    await env.sync.poll({});
    const file = env.sync.enqueue('rocketfresh', fresh());
    await env.sync.flush(true);
    assert.equal(fs.existsSync(file), true, JSON.stringify(extra));
    assert.equal(env.sync.failures, 1); assert.equal(env.sync.nextAttemptAt, env.clock + RETRY_MINUTES[0] * 60000);
    const stopped = await env.sync.waitForUploads(file, { shouldStop: () => true });
    assert.equal(stopped.status, 'stopped');
  }
});

test('400/413/422 sets the Fresh file aside as rejected; later files still deliver', async t => {
  let first = true;
  const env = setup(t, call => first ? (first = false, Response.json({ ok: false, error: 'bad' }, { status: 422 })) : good(call));
  await env.sync.poll({});
  const a = env.sync.enqueue('rocketfresh', fresh('run-a')); env.clock++;
  const b = env.sync.enqueue('rocketfresh', fresh('run-b'));
  const ra = await env.sync.waitForUploads(a);
  assert.equal(ra.status, 'rejected');
  assert.ok(fs.existsSync(path.join(env.sync.rejectedDir, path.basename(a))));
  assert.equal((await env.sync.waitForUploads(b)).status, 'confirmed');
});

test('Fresh files stay bound to the advertising server+credential and never reach a different/old receiver', async t => {
  const env = setup(t, call => good(call));
  await env.sync.poll({});
  const file = env.sync.enqueue('rocketfresh', fresh());
  env.server = { ...env.server, token: 'another-token-0123456789abcdef0123' };
  await env.sync.poll({}); await env.sync.flush(true);
  assert.equal(env.ingest().length, 0); assert.ok(fs.existsSync(file));
  env.server = { ...env.server, token: TOKEN }; env.caps = [];
  await env.sync.poll({}); await env.sync.flush(true);
  assert.equal(env.ingest().length, 0, 'capability withdrawn: held, not sent');
  const held = await env.sync.waitForUploads(file, { shouldStop: () => true });
  assert.equal(held.reason, 'capability');
  env.caps = [FRESH_KIND]; await env.sync.poll({});
  assert.equal((await env.sync.waitForUploads(file)).status, 'confirmed');
});

test('list uploads keep their old route and receipt rules alongside Fresh', async t => {
  const env = setup(t, call => {
    const body = unzip(call.body);
    return body.source === 'rocketfresh' ? good(call) : Response.json({ ok: true, source: body.source, runId: body.data.runId, saved: 1 });
  });
  await env.sync.poll({});
  const l = env.sync.enqueue('returns', list()); env.clock++;
  const f = env.sync.enqueue('rocketfresh', fresh());
  assert.equal((await env.sync.waitForUploads([l, f])).status, 'confirmed');
  const [first, second] = env.ingest();
  assert.equal(first.query, ''); assert.equal(second.query, '?market=rocketfresh');
  // A list receipt that claims the Fresh kind is not a list receipt.
  const env2 = setup(t, call => Response.json({ ok: true, source: 'returns', runId: 'list-run-1', saved: 1, kind: FRESH_KIND }));
  const l2 = env2.sync.enqueue('returns', list());
  await env2.sync.flush(true);
  assert.ok(fs.existsSync(l2));
});
