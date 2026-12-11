(() => {
  const el=id=>document.getElementById(id);
  const labels={ready:'사용 중',pending:'미발급',needs_review:'검증 보류',offer_wait:'정보 갱신 대기',removed:'목록에서 제외됨'};
  let data={rows:[]},page=0,busy=false,notice='';
  const selected=new Set();
  const size=30;
  function renderProgress() {
    const p=data.progress;
    el('db-pace').hidden=!busy||!p;
    if(!p||(!busy&&notice!=='일괄 처리 결과')) return;
    const finished=(p.convertOnly?p.converted:p.applied)+p.failed+p.skipped;
    const summary=p.step+' · '+finished.toLocaleString()+' / '+p.total.toLocaleString()+'건 · '+
      (p.convertOnly?'변환 '+p.converted:'반영 '+p.applied)+'건 · 건너뜀 '+p.skipped+'건 · 보류 '+p.failed+'건 · 호출 '+p.calls+'회';
    if(el('db-summary').textContent!==summary) el('db-summary').textContent=summary;
    el('db-quota').textContent=Number.isInteger(p.quota?.remaining)?
      '최근 60분 기준 잔여 '+p.quota.remaining+' / '+p.quota.limit+'회 · 마지막 서버 확인 기준':'시간당 호출 가능 횟수 확인 중';
    const left=Math.max(0,Math.ceil((p.waitUntil-Date.now())/1000));
    el('db-next-call').textContent=left?
      Math.floor(left/60)+'분 '+String(left%60).padStart(2,'0')+'초 후 자동 재개 · '+new Date(p.waitUntil).toLocaleTimeString('ko-KR'):'';
  }
  function filtered() {
    const query=el('db-search').value.trim().toLowerCase(), filter=el('db-filter').value;
    return data.rows.filter(row=>(!filter || (filter==='options'&&row.optionLink) || (filter==='missing' && row.eligible) || row.stage===filter || (row.stage!=='applied' && row.status===filter) || (filter==='ready'&&row.stage==='applied')) &&
      (!query||(row.title+' '+row.id).toLowerCase().includes(query)));
  }
  function renderList() {
    el('db-scope').value=data.localMode?'local':'all';
    el('db-local-option').disabled=!data.legacyCount;
    el('db-open').disabled=el('db-scope').disabled=busy;
    const excluded=data.rows.filter(row=>row.status==='removed').length;
    el('db-match').textContent=data.localMode?'로컬 '+data.legacyCount+'건 · 일치 '+(data.rows.length-excluded)+'건 · 제외 '+excluded+'건':'';
    const rows=filtered(), pages=Math.max(1,Math.ceil(rows.length/size));
    page=Math.min(page,pages-1);
    el('db-date').textContent=data.at?'내려받은 시각 '+new Date(data.at*1000).toLocaleString('ko-KR'):'';
    el('db-page').textContent=(page+1)+' / '+pages;
    el('db-prev').disabled=page===0; el('db-next').disabled=page+1===pages;
    el('db-download').disabled=busy; el('db-stop').hidden=!busy;
    const eligible=data.rows.filter(row=>row.eligible), matches=rows.filter(row=>row.eligible);
    const selectable=new Set(eligible.map(row=>row.id));
    for(const id of selected) if(!selectable.has(id)) selected.delete(id);
    const chosen=eligible.filter(row=>selected.has(row.id));
    const count=matches.filter(row=>selected.has(row.id)).length;
    const scoped=!!(el('db-search').value.trim()||el('db-filter').value||data.localMode);
    el('db-all').checked=matches.length>0&&count===matches.length;
    el('db-all').indeterminate=count>0&&count<matches.length;
    el('db-all').disabled=el('db-select').disabled=busy||!matches.length;
    el('db-select').textContent=(scoped?'조회 결과 전체 선택':'미적용 전체 선택')+' ('+matches.length.toLocaleString()+')';
    el('db-clear').disabled=busy||!chosen.length;
    el('db-search').disabled=el('db-filter').disabled=busy;
    el('db-auto').disabled=busy||(!chosen.length&&scoped);
    el('db-auto').textContent=chosen.length?'선택 '+chosen.length.toLocaleString()+'건 자동 처리':scoped?'선택 항목 자동 처리':'미적용 전체 자동 처리';
    const done=data.rows.filter(row=>row.status==='ready'||row.stage==='applied').length;
    const options=data.rows.filter(row=>row.optionLink).length,waiting=data.rows.filter(row=>row.status==='offer_wait').length;
    el('db-summary').textContent=data.at?'전체 '+data.rows.length.toLocaleString()+'건　사용 중 '+done.toLocaleString()+'건 (반품 옵션 '+options.toLocaleString()+'건)　갱신 대기 '+waiting.toLocaleString()+'건　처리 대상 '+eligible.length.toLocaleString()+'건':
      '운영 DB를 내려받거나 전체 자동 처리를 시작하세요.';
    renderProgress();
    el('db-convert').disabled=busy||!chosen.some(row=>!row.protected&&!['applied','staged'].includes(row.stage));
    el('db-upload').disabled=busy||!chosen.some(row=>row.stage==='staged');
    el('db-message').textContent=[notice,'검색 '+rows.length.toLocaleString()+'건','선택 '+chosen.length.toLocaleString()+'건',
      '업로드 대기 '+data.rows.filter(row=>row.stage==='staged').length.toLocaleString()+'건'].filter(Boolean).join(' · ');
    el('db-rows').replaceChildren(...rows.slice(page*size,(page+1)*size).map(row=>{
      const tr=document.createElement('tr'),pick=document.createElement('input');
      pick.type='checkbox';pick.checked=selected.has(row.id);pick.disabled=busy||!row.eligible;
      pick.setAttribute('aria-label',row.title+' 선택');
      pick.onchange=()=>{if(pick.checked) selected.add(row.id); else selected.delete(row.id);renderList();};
      tr.insertCell().append(pick);
      const product=tr.insertCell(); product.textContent=row.title||row.id;
      const sub=document.createElement('small');sub.textContent=row.id;sub.title=row.source;product.append(sub);
      if(row.legacy) {const old=document.createElement('small');old.textContent='이전 링크 '+row.legacy;product.append(old);}
      const current=tr.insertCell();current.textContent=row.optionLink?'반품 옵션 사용 중':row.stage==='applied'?'사용 중':labels[row.status]||'확인 필요';
      current.title=(row.stage==='applied'?row.converted:row.partner)||row.source;
      const local=tr.insertCell();local.textContent=row.protected&&row.status!=='removed'?'수동 검증 완료':row.note||'—';
      if(row.converted) {const link=document.createElement('small');link.textContent=row.converted;local.append(link);}
      return tr;
    }));
  }
  async function work(action) {
    if(busy) return;
    const auto=action==='fill'||action==='fillAll';
    const ids=[...selected];
    data.progress=null;
    busy=true;notice={fill:'최신 운영 목록과 선택 항목 대조 중',fillAll:'운영 목록 전체 대조 중',download:'운영 목록을 내려받는 중',convert:'PC에서 선택한 링크를 변환하는 중',upload:'변환한 링크를 업로드하는 중'}[action];
    renderList();
    let active=true,refreshing=false;
    const timer=setInterval(async()=>{
      if(!active||refreshing) return;
      try {refreshing=true;
        const p=await window.collector.dbLinks('progress');
        if(!active||!p) return;
        if(p.waitUntil && p.waitUntil===data.progress?.waitUntil) {data.progress=p;renderProgress();return;}
        const latest=await window.collector.dbLinks('view');
        if(active){data=latest;notice='일괄 처리 중';renderList();}
      } catch{}finally{refreshing=false;}
    },1000);
    try {
      data=await window.collector.dbLinks(action,ids);
      if(action==='download'||auto){selected.clear();page=0;}
      notice=auto||action==='convert'?'일괄 처리 결과':{download:'내려받기 완료',upload:'업로드 작업 종료'}[action];
    } catch(error) {try{data=await window.collector.dbLinks('view');}catch{}notice=error.message.replace(/^Error invoking remote method '[^']+': Error: /,'');}
    finally {active=false;clearInterval(timer);busy=false;renderList();}
  }
  async function show(db) {
    el('db-screen').hidden=!db;el('collect-screen').hidden=db;
    el('db-tab').setAttribute('aria-pressed',String(db));el('collect-tab').setAttribute('aria-pressed',String(!db));
    if(db){data=await window.collector.dbLinks('view');renderList();}
  }
  el('db-tab').onclick=()=>show(true);el('collect-tab').onclick=()=>show(false);
  async function switchList(load) {
    try {
      data=await load(); selected.clear(); page=0; notice='';
      el('db-search').value='';el('db-filter').value='';
    } catch {notice='로컬 DB의 return_affiliate_links 테이블을 확인해주세요.';}
    renderList();
  }
  el('db-open').onclick=()=>switchList(()=>window.collector.openLegacy());
  el('db-scope').onchange=()=>switchList(()=>window.collector.dbLinks(el('db-scope').value));
  for(const op of ['download','convert','upload']) el('db-'+op).onclick=()=>work(op);
  el('db-auto').onclick=()=>work(selected.size?'fill':'fillAll');
  el('db-stop').onclick=()=>window.collector.dbLinks('stop');
  for(const name of ['db-filter','db-search']) el(name).oninput=()=>{page=0;notice='';selected.clear();renderList();};
  function selectMatches(checked){
    for(const row of filtered()) if(row.eligible) {if(checked) selected.add(row.id);else selected.delete(row.id);}
    renderList();
  }
  el('db-select').onclick=()=>selectMatches(true);
  el('db-all').onchange=()=>selectMatches(el('db-all').checked);
  el('db-clear').onclick=()=>{selected.clear();renderList();};
  el('db-prev').onclick=()=>{page--;renderList();};el('db-next').onclick=()=>{page++;renderList();};
  if(location.hash==='#db-links') show(true);
})();
