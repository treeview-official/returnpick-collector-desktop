// Reconcile saved Windows exports even when the Electron app was closed before uploading.
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {ServerSync} from '../src/sync.mjs';
import {SOURCES, PRODUCTION_UPLOAD} from '../src/settings.mjs';
import {readJson, writeJson} from '../src/storage.mjs';

const [profile, fallbackExports, stateDir] = process.argv.slice(2);
if (![profile,fallbackExports,stateDir].every(p=>p && path.isAbsolute(p))) throw Error('Expected absolute profile, exports and state directories');
const config = readJson(path.join(profile,'settings.json'),{});
if (config.uploadEnabled === false || ('serverUrl' in config && config.serverUrl !== PRODUCTION_UPLOAD)) process.exit(0);
let token='';
for await (const chunk of process.stdin) {
  token+=chunk;
  if (token.length>300) throw Error('Invalid upload credential');
}
token=token.trim();
if (!/^[A-Za-z0-9_-]{40,128}$/.test(token)) throw Error('Missing upload credential');
const sync=new ServerSync({profile:stateDir,getServer:()=>({serverUrl:PRODUCTION_UPLOAD,token,agent:config.agent || 'home-pc'}),log:console.log});
const journal=path.join(stateDir,'queued-files.json');
const queued=readJson(journal,{});
const exportDir=config.outputDir || fallbackExports;
for (const source of SOURCES) {
  const dir=path.join(exportDir,source);
  if (!fs.existsSync(dir)) continue;
  for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
    if (!entry.isDirectory() || !/^[\w-]+$/.test(entry.name)) continue;
    const file=path.join(dir,entry.name,'products.json');
    const stat=fs.statSync(file,{throwIfNoEntry:false});
    if (!stat?.isFile()) continue;
    const key=source+'/'+entry.name;
    const version=stat.size+'-'+stat.mtimeMs;
    if (queued[key]===version) continue;
    const run=readJson(file);
    if (!run?.finishedAt || !run.productCount || run.productCount!==run.products?.length || run.runId!==entry.name) continue;
    sync.enqueue(source,run);
    queued[key]=version;
    writeJson(journal,queued);
  }
}
const deadline=Date.now()+95000;
let state=await sync.flush(true);
while (state.awaitingDb && !state.lastUploadError && Date.now()<deadline) {
  await sleep(8000);
  state=await sync.flush(true);
}
writeJson(path.join(stateDir,'last-check.json'),{checkedAt:new Date().toISOString(),pending:state.outbox,error:state.lastUploadError});
if (state.lastUploadError) process.exitCode=1;
