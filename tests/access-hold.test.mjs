// 1.5.7: per-market list holds after HTTP 403/429, and access holds in stages 4-5 keep the repeat schedule.
// Real controller code (cycle, start, list hold helpers). run()/registeredStep() are recorders; electron is stubbed.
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
const { Collector, listAccessHold, noteListAccess, LIST_HOLD_FILE } = await import('../src/controller.mjs');
hook.deregister();

const H = 3600000;
const within = (promise, ms, what) => Promise.race([promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`hang: ${what}`)), ms).unref())]);
const refused = { productCount: 20, stopReason: 'listing_http_error', errors: ['목록 응답 오류: HTTP 403 /api/products'] };

function harness(config = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'access-hold-'));
  const c = new Collector(profile, path.join(profile, 'out'));
  clearInterval(c.timer); clearInterval(c.pollTimer); clearTimeout(c.firstPoll);
  Object.assign(c.config, { checkRegisteredPrices: false, collectRocketFresh: false }, config);
  const events = [];
  c.run = async source => { events.push(`run:${source}`); return { files: [`${source}.json`], disposition: 'queued', count: 3 }; };
  c.registeredStep = async trigger => { events.push(`registered:${trigger}`); };
  c.sync = Object.assign(Object.create(c.sync), { async waitForUploads() { return { status: 'confirmed' }; }, configured: () => true });
  return { c, events, profile };
}
const cleanup = h => fs.rmSync(h.profile, { recursive: true, force: true });

test('a 403/429 from a list API holds only that market and grows 1h, 2h, 4h ... capped at 24h', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'access-hold-'));
  try {
    const t0 = Date.UTC(2026, 11, 12);
    assert.equal(listAccessHold(profile, 'returns', t0), null);
    const first = noteListAccess(profile, 'returns', refused, t0);
    assert.deepEqual([first.hours, first.strikes, first.status, first.until], [1, 1, 403, t0 + H]);
    assert.ok(listAccessHold(profile, 'returns', t0 + H - 1));
    assert.equal(listAccessHold(profile, 'returns', t0 + H), null, 'expires on time');
    assert.equal(listAccessHold(profile, 'goldbox', t0), null, 'other markets are not held');
    assert.equal(noteListAccess(profile, 'returns', { ...refused, errors: ['목록 응답 오류: HTTP 429 /api/products'] }, t0 + 2 * H).hours, 2);
    let hold;
    for (let i = 0; i < 8; i++) hold = noteListAccess(profile, 'returns', refused, t0 + 3 * H);
    assert.equal(hold.hours, 24, 'capped');
    // A 0-row run without an API refusal proves nothing; a run that received the list clears the hold.
    assert.ok(noteListAccess(profile, 'returns', { productCount: 0, stopReason: 'listing_network_error', errors: [] }, t0 + 4 * H));
    assert.ok(listAccessHold(profile, 'returns', t0 + 4 * H));
    assert.equal(noteListAccess(profile, 'returns', { productCount: 900, stopReason: 'bottom_and_carousels_verified', errors: [] }, t0 + 4 * H), null);
    assert.equal(listAccessHold(profile, 'returns', t0 + 4 * H), null);
    // Other HTTP errors (e.g. 500) and non-list markets do not create holds.
    assert.equal(noteListAccess(profile, 'returns', { ...refused, errors: ['목록 응답 오류: HTTP 500 /api/products'] }, t0), null);
    assert.equal(noteListAccess(profile, 'rocketfresh', refused, t0), null);
    assert.ok(fs.existsSync(path.join(profile, 'checkpoints', LIST_HOLD_FILE)));
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

test('a held market is skipped without opening it; the other lists still run and the round is partial', async () => {
  const h = harness();
  try {
    noteListAccess(h.profile, 'returns', refused);
    await within(h.c.cycle(['returns', 'goldbox', 'specials'], false), 2000, 'cycle');
    assert.deepEqual(h.events, ['run:goldbox', 'run:specials']);
    assert.equal(h.c.state.stageHistory.returns.status, 'skipped');
    assert.match(h.c.state.stageHistory.returns.message, /HTTP 403/);
    assert.equal(h.c.state.phase, 'partial');
    assert.match(h.c.state.logs.map(l => l.message).join('\n'), /반품마켓 건너뜀 · 목록 접근 제한 대기/);
  } finally { cleanup(h); }
});

test('resume ignores the hold so a user can finish a saved partial run explicitly', async () => {
  const h = harness();
  try {
    noteListAccess(h.profile, 'returns', refused);
    await within(h.c.cycle(['returns'], true), 2000, 'cycle');
    assert.deepEqual(h.events, ['run:returns']);
  } finally { cleanup(h); }
});

test('a new stage-4 access hold ends the round as partial and keeps the repeat schedule', async () => {
  const h = harness({ sourceKey: 'all', checkRegisteredPrices: true, repeat: true, intervalMinutes: 30 });
  try {
    h.c.registeredStep = async trigger => {
      h.events.push(`registered:${trigger}`);
      h.c.setStage('registered', 'blocked', '접근 제한으로 2026-12-12T13:38:40.368Z까지 가격 점검을 쉽니다. 다음 회차 예약은 유지합니다.');
      return { blocked: true, checked: 1, errors: 1, cooldownUntil: '2026-12-12T13:38:40.368Z' };
    };
    h.c.start(false);
    const scheduled = h.c.state.nextRunAt;
    assert.equal(typeof scheduled, 'number');
    await within(h.c.running, 2000, 'round');
    assert.deepEqual(h.events, ['run:returns', 'run:goldbox', 'run:specials', 'registered:auto']);
    assert.equal(h.c.state.phase, 'partial');
    assert.equal(h.c.state.nextRunAt, scheduled, 'the next automatic round is still booked');
    assert.equal(h.c.state.stageHistory.registered.status, 'blocked');
  } finally { cleanup(h); }
});

test('a stage-4 failure that is not an access hold still stops the round', async () => {
  const h = harness({ sourceKey: 'all', checkRegisteredPrices: true, repeat: true, intervalMinutes: 30, collectRocketFresh: true });
  try {
    let fresh = 0;
    h.c.freshStep = async () => { fresh++; return { status: 'done', count: 1 }; };
    h.c.registeredStep = async trigger => {
      h.events.push(`registered:${trigger}`);
      h.c.blockStage('registered', '가격 점검 배치 일부의 저장 또는 전송 준비에 실패했습니다.');
      return { blocked: false, errors: 1 };
    };
    h.c.start(false);
    await within(h.c.running, 2000, 'round');
    assert.equal(h.c.state.phase, 'error');
    assert.equal(h.c.state.nextRunAt, null);
    assert.equal(fresh, 0, 'Fresh does not start after a real stage-4 failure');
  } finally { cleanup(h); }
});
