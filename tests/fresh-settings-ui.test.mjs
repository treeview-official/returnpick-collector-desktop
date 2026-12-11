// Settings/storage/version/UI wiring for stage 5, and preservation of a 1.4.3 profile. Fixtures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { defaults, validateSettings, COLLECTABLE, SOURCES, LABELS } from '../src/settings.mjs';
import { saveExport } from '../src/storage.mjs';

const root = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('stage 5 is opt-in; Rocket Fresh is selectable alone; list stages 1-3 are unchanged', () => {
  assert.equal(defaults.collectRocketFresh, false);
  assert.deepEqual(SOURCES, ['returns', 'goldbox', 'specials']);
  assert.deepEqual(COLLECTABLE, ['returns', 'goldbox', 'specials', 'rocketfresh']);
  assert.equal(LABELS.rocketfresh, '로켓프레시');
  assert.equal(validateSettings({ sourceKey: 'rocketfresh' }).sourceKey, 'rocketfresh');
  assert.equal(validateSettings({ collectRocketFresh: true }).collectRocketFresh, true);
  assert.equal(validateSettings({ collectRocketFresh: 'yes' }).collectRocketFresh, false);
  assert.throws(() => validateSettings({ sourceKey: 'fresh' }));
  // A stored 1.4.3 configuration keeps every value and gets stage 5 off.
  const old = { sourceKey: 'all', intervalMinutes: 120, repeat: true, pauseMs: 5000, autoRun: true, serverUrl: 'https://todaykeywords.kr/project/returnpick/collector/', agent: 'pc-1', uploadEnabled: true, checkRegisteredPrices: true };
  assert.deepEqual(validateSettings(old), { ...defaults, ...old, collectRocketFresh: false });
});

test('Fresh exports use their own folder; partial runs never write latest-complete', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-export-'));
  try {
    const folder = saveExport(dir, 'rocketfresh', { runId: 'r1-rocketfresh', collectionComplete: false, status: 'partial', productCount: 1, products: [{ productId: '1', title: '딸기, "국산"' }] });
    assert.equal(path.dirname(folder), path.join(dir, 'rocketfresh'));
    assert.ok(fs.existsSync(path.join(dir, 'rocketfresh', 'latest.json')));
    assert.ok(!fs.existsSync(path.join(dir, 'rocketfresh', 'latest-complete.json')));
    assert.throws(() => saveExport(dir, '../rocketfresh', { runId: 'x' }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a 1.4.3 profile keeps settings, token, exports, checkpoints, outbox and credentials after opening the current release', async () => {
  const electronStub = 'data:text/javascript,' + encodeURIComponent(
    'export const powerSaveBlocker={start:()=>1,isStarted:()=>false,stop(){}};' +
    // Reversible fixture "encryption" standing in for DPAPI.
    'export const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from("E"+s),decryptString:b=>{const t=Buffer.from(b).toString();if(t[0]!=="E")throw Error("bad");return t.slice(1);}};' +
    'export const BrowserWindow=class{};export const session={};');
  const hook = registerHooks({ resolve: (s, c, next) => s === 'electron' ? { url: electronStub, shortCircuit: true } : next(s, c) });
  const { Collector } = await import('../src/controller.mjs');
  hook.deregister();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-upgrade-'));
  try {
    const exportsDir = path.join(profile, 'my-exports');
    const stored = { sourceKey: 'all', intervalMinutes: 60, repeat: true, pauseMs: 3000, scrollPixels: 650, autoRun: false, serverUrl: 'https://todaykeywords.kr/project/returnpick/collector/',
      agent: 'home-pc', uploadEnabled: true, checkRegisteredPrices: true, outputDir: exportsDir };
    const token = 'legacy-dpapi-token-0123456789abcdef';
    stored.tokenEnc = Buffer.from('E' + token).toString('base64');
    fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify(stored));
    fs.mkdirSync(path.join(profile, 'checkpoints'), { recursive: true });
    fs.writeFileSync(path.join(profile, 'checkpoints', 'returns.json'), JSON.stringify({ productCount: 2, products: [{}, {}], collectionComplete: false, updatedAt: '2026-12-01T00:00:00Z' }));
    fs.mkdirSync(path.join(profile, 'outbox'), { recursive: true });
    fs.writeFileSync(path.join(profile, 'outbox', '000000000000001-old-run.json.gz'), 'x');
    fs.writeFileSync(path.join(profile, 'partner-credentials.dat'), 'opaque');
    fs.mkdirSync(path.join(exportsDir, 'returns'), { recursive: true });
    fs.writeFileSync(path.join(exportsDir, 'returns', 'latest-complete.json'), '{"kept":true}');
    const runtimeVersion = '8.7.6-qa.3'; // Deliberately unlike this release: state must reflect the executing process.
    const c = new Collector(profile, path.join(profile, 'default-out'), runtimeVersion);
    clearInterval(c.timer); clearInterval(c.pollTimer); clearTimeout(c.firstPoll);
    assert.equal(c.snapshot().appVersion, runtimeVersion);
    assert.equal(c.outputDir, exportsDir); assert.equal(c.token, token);
    assert.equal(c.config.checkRegisteredPrices, true); assert.equal(c.config.collectRocketFresh, false); assert.equal(c.config.sourceKey, 'all');
    assert.equal(c.state.lastResults.returns.count, 2); assert.equal(c.state.lastResults.rocketfresh, undefined);
    assert.equal(c.sync.pending().length, 1);
    c.settings({ collectRocketFresh: true });
    const saved = JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'));
    assert.equal(c.snapshot().appVersion, runtimeVersion);
    assert.equal(Object.hasOwn(saved, 'appVersion'), false);
    assert.equal(saved.collectRocketFresh, true); assert.equal(saved.tokenEnc, stored.tokenEnc); assert.equal(saved.token, undefined); assert.equal(saved.outputDir, exportsDir);
    assert.equal(fs.readFileSync(path.join(profile, 'partner-credentials.dat'), 'utf8'), 'opaque');
    assert.equal(fs.readFileSync(path.join(exportsDir, 'returns', 'latest-complete.json'), 'utf8'), '{"kept":true}');
    assert.ok(fs.existsSync(path.join(profile, 'outbox', '000000000000001-old-run.json.gz')));
    assert.ok(!JSON.stringify(c.snapshot()).includes(token)); assert.ok(!JSON.stringify(c.snapshot()).includes(stored.tokenEnc));
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

test('package and lock agree; the header version is not hardcoded; source and stage order stay unchanged', () => {
  const pkg = JSON.parse(read('package.json')), lock = JSON.parse(read('package-lock.json'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/); assert.equal(lock.version, pkg.version); assert.equal(lock.packages[''].version, pkg.version);
  const html = read('src/ui/index.html');
  assert.match(html, /<header>[\s\S]*?id="app-version"[^>]*>버전 확인 중<\/span>[\s\S]*?<\/header>/);
  assert.match(html, /<footer>[\s\S]*?id="footer-version"/);
  assert.doesNotMatch(html, /(?:Collector|버전)\s*v?\d+\.\d+\.\d+/);
  assert.deepEqual([...html.matchAll(/data-stage="([a-z]+)"/g)].map(m => m[1]), ['returns', 'goldbox', 'specials', 'registered', 'rocketfresh']);
  assert.deepEqual([...html.matchAll(/data-source="([a-z]+)"/g)].map(m => m[1]), ['returns', 'goldbox', 'specials', 'rocketfresh']);
  assert.match(html, /id="collect-rocketfresh" type="checkbox"/);
  assert.match(html, /connect-src 'none'/);
  const app = read('src/ui/app.js');
  assert.match(app, /stageMarkets = \['returns', 'goldbox', 'specials', 'registered', 'rocketfresh'\]/);
  assert.match(app, /skipped: '건너뜀'/);
  // The renderer bridge gained no new channel: stage 5 uses the existing settings/start IPC with fixed values.
  const preload = read('src/preload.cjs');
  assert.deepEqual([...preload.matchAll(/'collector:(\w+)'/g)].map(m => m[1]).sort(),
    ['change', 'change', 'checkRegistered', 'flushOutbox', 'openFolder', 'partnerKeys', 'queueLatest', 'selectFolder', 'settings', 'showBrowser', 'start', 'state', 'stop', 'testServer'].sort());
});
