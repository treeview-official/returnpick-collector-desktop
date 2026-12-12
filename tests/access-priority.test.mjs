// Offline stage 1/4/5 integration, presentation and price scheduling.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { registerHooks } from 'node:module';
import { accessNotice, catalogueOptions, selectOptions, runRegisteredCheck, EXPORT_FOLDER } from '../src/registered-stage.mjs';
import * as price from '../src/registered-price.mjs';
import { writeJson } from '../src/storage.mjs';

const stub = source => ({ url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true });
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'electron') return stub(`export const powerSaveBlocker={start:()=>1,isStarted:()=>false}, safeStorage={isEncryptionAvailable:()=>false}, BrowserWindow=class{}, session={};`);
  if (specifier === './engine/goldbox.mjs' && context.parentURL.endsWith('/controller.mjs')) return stub(`
    export const SOURCE_URL = 'offline';
    export function initialize(job) { return job; }
    export function close({checkpointFile,runId}) { globalThis.saveFixture(checkpointFile,runId); }
  `);
  return next(specifier, context);
} });
const { Collector, noteListAccess } = await import('../src/controller.mjs');
await import('../src/registered-browser.mjs');
hook.deregister();

function profileFor(t) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-access-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  return profile;
}
function collector(t) {
  const profile = profileFor(t);
  const c = new Collector(profile, path.join(profile, 'out'));
  clearInterval(c.timer); clearInterval(c.pollTimer); clearTimeout(c.firstPoll);
  Object.assign(c.config, { checkRegisteredPrices: true, uploadEnabled: false });
  return c;
}
const product = (n, usedLowestPrice = null) => ({ productId: '123', itemId: '456', vendorItemId: String(n), usedLowestPrice,
  originalUrl: `https://www.coupang.com/vp/products/123?itemId=456&vendorItemId=${n}` });

test('missing minimum gets the first tied returns slot only with exact IDs; regular slots and oldest-first rotation survive', () => {
  const products = [product(1, 9000), { ...product(2), originalUrl: product(1).originalUrl }, { ...product(3), soldOut: true }, product(4), product(5), product(6)];
  const { options } = catalogueOptions({ products, goldbox: { products: [product(7)] }, specials: { products: [product(8)] } });
  const ledger = { marketCursor: 1, entries: {} };
  const pick = () => selectOptions(options, ledger, 4).selected.map(o => o.product.vendorItemId);
  assert.deepEqual(pick(), ['7', '8', '4', '1']);
  for (const o of options) ledger.entries[o.key] = { a: Number(o.product.vendorItemId), s: 'unknown' };
  assert.deepEqual(pick(), ['1', '2', '3', '4']);
});

test('a security challenge in a 200 response stops immediately; both a subsequent request and a false HTTP 200 cause are excluded', async t => {
  const profile = profileFor(t), now = () => Date.UTC(2026, 11, 31, 15, 2, 3);
  let opened = 0;
  const opts = { profile, outputDir: profile, now, price, catalogueOverride: { products: [product(1), product(2)] },
    openInspector: () => ({ inspect() { opened++; return { httpStatus: 200, challenge: true }; } }) };
  const first = await runRegisteredCheck(opts);
  assert.match(first.access, /상품 상세 보안 확인 요청 · 2027-01-02 00:02:03\(한국시간\)까지/);
  const again = await runRegisteredCheck({ ...opts, catalogueOverride: null, fetchImpl: () => assert.fail('network while held') });
  assert.equal(again.blocked, true); assert.equal(again.access, first.access); assert.equal(opened, 1);
  assert.match(accessNotice({ reason: 'catalogue_429', until: now() }), /등록 목록 HTTP 429 요청 한도/);
  assert.match(accessNotice({ reason: 'rocketfresh_blocked_captcha', manual: true }), /로켓프레시 보안 확인 요청 · 수동 해제 전까지/);
});

test('a held list and shared stages render distinct Korean deadlines even after the live stage changes', async t => {
  const c = collector(t);
  noteListAccess(c.profile, 'returns', { stopReason: 'listing_http_error', errors: ['HTTP 403'] });
  const until = Date.now() + 7200000;
  writeJson(path.join(c.profile, EXPORT_FOLDER, 'state.json'), { cooldown: { reason: 'rocketfresh_blocked_http_429', until } });
  c.loadFresh = async () => ({ engine: {}, browser: {} });
  c.run = () => assert.fail('held list opened');
  const savedFetch = globalThis.fetch;
  globalThis.fetch = () => assert.fail('held catalogue opened');
  try { await c.cycle(['returns'], false, { fresh: true }); } finally { globalThis.fetch = savedFetch; }
  assert.equal(c.state.phase, 'partial');
  const cards = ['returns', 'registered', 'rocketfresh'].map(stage => ({ dataset: { stage }, removeAttribute() {}, lastElementChild: {} }));
  const nodes = {};
  const document = { querySelectorAll: selector => selector === '[data-stage]' ? cards : [], getElementById: id => nodes[id] ||= { dataset: {}, addEventListener() {} } };
  const app = fs.readFileSync(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  vm.runInNewContext(app + '\nstate = fixture; renderStage({sourceKey:"all"}, false);', { fixture: c.state, document, window: { collector: { state: () => new Promise(() => {}), onChange() {} } }, setInterval() {} });
  for (const { dataset, lastElementChild } of cards) {
    assert.match(lastElementChild.textContent, dataset.stage === 'returns' ? /목록 HTTP 403/ : /로켓프레시 HTTP 429/);
    assert.match(lastElementChild.textContent, /한국시간/);
    assert.doesNotMatch(lastElementChild.textContent, /건너뜀|확인 필요/);
  }
  assert.match(nodes['stage-upload'].textContent, /HTTP 429.*한국시간/);
});

test('successful list export logs coverage; a failed coverage write never invalidates the export', async t => {
  const c = collector(t);
  globalThis.saveFixture = (checkpoint, runId) => writeJson(checkpoint, { runId, productCount: 1, products: [product(1)], collectionComplete: true });
  t.after(() => { delete globalThis.saveFixture; });
  assert.equal((await c.run('goldbox', false)).disposition, 'local');
  assert.ok(c.state.logs.some(entry => /골드박스.*옵션 비교/.test(entry.message)));
  const file = path.join(c.profile, 'checkpoints', 'coverage-goldbox.json');
  fs.unlinkSync(file); fs.mkdirSync(file);
  assert.equal((await c.run('goldbox', false)).disposition, 'local');
  assert.ok(c.state.logs.some(entry => /목록 수집 범위 기록 실패/.test(entry.message)));
  assert.ok(fs.existsSync(path.join(c.outputDir, 'goldbox', 'latest.json')));
});
