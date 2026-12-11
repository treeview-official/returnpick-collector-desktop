// Order/boundary tests for Collector.cycle(): list1 -> list2 -> list3 -> optional previous-registered check.
// The real controller code runs (cycle + confirmStage). Only the electron import is stubbed (module hook),
// run()/registeredStep() are replaced by recorders and the sync receipts are a manual fake.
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
hook.deregister();

const [L1, L2, L3] = ['returns', 'goldbox', 'specials'];
const file = source => `${source}-batch.json`;
const queued = source => ({ files: [file(source)], disposition: 'queued' });
const within = (promise, ms, what) => Promise.race([promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`hang: ${what}`)), ms).unref())]);
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

// Builds a collector whose run()/registeredStep() record into `events` and whose sync receipts are manual.
function harness(outcomes, config = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-cycle-'));
  const c = new Collector(profile, path.join(profile, 'out'));
  clearInterval(c.timer); clearInterval(c.pollTimer); clearTimeout(c.firstPoll);
  Object.assign(c.config, { checkRegisteredPrices: false }, config);
  const events = [], waits = [], receipts = new Set();
  const results = { ...outcomes };
  c.run = async (source, resume) => {
    events.push(`run:${source}${resume ? ':resume' : ''}`);
    const outcome = results[source] ?? queued(source);
    return typeof outcome === 'function' ? outcome() : outcome;
  };
  c.registeredStep = async trigger => { events.push(`registered:${trigger}`); };
  c.sync = Object.assign(Object.create(c.sync), {
    // Resolves only once every awaited file has a receipt; honours shouldStop like the real waiter.
    async waitForUploads(files, { shouldStop = () => false, onWaiting = () => {} } = {}) {
      events.push(`wait:${files.join(',')}`); waits.push(files); onWaiting();
      for (;;) {
        if (files.every(f => receipts.has(f))) return { status: 'confirmed' };
        if (shouldStop()) return { status: 'stopped' };
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    },
  });
  // A rejection receipt is modelled by overriding the next wait for that file.
  const reject = target => {
    const original = c.sync.waitForUploads;
    c.sync.waitForUploads = async (files, opts) =>
      files.includes(target) ? (events.push(`wait:${files.join(',')}`), waits.push(files), { status: 'rejected' }) : original(files, opts);
  };
  return { c, events, waits, receipts, reject, profile };
}
const cleanup = h => fs.rmSync(h.profile, { recursive: true, force: true });

test('list2 starts only after list1 receipt; list3 only after list2 receipt; unrelated receipts do not unblock', async () => {
  const h = harness({});
  const done = h.c.cycle([L1, L2, L3], false);
  await tick();
  assert.deepEqual(h.events, ['run:returns', `wait:${file(L1)}`]);
  h.receipts.add(file(L2)); h.receipts.add(file(L3));      // wrong files
  await tick();
  assert.deepEqual(h.events, ['run:returns', `wait:${file(L1)}`]);
  h.receipts.add(file(L1));
  await tick();
  assert.ok(h.events.includes('run:goldbox'));
  // list2's own receipt already exists here, so only the order of runs is pinned from now on
  await within(done, 2000, 'cycle end');
  assert.deepEqual(h.events.filter(e => e.startsWith('run:')), ['run:returns', 'run:goldbox', 'run:specials']);
  assert.ok(h.events.indexOf('run:goldbox') > h.events.indexOf(`wait:${file(L1)}`));
  assert.ok(h.events.indexOf('run:specials') > h.events.indexOf(`wait:${file(L2)}`));
  assert.ok(!h.events.includes('registered:auto'), 'previous check is off by default');
  cleanup(h);
});

test('list3 stays blocked while only list1 has a receipt', async () => {
  const h = harness({});
  h.receipts.add(file(L1));
  const done = h.c.cycle([L1, L2, L3], false);
  await tick();
  assert.deepEqual(h.events, ['run:returns', `wait:${file(L1)}`, 'run:goldbox', `wait:${file(L2)}`]);
  h.receipts.add(file(L2));
  await within(done.then(() => null, () => null), 300, 'list3 wait').catch(() => {});
  h.receipts.add(file(L3));
  await within(done, 2000, 'cycle end');
  assert.deepEqual(h.events.slice(-2), ['run:specials', `wait:${file(L3)}`]);
  cleanup(h);
});
test('wait receives only the files of that list outcome', async () => {
  const h = harness({ [L1]: { files: ['a.json', 'b.json'], disposition: 'queued' } });
  h.receipts.add('a.json'); h.receipts.add('b.json'); h.receipts.add(file(L2)); h.receipts.add(file(L3));
  await within(h.c.cycle([L1, L2, L3], false), 2000, 'cycle');
  assert.deepEqual(h.waits, [['a.json', 'b.json'], [file(L2)], [file(L3)]]);
  cleanup(h);
});

test('rejected list stops the cycle: no later list and no previous check, and it is logged', async () => {
  const h = harness({}, { checkRegisteredPrices: true });
  h.receipts.add(file(L1)); h.reject(file(L2));
  const logsBefore = h.c.state.logs.length;
  await within(h.c.cycle([L1, L2, L3], false), 2000, 'cycle');
  assert.deepEqual(h.events, ['run:returns', `wait:${file(L1)}`, 'run:goldbox', `wait:${file(L2)}`]);
  assert.ok(h.c.state.logs.length > logsBefore, 'rejection leaves a log line');
  cleanup(h);
});

test('failed run does not advance to the next list nor wait', async () => {
  const h = harness({ [L1]: { files: [], disposition: 'failed', message: 'boom' } }, { checkRegisteredPrices: true });
  await within(h.c.cycle([L1, L2, L3], false), 2000, 'cycle');
  assert.deepEqual(h.events, ['run:returns']);
  cleanup(h);
});

test('zero-file, local and empty outcomes skip the wait without hanging', async () => {
  const h = harness({
    [L1]: { files: [], disposition: 'empty' },
    [L2]: { files: [], disposition: 'local' },
    [L3]: { files: [], disposition: 'queued' },          // nothing actually enqueued: nothing to wait for
  }, { checkRegisteredPrices: true });
  await within(h.c.cycle([L1, L2, L3], false), 2000, 'cycle with no receipts');
  assert.deepEqual(h.events.filter(e => e.startsWith('run:') || e.startsWith('registered:')),
    ['run:returns', 'run:goldbox', 'run:specials', 'registered:auto']);
  assert.ok(h.waits.every(files => files.length === 0), 'never waits on a file that was not enqueued');
  cleanup(h);
});

test('explicit stop while waiting ends the cycle: nothing later runs', async () => {
  const h = harness({}, { checkRegisteredPrices: true });
  const done = h.c.cycle([L1, L2, L3], false);
  await tick();
  h.c.stopRequested = true;
  await within(done, 2000, 'stop while waiting');
  assert.deepEqual(h.events, ['run:returns', `wait:${file(L1)}`]);
  cleanup(h);
});

test('stop requested before start runs nothing', async () => {
  const h = harness({}, { checkRegisteredPrices: true });
  h.c.stopRequested = true;
  await within(h.c.cycle([L1, L2, L3], false), 2000, 'cycle');
  assert.deepEqual(h.events, []);
  cleanup(h);
});

test('previous check runs last, after list3 is confirmed, and only when enabled', async () => {
  const h = harness({}, { checkRegisteredPrices: true });
  [L1, L2].forEach(s => h.receipts.add(file(s)));
  const done = h.c.cycle([L1, L2, L3], false);
  await tick();
  assert.deepEqual(h.events.at(-2), 'run:specials');
  assert.ok(!h.events.includes('registered:auto'), 'not before list3 receipt');
  h.receipts.add(file(L3));
  await within(done, 2000, 'cycle');
  assert.deepEqual(h.events.slice(-2), [`wait:${file(L3)}`, 'registered:auto']);
  assert.equal(h.events.filter(e => e === 'registered:auto').length, 1);
  cleanup(h);
});

test('previous check is off by default and skipped on resume', async () => {
  const off = harness({});
  [L1, L2, L3].forEach(s => off.receipts.add(file(s)));
  await within(off.c.cycle([L1, L2, L3], false), 2000, 'cycle');
  assert.ok(!off.events.some(e => e.startsWith('registered:')));
  cleanup(off);

  const resumed = harness({}, { checkRegisteredPrices: true });
  resumed.receipts.add(file(L1));
  await within(resumed.c.cycle([L1], true), 2000, 'resume');
  assert.deepEqual(resumed.events.filter(e => !e.startsWith('wait:')), ['run:returns:resume']);
  cleanup(resumed);
});

test('single source: runs once, no other list, previous check only when enabled', async () => {
  const one = harness({});
  one.receipts.add(file(L2));
  await within(one.c.cycle([L2], false), 2000, 'single');
  assert.deepEqual(one.events.filter(e => e.startsWith('run:')), ['run:goldbox']);
  assert.ok(!one.events.some(e => e.startsWith('registered:')));
  cleanup(one);

  const withPrev = harness({}, { checkRegisteredPrices: true });
  withPrev.receipts.add(file(L3));
  await within(withPrev.c.cycle([L3], false), 2000, 'single+previous');
  assert.deepEqual(withPrev.events.filter(e => !e.startsWith('wait:')), ['run:specials', 'registered:auto']);
  cleanup(withPrev);
});

// Public start() preflight, scheduler and per-round accounting, without touching real profiles or market pages.
test('server-enabled sequence without credentials never opens the first market or schedules a retry', async () => {
  const h = harness({}, { sourceKey: 'all', checkRegisteredPrices: true, uploadEnabled: true, repeat: true });
  try {
    const state = h.c.start();
    assert.deepEqual(h.events, []); assert.equal(state.busy, false); assert.equal(state.nextRunAt, null);
    assert.equal(state.stageUpload.market, 'returns'); assert.equal(state.stageUpload.status, 'blocked');
    assert.match(state.error, /토큰/); assert.equal(h.c.sync.pending().length, 0);
  } finally { cleanup(h); }
});
test('explicit PC-only cycle counts current-list rows only and retains each stage disposition', async () => {
  const h = harness({ [L1]: { files: [], disposition: 'local', count: 3, partial: true }, [L2]: { files: [], disposition: 'empty', count: 0 }, [L3]: { files: [], disposition: 'local', count: 6 } }, { sourceKey: 'all', uploadEnabled: false });
  try {
    h.c.state.lastResults = Object.fromEntries([L1,L2,L3].map(k => [k, { count: 99 }]));
    h.c.start(); await h.c.running;
    assert.equal(h.c.state.count, 9); assert.equal(h.c.state.phase, 'partial'); assert.equal(h.c.state.currentSource, null);
    assert.deepEqual([L1,L2,L3].map(k=>h.c.state.stageHistory[k].status), ['local','empty','local']);
    assert.equal(h.waits.length, 0); assert.equal(h.events.length, 3);
  } finally { cleanup(h); }
});
test('in-flight stage keeps its upload destination and prevents repeat or remote duplicate starts', async () => {
  const h = harness({}, { sourceKey: 'all', uploadEnabled: true, repeat: true });
  try {
    h.c.token = 'fixture-only-no-network-909090909090'; h.c.start(); await tick();
    assert.throws(() => h.c.settings({ uploadEnabled: false }), /중지/);
    assert.throws(() => h.c.settings({ serverUrl: 'https://example.invalid/' }), /중지/);
    assert.throws(() => h.c.start(false, L2), /이미/);
    h.c.state.nextRunAt = Date.now()-1; h.c.schedule();
    assert.deepEqual(h.events, ['run:returns', `wait:${file(L1)}`]);
    const finished = h.c.running; h.c.stop(); await within(finished, 2000, 'stop');
    assert.equal(h.c.state.nextRunAt,null); assert.equal(h.c.state.stageUpload.status,'stopped');
  } finally { cleanup(h); }
});
