import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import * as returns from '../src/engine/browser.mjs';
import * as goldbox from '../src/engine/goldbox.mjs';
import * as specials from '../src/engine/specials.mjs';
import { helpers } from '../src/page-helpers.mjs';
import { readJson, writeJson } from '../src/storage.mjs';
import { ServerSync, validServerUrl } from '../src/sync.mjs';
import { accessLimit, eligible, publishable } from './policy.mjs';
import { database } from './database.mjs';
import { backfill } from './backfill.mjs';

const engines = { returns, goldbox, specials };
const sources = (process.env.RP_SOURCES || Object.keys(engines).join(',')).split(',').map(s => s.trim());
if (!sources.length || sources.some(s => !Object.hasOwn(engines, s)) || new Set(sources).size !== sources.length)
  throw Error('RP_SOURCES에는 returns,goldbox,specials 중 서로 다른 이름을 입력하세요.');
const root = path.resolve(process.env.RP_DATA || 'collector-data');
const serverUrl = process.env.RP_SERVER_URL || '';
const token = process.env.RP_INGEST_TOKEN || '';
if (!validServerUrl(serverUrl) || Boolean(token) !== Boolean(serverUrl))
  throw Error('업로드에는 HTTPS 서버 주소와 토큰이 함께 필요합니다.');
const sync = new ServerSync({ profile: root, getServer: () => ({ serverUrl, token, agent: 'nas' }), log: console.log });
const db = database(root);
const sample = process.argv.includes('--sample');
const watch = process.argv.includes('--watch');
if (watch && sample) throw Error('표본 확인은 한 번만 실행할 수 있습니다.');
const wake = new AbortController();
let stopping = false;
let activeContext;
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  stopping = true;
  wake.abort();
  activeContext?.close().catch(() => {});
});

async function collect(browser, source) {
  const dir = path.join(root, source);
  const stateFile = path.join(dir, 'state.json');
  // Invalid state must not silently clear a persistent access restriction.
  const previous = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
  if (!eligible(previous)) { if (!watch) console.log(source, previous.status, previous.nextAttempt); return false; }
  const engine = engines[source];
  const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + source;
  const checkpointFile = path.join(dir, 'checkpoint.json');
  const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
  activeContext = context;
  const page = await context.newPage();
  let restriction, job, issue;
  function observe(response) {
    const url = new URL(response.url());
    const isList = url.href === engine.SOURCE_URL ||
      (source === 'returns' && url.origin === 'https://pages.coupang.com' && /^\/api\/(products|parts\/)/.test(url.pathname)) ||
      (source === 'specials' && url.origin === 'https://www.coupang.com' && url.pathname === '/np/omp/api/getPromotion');
    if (restriction || !isList) return;
    restriction = accessLimit(response);
    if (restriction) {
      writeJson(stateFile, { ...restriction, checkedAt: new Date().toISOString() });
      void page.close().catch(() => {});
    }
  }
  context.on('response', observe);
  // Only the source listing may be used as a top-level document.
  await context.route('**/*', route => {
    const r = route.request();
    return r.isNavigationRequest() && r.resourceType() === 'document' &&
      r.frame().parentFrame() === null && r.url().split('#')[0] !== engine.SOURCE_URL
      ? route.abort() : route.continue();
  });
  try {
    job = await engine.initialize({ context: { newPage: async () => page }, helpers, checkpointFile, runId: id,
      config: { sourceUrl: engine.SOURCE_URL, scrollPixels: 650, pauseMs: 3000, bottomStableRounds: 5,
        maxActions: 12000, maxRunMinutes: 180, closeTabOnFinish: false } });
    while (!sample && !restriction && !stopping && job.status === 'running') await engine.step(job, 1);
  } catch (err) { issue = err; }
  finally {
    try {
      if (job) await engine.close(job, !!issue || stopping || sample || !!restriction);
    } finally { await context.close(); activeContext = null; }
  }
  const data = readJson(checkpointFile);
  const current = data?.runId === id ? data : null;
  const complete = !restriction && !issue && !sample && !stopping && publishable(current);
  if (current?.productCount > 0) {
    await db.save(source,{...current,collectionComplete:complete,status:complete?'complete':'partial'});
  }
  if (complete) {
    current.sourceKey = source;
    if (sync.configured()) sync.enqueue(source, current);
    writeJson(path.join(dir, 'latest-complete.json'), current);
  }
  const result = { ...(restriction || { status: complete ? 'complete' : sample && current ? 'sample' : 'partial',
    nextAttempt: Date.now() + 3600000 }), checkedAt: new Date().toISOString(), count: current?.productCount || 0,
    reason: restriction ? 'access_restricted' : issue?.message?.split('\n')[0] || current?.stopReason || null };
  writeJson(stateFile, result);
  console.log(source, JSON.stringify(result));
  return complete || result.status === 'sample';
}

const browser = await chromium.launch({ chromiumSandbox: true,
  ...(process.env.RP_BROWSER_PATH ? { executablePath: process.env.RP_BROWSER_PATH } : {}) });
try {
  await db.ready();
  await backfill(root,db);
  do {
    await db.drain();
    if (!sample) await sync.flush();
    for (const source of sources) {
      if (stopping) break;
      const ok = await collect(browser, source);
      if (!ok && !watch && !stopping) process.exitCode = 2;
      if (!sample) await sync.flush();
    }
    if (watch && !stopping) await sleep(60000, undefined, { signal: wake.signal }).catch(err => { if (!stopping) throw err; });
  } while (watch && !stopping);
} finally { await browser.close(); await db.close(); }
