import {identify,verifiedResponse} from './preflight.mjs';
import path from 'node:path';
import { readJson,writeJson } from './storage.mjs';
import { issueOnPc } from './partner-worker.mjs';
import { readLegacyLinks,matchLegacy,hasUsedContext } from './legacy-links.mjs';

const reasons = {already_ready:'이미 적용됨 · 다시 내려받기',changed:'운영 데이터 변경 · 다시 내려받기',option_busy:'다른 작업에서 처리 중',option_unverified:'상품·옵션 검증 보류',
  protected:'수동 검증 링크',sync_busy:'서버 작업 중 · 잠시 후 재시도',worker_blocked:'발급 서버 확인 필요',offer_wait:'반품 정보 갱신 대기',
  hourly_budget_exhausted:'시간당 발급 한도 도달',api_cooldown:'쿠팡 API 재시도 대기'};
const offerReasons={stale:'관측 72시간 경과 또는 재확인 필요',price:'반품 최저가 확인 필요',grade:'반품 등급 확인 필요',
  stock:'반품 옵션 수 확인 필요',sold_out:'품절',mismatch:'상품·옵션 번호 불일치'};
export class DbLinkBatch {
  constructor(profile,{now=Date.now,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}) {
    this.now=now;
    this.sleep=sleep;
    this.snapshotFile=path.join(profile,'db-links-snapshot.json');
    this.workFile=path.join(profile,'db-links-work.json');
    this.data=readJson(this.snapshotFile,{at:null,rows:[]});
    this.work=readJson(this.workFile,{});
    this.legacyFile=path.join(profile,'db-links-legacy.json');
    this.legacy=readJson(this.legacyFile,[]);
    this.localMode=false;
  }
  importLegacy(file) {
    if(this.busy) throw Error('현재 DB 작업을 마친 뒤 다시 시도해주세요.');
    const links=readLegacyLinks(file);
    writeJson(this.legacyFile,links);
    this.legacy=links;
    this.localMode=true;
    return this.view();
  }
  view() {
    const rows=this.data.rows.map(row=>{
      const work=this.work[row.id];
      const eligible=!row.protected && !['ready','removed','offer_wait'].includes(row.status) && !row.partner && work?.stage!=='applied';
      const note=row.optionLink?'반품 옵션 목록 · 기존 링크 재사용':row.status==='offer_wait'?offerReasons[row.offerCheck]:null;
      return {...row,eligible,optionLink:row.optionLink||(work?.stage==='applied'&&work.options),
        stage:work?.stage, note:note||work?.note, converted:work?.result?.shortenUrl};
    });
    return {progress:this.progress,at:this.data.at,legacyCount:this.legacy.length,localMode:this.localMode,
      rows:this.localMode?matchLegacy(rows,this.legacy):rows};
  }
  save(id,work) {
    this.work[id]=work;
    writeJson(this.workFile,this.work);
  }
  async waitForSlot(until) {
    const stats=this.progress;
    if(until<=this.now()||this.stopping) return;
    stats.step=({cooldown:'쿠팡 요청 제한 대기',quota:'시간당 한도 대기',pace:'다음 묶음 대기'})[stats.quota?.reason]||'발급 한도 대기';
    stats.waitUntil=until;
    while(!this.stopping && this.now()<until)
      await this.sleep(Math.min(1000,until-this.now()));
    stats.waitUntil=0;
  }
  async fill(ids,relay,keys,issue,convertOnly=false) {
    const selected=ids===null?null:new Set(ids);
    const list=this.view().rows.filter(r=>(!selected||selected.has(r.id)) && r.eligible);
    const unique=[...new Map(list.map(r=>[r.id,r])).values()];
    // Finish the durable upload queue first. Give never-issued options priority over past reviews.
    const staged=convertOnly?[]:unique.filter(r=>r.stage==='staged');
    // Never-issued options first; then deals that rotate or end soon (goldbox, specials, Fresh) before returns,
    // and returns whose offer is currently verified before the rest. Stable sort keeps the catalogue order.
    const rank=r=>({goldbox:0,specials:1,rocketfresh:2}[r.market] ?? (r.offerCheck==='verified'?3:4));
    const todo=unique.filter(r=>r.stage!=='staged').sort((a,b)=>Number(a.status==='needs_review')-Number(b.status==='needs_review')||rank(a)-rank(b));
    const stats=this.progress={total:staged.length+todo.length,applied:0,converted:0,calls:0,convertOnly,
      skipped:0,failed:0,waitUntil:0,step:'기존 발급 결과 확인'};
    const hold=(row,note)=>{
      this.work[row.id]={stage:'error',note};stats.failed++;
    };
    const upload=async row=>{
      const w=this.work[row.id];
      stats.step='검증한 링크 업로드';
      try {
        await relay('upload',{id:row.id,revision:w.revision,ticket:w.ticket,result:w.result});
        this.save(row.id,{stage:'applied',note:w.options?'반품 옵션 목록 반영 완료':'사이트 반영 완료',result:w.result,options:w.options});
        stats.applied++;
      } catch(error) {
        if(['changed','already_ready','option_unverified','protected','offer_wait'].includes(error.code)){
          hold(row,reasons[error.code]);writeJson(this.workFile,this.work);return;
        }
        this.save(row.id,{...w,note:'업로드 대기 · '+error.message});
        throw error;
      }
    };
    for(const row of staged) { if(this.stopping) break; await upload(row); }
    const groups=[];
    for(let i=0;i<todo.length;i+=10) groups.push(todo.slice(i,i+10));
    const tickets=new Map();
    let nextAt=0;
    while(groups.length && !this.stopping) {
      await this.waitForSlot(nextAt);
      if(this.stopping) break;
      stats.step='운영 링크 재확인';
      const group=groups.shift();
      const res=await relay('reserveGroup',{paced:true,rows:group.map(r=>({id:r.id,revision:r.revision,ticket:tickets.get(r.id)}))});
      stats.quota=res.quota;
      nextAt=this.now()+(res.wait||res.quota?.nextIn||0)*1000;
      if(res.wait>0) {
        groups.unshift(group);
        continue;
      }
      if(!res.tickets || !res.skip) throw Error('운영 서버의 일괄 발급 설정을 확인해주세요.');
      const active=[];
      for(const row of group) {
        const code=res.skip[row.id],ticket=res.tickets[row.id];
        if(ticket) { tickets.set(row.id,ticket); active.push(row); }
        else if(code) {
          this.work[row.id]={stage:'error',note:reasons[code]||'다시 내려받기 필요'};stats.skipped++;
        } else throw Error('발급 예약을 확인할 수 없습니다.');
      }
      writeJson(this.workFile,this.work);
      if(!active.length||this.stopping) continue;
      stats.step='PC에서 쿠팡 딥링크 발급';
      stats.calls++;
      const {status,body,retryAfter}=await issue(active.map(r=>r.source),keys);
      if(status===429 || retryAfter>0) {
        const row=active[0];
        await relay('failure',{id:row.id,revision:row.revision,ticket:tickets.get(row.id),limited:true,retryAfter});
        stats.quota={...stats.quota,reason:'cooldown'};
        nextAt=Math.max(nextAt,this.now()+(retryAfter||3600)*1000);
        groups.unshift(active);continue;
      }
      if(status===400 || (body.rCode==='400' && body.rMessage==='url convert failed')) {
        if(active.length>1) {
          const mid=Math.ceil(active.length/2);
          groups.unshift(active.slice(0,mid),active.slice(mid));
        } else {hold(active[0],'쿠팡에서 주소 변환 거절');writeJson(this.workFile,this.work);}
        continue;
      }
      if(status!==200 || body.rCode!=='0' || !Array.isArray(body.data)) throw Error('쿠팡 발급 응답 '+status+' / '+(body.rCode||'코드 없음'));
      const converted=[];
      for(const row of active) {
        const matches=body.data.filter(r=>r.originalUrl===row.source);
        const result=matches[0];
        const [productId,itemId,vendorItemId]=row.id.split(':').slice(-3);
        const item=identify(row.market,{productId,itemId,vendorItemId,originalUrl:row.source});
        const options=item&&matches.length===1&&verifiedResponse(item,result,true);
        if(options && row.offerCheck!=='verified') {
          hold(row,offerReasons[row.offerCheck]||'반품 가격·등급 재확인 필요');continue;
        }
        if(!item || matches.length!==1 || (!options&&!verifiedResponse(item,result))) {
          hold(row,result?.landingUrl&&!hasUsedContext(row.source,result.landingUrl)?
            '반품 상세 조건 누락 · 공식 옵션 링크 확인 필요':'원본·상품 옵션·딥링크 검증 보류');continue;
        }
        this.work[row.id]={stage:'staged',revision:row.revision,ticket:tickets.get(row.id),result,options,
          note:options?'반품 옵션 목록 · 서버 확인 대기':'변환 완료 · 업로드 대기'};
        converted.push(row);stats.converted++;
      }
      writeJson(this.workFile,this.work);
      if(!convertOnly) for(const row of converted) {if(this.stopping) break;await upload(row);}
    }
    stats.step=this.stopping?'작업 중지':'작업 완료';
    return this.view();
  }

  async run(action,ids,relay,keys,issue=issueOnPc) {
    if(action==='view') return this.view();
    if(action==='progress') return this.progress;
    if(action==='stop') { this.stopping=true; return; }
    if(this.busy) throw Error('현재 작업을 마친 뒤 다시 시도해주세요.');
    if(action==='local'||action==='all') {
      this.localMode=action==='local' && this.legacy.length>0;
      return this.view();
    }
    this.busy=true; this.stopping=false;
    try {
      const auto=action==='fill'||action==='fillAll';
      this.progress=null;
      if(action==='download'||auto) {
        if(action==='fillAll') this.localMode=false;
        const data=await relay('download',{});
        if(!Array.isArray(data.rows)||!Number.isSafeInteger(data.at)) throw Error('DB 목록을 확인할 수 없습니다.');
        // Keep unuploaded results, including when their source changed on the server.
        const nextWork=Object.fromEntries(Object.entries(this.work).filter(([,w])=>w.stage==='staged'));
        for(const row of data.rows) {
          const w=nextWork[row.id];
          if(w && (row.status==='ready'||row.partner||w.revision!==row.revision||w.result?.originalUrl!==row.source)) delete nextWork[row.id];
        }
        const present=new Set(data.rows.map(row=>row.id));
        const rows=data.rows.concat(this.data.rows.filter(row=>nextWork[row.id]&&!present.has(row.id))
          .map(row=>({...row,status:'removed',protected:false})));
        writeJson(this.snapshotFile,{at:data.at,rows});
        writeJson(this.workFile,nextWork);
        this.data={at:data.at,rows}; this.work=nextWork;
        if(auto) return await this.fill(action==='fillAll'?null:ids,relay,keys,issue);
        return this.view();
      }
      if(!Array.isArray(ids)||!['convert','upload'].includes(action)) throw Error('작업을 다시 선택해주세요.');
      if(action==='convert') return await this.fill(ids,relay,keys,issue,true);
      const selected=new Set(ids);
      for(const row of this.view().rows) {
        if(this.stopping) break;
        if(!selected.has(row.id)||!row.eligible||row.status==='removed') continue;
        const work=this.work[row.id];
        try {
          if(work?.stage!=='staged') continue;
          await relay('upload',{id:row.id,revision:work.revision,ticket:work.ticket,result:work.result});
          this.save(row.id,{stage:'applied',note:work.options?'반품 옵션 목록 반영 완료':'사이트 반영 완료',result:work.result,options:work.options});
        } catch(error) {
          const note=reasons[error.code] || error.message;
          if(!['changed','option_unverified','protected','already_ready','offer_wait'].includes(error.code))
            this.save(row.id,{...work,note:'업로드 대기 · '+note});
          else this.save(row.id,{stage:'error',note});
          if(!['changed','option_busy','option_unverified','protected','already_ready'].includes(error.code)) break;
        }
      }
      return this.view();
    } finally { this.busy=false; }
  }
}
