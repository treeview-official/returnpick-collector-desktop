import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { writeJson, readJson } from './storage.mjs';
import { identify, prepareLinks, preflightClient } from './preflight.mjs';
import { PRODUCTION_UPLOAD } from './settings.mjs';

const unpack = raw => JSON.parse(zlib.gunzipSync(raw,{maxOutputLength:64*1024*1024}));
const pack = value => zlib.gzipSync(JSON.stringify(value));
function atomic(file,bytes) {
  fs.writeFileSync(file+'.tmp',bytes);
  fs.renameSync(file+'.tmp',file);
}

// Freeze the exact bytes between a 202, a restart and the final receipt. A held split is
// activated only after its sibling has a confirmed receipt (or no rows passed at all).
export class LinkQueue {
  constructor(profile,getKeys,stopped=()=>false,client=preflightClient) {
    this.dir=path.join(profile,'outbox','link-wait');
    fs.mkdirSync(this.dir,{recursive:true});
    this.getKeys=getKeys;this.stopped=stopped;this.client=client;
    this.progress=null;
    this.scan();
  }
  scan() {
    this.waiting=fs.readdirSync(this.dir).filter(n=>n.endsWith('.wait')).sort();
    this.count=this.waiting.reduce((total,n)=>total+Number(n.split('_')[1]),0);
  }
  get status() {return {waiting:this.count,progress:this.progress};}
  wake(sync,force) {
    if(!this.waiting.length || sync.pending().length || this.stopped()) return;
    const now=sync.now();
    // Only reactivate one due batch; ordinary collection always has priority.
    const name=this.waiting.find(n=>(force||Number(n.split('_')[0])<=now) && sync.routable(n.split('_').slice(2).join('_').slice(0,-5)));
    if(!name) return;
    const target=path.join(sync.outboxDir,name.split('_').slice(2).join('_').slice(0,-5));
    const file=path.join(this.dir,name);
    const retry=unpack(fs.readFileSync(file));
    if(retry.data.runId.startsWith('retry-')) retry.data.finishedAt=new Date(now).toISOString();
    atomic(target,pack(retry));
    fs.unlinkSync(file);
    this.scan();
  }
  async load(sync,file,raw) {
    const server=sync.getServer();
    if(server.serverUrl!==PRODUCTION_UPLOAD) throw Error('딥링크 검증은 루팡 운영 서버 주소에서 사용할 수 있습니다.');
    const client=this.client(server,this.getKeys(),sync.fetch);
    const manifest=file+'.links';
    if(!fs.existsSync(manifest)) {
      const batch=unpack(raw);
      const result=await prepareLinks(batch,client,{now:sync.now,stopped:this.stopped,
        notify:p=>{this.progress=p;sync.changed();}});
      if(this.stopped()) throw Error('딥링크 처리 중지 · 결과는 PC에 보관됩니다.');
      const {wire,retry,at,wait,note}=result;
      const held=retry?.data.productCount||0;
      const name=held ? (at+wait*1000)+'_'+held+'_'+path.basename(file)+'.wait' : null;
      if(held) atomic(manifest+'.rest',pack(retry));
      if(wire) atomic(manifest+'.ready',pack(wire));
      writeJson(manifest,{name,held,pass:wire?.data.productCount||0,note});
      sync.log('PC 딥링크 확인 · '+batch.source+' · 업로드 대상 '+(wire?.data.productCount||0)+'개 · 보류 '+held+'개 '+note);
    }
    if(server.serverUrl!==sync.getServer().serverUrl || server.token!==sync.getServer().token || !sync.configured())
      throw Error('서버 설정이 변경되었습니다. 다시 확인합니다.');
    const meta=readJson(manifest);
    if(!meta || !Number.isInteger(meta.pass)) throw Error('딥링크 전송 기록 확인 필요');
    return {...meta,proof:client.proof,payload:meta.pass?fs.readFileSync(manifest+'.ready'):null};
  }
  // A newer observation supersedes a held copy of the same option. Original exports stay on disk.
  coalesce(file) {
    const incoming=unpack(fs.readFileSync(file));
    const seen=new Map(incoming.data.products.map(row=>[identify(incoming.source,row)?.id,Date.parse(row.observedAt||incoming.data.finishedAt)]));
    seen.delete(undefined);
    for(const name of this.waiting) {
      const priorFile=path.join(this.dir,name);
      const prior=unpack(fs.readFileSync(priorFile));
      if(prior.source!==incoming.source) continue;
      const products=prior.data.products.filter(row=>{
        const next=seen.get(identify(prior.source,row)?.id);
        return !(next>=Date.parse(row.observedAt||prior.data.finishedAt));
      });
      if(products.length===prior.data.productCount) continue;
      if(products.length) {
        const parts=name.split('_');parts[1]=String(products.length);
        atomic(path.join(this.dir,parts.join('_')),pack({...prior,data:{...prior.data,products,productCount:products.length}}));
      }
      fs.unlinkSync(priorFile);
    }
    this.scan();
  }
  finish(file,meta) {
    const manifest=file+'.links';
    if(this.waiting.length && !meta.held) this.coalesce(file);
    if(meta.held) {
      const dest=path.join(this.dir,path.basename(meta.name));
      if(fs.existsSync(manifest+'.rest')) {
        if(this.waiting.length) this.coalesce(file);
        fs.renameSync(manifest+'.rest',dest);
      }
      else if(!fs.existsSync(dest)) throw Error('보류 자료 확인 필요');
      this.scan();
    }
    fs.rmSync(file,{force:true});
    for(const suffix of ['.ready','']) fs.rmSync(manifest+suffix,{force:true});
  }
}
