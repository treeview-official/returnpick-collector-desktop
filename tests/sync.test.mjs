import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { ServerSync, endpoint, validServerUrl, RETRY_MINUTES } from '../src/sync.mjs';
import { validateSettings, defaults } from '../src/settings.mjs';

const TOKEN = 'test-token-0123456789abcdef0123456789';
test('keeps a NAS upload until MariaDB acknowledges the receipt', async () => {
  const profile = tempProfile();
  const calls = [];
  let id;
  const sync = new ServerSync({ profile, getServer: () => ({serverUrl:'https://example.org/',token:TOKEN}),
    fetchImpl: async (url, opts) => {
      calls.push(url);
      if (calls.length === 1) {
        id = createHash('sha256').update(opts.body).digest('hex');
        return Response.json({ok:false,pending:true,receipt:id},{status:202});
      }
      assert.equal(new URL(url).searchParams.get('receipt'), id);
      return Response.json({ok:true,source:'returns',saved:1});
    } });
  try {
    sync.enqueue('returns', run);
    const pending = await sync.flush(true);
    assert.equal(pending.awaitingDb, true);
    assert.equal(pending.outbox, 1);
    assert.equal(pending.lastUploadAt, null);
    assert.equal((await sync.flush(true)).outbox, 0);
    assert.equal(calls.length, 2);
  } finally { fs.rmSync(profile,{recursive:true,force:true}); }
});
async function withServer(handler, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      let body = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') body = zlib.gunzipSync(body);
      const entry = { method: req.method, url: req.url, headers: req.headers, body: body.length ? JSON.parse(body) : null };
      requests.push(entry);
      const [status, json] = handler(entry, requests.length);
      res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { return await fn(`http://127.0.0.1:${server.address().port}/project/returnpick`, requests); }
  finally { server.close(); }
}
function tempProfile() { return fs.mkdtempSync(path.join(os.tmpdir(), 'returnpick-sync-')); }
const run = { runId: '2026-11-11_01-00-00-000Z-returns', sourceUrl: 'https://pages.coupang.com/p/54908', collectionComplete: true, productCount: 1,
  products: [{ productId: '1', itemId: '2', vendorItemId: '3', title: '테스트 상품', listedPrice: 1000 }] };

test('server URL rules: https, or http only for localhost', () => {
  assert.equal(validServerUrl('https://todaykeywords.kr/project/returnpick/'), true);
  assert.equal(validServerUrl(''), true);
  assert.equal(validServerUrl('http://todaykeywords.kr/'), false);
  assert.equal(validServerUrl('https://user:pw@todaykeywords.kr/'), false);
  assert.equal(validServerUrl('http://127.0.0.1:8080/x'), true);
  assert.equal(endpoint('https://a.kr/project/returnpick', 'rp-ingest.php'), 'https://a.kr/project/returnpick/rp-ingest.php');
  assert.equal(endpoint('https://a.kr/project/returnpick/', 'rp-agent.php', 'action=poll'), 'https://a.kr/project/returnpick/rp-agent.php?action=poll');
});

test('settings accept all-source cycle, longer intervals and server options', () => {
  const s = validateSettings({ sourceKey: 'all', intervalMinutes: 180, autoRun: true, serverUrl: ' https://a.kr/rp/ ', agent: 'home-pc' });
  assert.equal(s.sourceKey, 'all'); assert.equal(s.intervalMinutes, 180); assert.equal(s.autoRun, true); assert.equal(s.serverUrl, 'https://a.kr/rp/');
  assert.throws(() => validateSettings({ intervalMinutes: 45 }));
  assert.throws(() => validateSettings({ serverUrl: 'ftp://a.kr' }));
  assert.throws(() => validateSettings({ agent: '집 PC' }));
  assert.equal(validateSettings({}, { sourceKey: 'goldbox' }).agent, defaults.agent);
});

test('upload sends gzip JSON with token and clears the outbox', async () => {
  await withServer(() => [200, { ok: true, source: 'returns', saved: 1 }], async (url, requests) => {
    const profile = tempProfile();
    const sync = new ServerSync({ profile, getServer: () => ({ serverUrl: url, token: TOKEN, agent: 'home-pc' }) });
    sync.enqueue('returns', run);
    assert.equal(sync.pending().length, 1);
    const status = await sync.flush(true);
    assert.equal(status.outbox, 0);
    assert.equal(requests[0].url, '/project/returnpick/rp-ingest.php');
    assert.equal(requests[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(requests[0].headers['content-encoding'], 'gzip');
    assert.deepEqual(requests[0].body, { agent: 'home-pc', source: 'returns', data: run });
    assert.ok(status.lastUploadAt);
    fs.rmSync(profile, { recursive: true, force: true });
  });
});

test('server outage keeps the run queued and backs off, then delivers in order', async () => {
  let down = true, clock = 1_000_000;
  await withServer(entry => down ? [503, { ok: false, error: 'maintenance' }] : [200, { ok: true, source: entry.body.source, saved: 1 }], async (url, requests) => {
    const profile = tempProfile();
    const sync = new ServerSync({ profile, now: () => clock, getServer: () => ({ serverUrl: url, token: TOKEN, agent: 'pc' }) });
    sync.enqueue('returns', run); clock++;
    sync.enqueue('goldbox', { ...run, runId: 'gold-1' });
    let status = await sync.flush(true);
    assert.equal(status.outbox, 2); assert.equal(status.failures, 1);
    assert.equal(status.nextAttemptAt, clock + RETRY_MINUTES[0] * 60000);
    await sync.flush();                       // still inside backoff window → no request
    assert.equal(requests.length, 1);
    down = false; clock += RETRY_MINUTES[0] * 60000;
    status = await sync.flush();
    assert.equal(status.outbox, 0); assert.equal(status.failures, 0);
    assert.deepEqual(requests.slice(1).map(r => r.body.source), ['returns', 'goldbox']);
    fs.rmSync(profile, { recursive: true, force: true });
  });
});

test('a payload the server rejects is set aside so later runs still upload', async () => {
  await withServer((entry, n) => n === 1 ? [400, { ok: false, error: 'bad' }] : [200, { ok: true, source: entry.body.source, saved: 1 }], async (url, requests) => {
    const profile = tempProfile();
    let clock = 1;
    const sync = new ServerSync({ profile, now: () => clock++, getServer: () => ({ serverUrl: url, token: TOKEN, agent: 'pc' }) });
    sync.enqueue('returns', run); sync.enqueue('specials', { ...run, runId: 'sp-1' });
    const status = await sync.flush(true);
    assert.equal(status.outbox, 0);
    assert.equal(fs.readdirSync(path.join(profile, 'outbox', 'rejected')).length, 1);
    // request 1 = rejected upload, 2 = error event report, 3 = second upload
    assert.ok(requests.some(r => r.url.includes('action=event') && r.body.level === 'error'));
    assert.equal(requests.filter(r => r.url.endsWith('rp-ingest.php')).length, 2);
    fs.rmSync(profile, { recursive: true, force: true });
  });
});

test('poll sends heartbeat state and returns queued commands', async () => {
  await withServer(() => [200, { ok: true, commands: [{ id: 7, command: 'run_now', source: 'all' }] }], async (url, requests) => {
    const profile = tempProfile();
    const sync = new ServerSync({ profile, getServer: () => ({ serverUrl: url, token: TOKEN, agent: 'home-pc' }) });
    const commands = await sync.poll({ phase: 'idle', count: 0 });
    assert.deepEqual(commands, [{ id: 7, command: 'run_now', source: 'all' }]);
    assert.equal(requests[0].url, '/project/returnpick/rp-agent.php?action=poll');
    assert.deepEqual(requests[0].body, { agent: 'home-pc', state: { phase: 'idle', count: 0, outbox: 0 } });
    await sync.ack(7, 'started');
    assert.deepEqual(requests[1].body, { agent: 'home-pc', id: 7, result: 'started' });
    fs.rmSync(profile, { recursive: true, force: true });
  });
});

test('nothing is sent when the server is not configured', async () => {
  const profile = tempProfile();
  let called = false;
  const sync = new ServerSync({ profile, fetchImpl: () => { called = true; }, getServer: () => ({ serverUrl: '', token: '' }) });
  assert.equal(sync.configured(), false);
  assert.deepEqual(await sync.poll({}), []);
  await sync.flush(true);
  assert.equal(called, false);
  fs.rmSync(profile, { recursive: true, force: true });
});
