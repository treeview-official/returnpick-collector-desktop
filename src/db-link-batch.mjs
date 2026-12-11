import path from 'node:path';
import { readJson,writeJson } from './storage.mjs';
import { issueOnPc } from './partner-worker.mjs';
import { readLegacyLinks,matchLegacy,hasUsedContext } from './legacy-links.mjs';

const reasons = {changed:'운영 데이터 변경 · 다시 내려받기',option_busy:'다른 작업에서 처리 중',option_unverified:'상품·옵션 검증 보류',
  protected:'수동 검증 링크',sync_busy:'서버 작업 중 · 잠시 후 재시도',worker_blocked:'발급 서버 확인 필요',
  hourly_budget_exhausted:'시간당 발급 한도 도달',api_cooldown:'쿠팡 API 재시도 대기'};
export class DbLinkBatch {
  constructor(profile) {
    this.snapshotFile=path.join(profile,'db-links-snapshot.json');
    this.workFile=path.join(profile,'db-links-work.json');
    this.data=readJson(this.snapshotFile,{at:null,rows:[]});
    this.work=readJson(this.workFile,{});
    this.legacyFile=path.join(profile,'db-links-legacy.json');
    this.legacy=readJson(this.legacyFile,[]);
    this.localMode=this.legacy.length>0;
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
      return {...row, stage:work?.stage, note:work?.note, converted:work?.result?.shortenUrl};
    });
    return {at:this.data.at,legacyCount:this.legacy.length,localMode:this.localMode,
      rows:this.localMode?matchLegacy(rows,this.legacy):rows};
  }
  save(id,work) {
    this.work[id]=work;
    writeJson(this.workFile,this.work);
  }
  async run(action,ids,relay,keys,issue=issueOnPc) {
    if(action==='view') return this.view();
    if(action==='stop') { this.stopping=true; return; }
    if(this.busy) throw Error('현재 작업을 마친 뒤 다시 시도해주세요.');
    if(action==='local'||action==='all') {
      this.localMode=action==='local' && this.legacy.length>0;
      return this.view();
    }
    this.busy=true; this.stopping=false;
    try {
      if(action==='download') {
        const data=await relay(action,{});
        if(!Array.isArray(data.rows)||!Number.isSafeInteger(data.at)) throw Error('DB 목록을 확인할 수 없습니다.');
        // Keep unuploaded results, including when their source changed on the server.
        const nextWork=Object.fromEntries(Object.entries(this.work).filter(([,w])=>w.stage==='staged'));
        const present=new Set(data.rows.map(row=>row.id));
        const rows=data.rows.concat(this.data.rows.filter(row=>nextWork[row.id]&&!present.has(row.id))
          .map(row=>({...row,status:'removed',protected:false})));
        writeJson(this.snapshotFile,{at:data.at,rows});
        writeJson(this.workFile,nextWork);
        this.data={at:data.at,rows}; this.work=nextWork;
        return this.view();
      }
      if(!Array.isArray(ids)||!['convert','upload'].includes(action)) throw Error('작업을 다시 선택해주세요.');
      const selected=new Set(ids);
      for(const row of this.view().rows) {
        if(this.stopping) break;
        if(!selected.has(row.id)||row.protected) continue;
        const work=this.work[row.id];
        try {
          if(action==='upload') {
            if(work?.stage!=='staged') continue;
            await relay('upload',{id:row.id,revision:work.revision,ticket:work.ticket,result:work.result});
            this.save(row.id,{stage:'applied',note:'사이트 반영 완료',result:work.result});
          } else {
            if(work?.stage==='staged'||work?.stage==='applied') continue;
            const {ticket}=await relay('reserve',{id:row.id,revision:row.revision});
            const response=await issue(row.source,keys);
            if(response.status!==200||response.body?.rCode!=='0') {
              this.save(row.id,{stage:'error',note:'쿠팡 응답 '+response.status+' / '+(response.body?.rCode ?? '코드 없음')});
              await relay('failure',{id:row.id,revision:row.revision,ticket,retryAfter:response.retryAfter});
              break;
            }
            const result=response.body.data?.[0];
            if(!result?.shortenUrl||!result.landingUrl||result.originalUrl!==row.source) {
              this.save(row.id,{stage:'error',note:'쿠팡 응답의 원본·발급 주소 확인 필요'}); continue;
            }
            if(!hasUsedContext(row.source,result.landingUrl)) {
              this.save(row.id,{stage:'error',note:'반품 상세 조건 누락 · 업로드 보류'}); continue;
            }
            this.save(row.id,{stage:'staged',revision:row.revision,ticket,result,note:'변환 완료 · 업로드 대기'});
          }
        } catch(error) {
          const note=reasons[error.code] || error.message;
          if(action==='upload' && work?.stage==='staged' && !['changed','option_unverified','protected'].includes(error.code))
            this.save(row.id,{...work,note:'업로드 대기 · '+note});
          else this.save(row.id,{stage:'error',note});
          if(!['changed','option_busy','option_unverified','protected'].includes(error.code)) break;
        }
      }
      return this.view();
    } finally { this.busy=false; }
  }
}
