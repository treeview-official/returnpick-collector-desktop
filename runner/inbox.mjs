import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { publishable } from './policy.mjs';
import { pollGoldbox } from './partners.mjs';
import { database } from './database.mjs';
import { backfill } from './backfill.mjs';
import { receiveDesktopUpload } from './desktop-uploads.mjs';
import { writeJson } from '../src/storage.mjs';
import { SOURCE_URL as returns } from '../src/engine/browser.mjs';
import { SOURCE_URL as goldbox } from '../src/engine/goldbox.mjs';
import { SOURCE_URL as specials } from '../src/engine/specials.mjs';

const urls = { returns, goldbox, specials };
export async function importSnapshot(root, source, persist) {
  if (!Object.hasOwn(urls, source)) throw Error('알 수 없는 상품군');
  const file = path.join(root, 'inbox', source, 'latest-complete.json');
  if (!fs.existsSync(file)) return 'waiting';
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const finished = Date.parse(raw.finishedAt);
  if (!publishable(raw) || !Number.isFinite(finished) || finished > Date.now() ||
      raw.sourceUrl !== urls[source] || (raw.sourceKey && raw.sourceKey !== source))
    throw Error('상품군·완료 상태·수집 시각 확인 필요');
  const output = path.join(root, 'accepted', source + '.json');
  await persist(source, raw);
  if (fs.existsSync(output)) {
    const previous = JSON.parse(fs.readFileSync(output, 'utf8'));
    if (Date.parse(previous.finishedAt) >= finished) return 'unchanged';
  }
  writeJson(output, raw);
  return 'accepted';
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = path.resolve(process.env.RP_DATA || 'collector-data');
  if (process.getuid?.() === 0) {
    const { uid, gid } = fs.statSync(root);
    if (!uid) throw Error('데이터 폴더의 일반 사용자 소유권을 확인하세요.');
    process.setgroups([]);
    process.setgid(gid);
    process.setuid(uid);
  }
  const once = process.argv.includes('--once');
  const last = new Map();
  const handled = new Map();
  const db = database(root);
  const persist = (source,data) => db.save(source,data);
  let restored = false;
  do {
    try {
      await db.ready();
      await db.drain();
      if (!restored) {
        await backfill(root,db);
        console.log('MariaDB verified', JSON.stringify(await db.counts()));
        restored = true;
      }
    } catch (e) {
      console.error('MariaDB 대기', e.code || e.message);
      if (once) { process.exitCode=2; break; }
      await sleep(60000); continue;
    }
    const workerKey=path.join(root,'.desktop-upload-worker');
    if (fs.existsSync(workerKey)) {
      try {
        const token=fs.readFileSync(workerKey,'utf8').trim();
        for (let n=0;n<12;n++) if (!await receiveDesktopUpload(db,token)) break;
      } catch(e) { console.error('Desktop upload waiting',e.message); }
    }
    for (const source of Object.keys(urls)) {
      let status;
      try {
        const file=path.join(root,'inbox',source,'latest-complete.json');
        const stat=fs.statSync(file,{bigint:true,throwIfNoEntry:false});
        const revision=stat && [stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join('/');
        if (revision && handled.get(source)===revision) continue;
        status=await importSnapshot(root, source, persist);
        if (revision) handled.set(source,revision);
        else handled.delete(source);
      }
      catch (e) { status = 'rejected: ' + e.message; if (once) process.exitCode = 2; }
      if (last.get(source) !== status) console.log(new Date().toISOString(), source, status);
      last.set(source, status);
    }
    const api = await pollGoldbox(root, {
      accessKey: process.env.COUPANG_PARTNERS_ACCESS_KEY,
      secretKey: process.env.COUPANG_PARTNERS_SECRET_KEY, persist
    });
    if (last.get('partners') !== api) console.log(new Date().toISOString(), 'partners/goldbox', api);
    last.set('partners', api);
    if (!once) await sleep(60000);
  } while (!once);
  await db.close();
}
