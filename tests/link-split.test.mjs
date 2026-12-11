// 1.5.8: collection uploads no longer wait for deep links; conversion runs separately in the background.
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
const { Collector } = await import('../src/controller.mjs');
const { LinkQueue } = await import('../src/link-queue.mjs');
hook.deregister();

const KEYS = { access: 'fixture-access', secret: 'fixture-secret' };
function make(settings = {}, prepare = () => {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'link-split-'));
  prepare(profile);
  if (Object.keys(settings).length) fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify(settings));
  const c = new Collector(profile, path.join(profile, 'out'));
  clearInterval(c.timer); clearInterval(c.pollTimer); clearTimeout(c.firstPoll);
  return { c, profile, cleanup: () => fs.rmSync(profile, { recursive: true, force: true }) };
}

test('by default uploads skip the link check; linkPreflight:true restores the 1.5.3-1.5.7 path', () => {
  const plain = make();
  const checked = make({ linkPreflight: true });
  try {
    assert.equal(plain.c.config.linkPreflight, false);
    assert.equal(plain.c.sync.linkQueue, null);
    assert.ok(checked.c.sync.linkQueue instanceof LinkQueue);
    assert.equal(checked.c.snapshot().server.autoLinks, null);
    assert.equal(typeof plain.c.snapshot().server.autoLinks, 'object');
  } finally { plain.cleanup(); checked.cleanup(); }
});

test('rows held by the old link check are set aside once and never re-uploaded; collected files stay queued', () => {
  const h = make({}, profile => {
    const outbox = path.join(profile, 'outbox');
    fs.mkdirSync(path.join(outbox, 'link-wait'), { recursive: true });
    fs.writeFileSync(path.join(outbox, 'link-wait', '1_5_a.json.gz.wait'), 'held');
    fs.writeFileSync(path.join(outbox, 'a.json.gz'), 'run');
    for (const suffix of ['.links', '.links.ready', '.links.rest']) fs.writeFileSync(path.join(outbox, 'a.json.gz' + suffix), 'x');
  });
  try {
    const names = fs.readdirSync(path.join(h.profile, 'outbox'));
    assert.ok(!names.includes('link-wait'));
    assert.ok(names.some(n => n.startsWith('link-wait-retired-')));
    assert.deepEqual(names.filter(n => n.includes('.links')), []);
    assert.deepEqual(h.c.sync.pending(), ['a.json.gz']);
  } finally { h.cleanup(); }
});

test('background conversion starts when idle, never twice at once, and waits 10 minutes before the next check', async () => {
  const h = make();
  try {
    let calls = 0, release;
    h.c.partnerKeys = KEYS;
    h.c.sync.configured = () => true;
    h.c.dbLinkAction = async action => { calls++; assert.equal(action, 'fillAll'); await new Promise(r => { release = r; }); };
    h.c.dbLinks.progress = { total: 3, applied: 2, failed: 1, calls: 1, step: '작업 완료' };
    assert.equal(h.c.maybeAutoLinks(Date.now()), null, 'first check waits a minute after start');
    h.c.nextAutoLinksAt = 0;
    const run = h.c.maybeAutoLinks(Date.now());
    assert.ok(run);
    assert.equal(h.c.maybeAutoLinks(Date.now()), null, 'single flight');
    assert.equal(h.c.snapshot().server.autoLinks.running, true);
    release(); await run;
    assert.equal(calls, 1);
    assert.equal(h.c.autoLinks, null);
    assert.ok(h.c.nextAutoLinksAt >= Date.now() + 9 * 60000);
    assert.match(h.c.state.logs.map(l => l.message).join('\n'), /딥링크 자동 변환 · 대상 3개 · 반영 2개/);
  } finally { h.cleanup(); }
});

test('no conversion without partner keys, without a server, or with the old link check on', () => {
  const none = make(); const checked = make({ linkPreflight: true });
  try {
    for (const h of [none, checked]) { h.c.nextAutoLinksAt = 0; h.c.dbLinkAction = () => assert.fail('must not start'); }
    none.c.sync.configured = () => true;
    assert.equal(none.c.maybeAutoLinks(), null, 'no keys');
    none.c.partnerKeys = KEYS; none.c.sync.configured = () => false;
    assert.equal(none.c.maybeAutoLinks(), null, 'no server');
    checked.c.partnerKeys = KEYS; checked.c.sync.configured = () => true;
    assert.equal(checked.c.maybeAutoLinks(), null, 'preflight mode');
  } finally { none.cleanup(); checked.cleanup(); }
});

test('closing the app stops the background conversion instead of blocking', async () => {
  const h = make();
  try {
    let stopped = false, release;
    h.c.partnerKeys = KEYS; h.c.sync.configured = () => true; h.c.nextAutoLinksAt = 0;
    h.c.dbLinkAction = () => new Promise(r => { release = r; });
    const realRun = h.c.dbLinks.run.bind(h.c.dbLinks);
    h.c.dbLinks.run = (action, ...rest) => { if (action === 'stop') { stopped = true; release(); return; } return realRun(action, ...rest); };
    h.c.maybeAutoLinks();
    await h.c.shutdown();
    assert.equal(stopped, true);
    assert.equal(h.c.maybeAutoLinks(), null, 'nothing restarts after shutdown');
  } finally { h.cleanup(); }
});
