(() => {
  const el=id=>document.getElementById(id);
  const labels={ready:'사용 중',pending:'미발급',needs_review:'검증 보류',removed:'목록에서 제외됨'};
  let data={rows:[]},page=0,busy=false,notice='';
  const selected=new Set();
  const size=30;
  function filtered() {
    const query=el('db-search').value.trim().toLowerCase(), filter=el('db-filter').value;
    return data.rows.filter(row=>(!filter||row.stage===filter||row.status===filter) &&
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
    const chosen=data.rows.filter(row=>selected.has(row.id));
    el('db-convert').disabled=busy||!chosen.some(row=>!row.protected&&!['applied','staged'].includes(row.stage));
    el('db-upload').disabled=busy||!chosen.some(row=>row.stage==='staged');
    el('db-message').textContent=[notice,'검색 '+rows.length.toLocaleString()+'건','선택 '+chosen.length.toLocaleString()+'건',
      '업로드 대기 '+data.rows.filter(row=>row.stage==='staged').length.toLocaleString()+'건'].filter(Boolean).join(' · ');
    el('db-rows').replaceChildren(...rows.slice(page*size,(page+1)*size).map(row=>{
      const tr=document.createElement('tr'),pick=document.createElement('input');
      pick.type='checkbox';pick.checked=selected.has(row.id);pick.disabled=busy||row.protected;
      pick.setAttribute('aria-label',row.title+' 선택');
      pick.onchange=()=>{if(pick.checked) selected.add(row.id); else selected.delete(row.id);renderList();};
      tr.insertCell().append(pick);
      const product=tr.insertCell(); product.textContent=row.title||row.id;
      const sub=document.createElement('small');sub.textContent=row.id;sub.title=row.source;product.append(sub);
      if(row.legacy) {const old=document.createElement('small');old.textContent='이전 링크 '+row.legacy;product.append(old);}
      const current=tr.insertCell();current.textContent=row.stage==='applied'?'사용 중':labels[row.status]||'확인 필요';
      current.title=(row.stage==='applied'?row.converted:row.partner)||row.source;
      const local=tr.insertCell();local.textContent=row.protected&&row.status!=='removed'?'수동 검증 완료':row.note||'—';
      if(row.converted) {const link=document.createElement('small');link.textContent=row.converted;local.append(link);}
      return tr;
    }));
  }
  async function work(action) {
    busy=true;notice={download:'운영 목록을 내려받는 중',convert:'PC에서 선택한 링크를 변환하는 중',upload:'변환한 링크를 업로드하는 중'}[action];
    renderList();
    const timer=setInterval(async()=>{try {if(busy){data=await window.collector.dbLinks('view');renderList();}} catch{}},2500);
    try {
      data=await window.collector.dbLinks(action,[...selected]);
      if(action==='download'){selected.clear();page=0;}
      notice={download:'내려받기 완료',convert:'변환 작업 종료',upload:'업로드 작업 종료'}[action];
    } catch(error) {notice=error.message.replace(/^Error invoking remote method '[^']+': Error: /,'');}
    finally {clearInterval(timer);busy=false;renderList();}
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
  el('db-stop').onclick=()=>window.collector.dbLinks('stop');
  for(const name of ['db-filter','db-search']) el(name).oninput=()=>{page=0;renderList();};
  el('db-select').onclick=()=>{for(const row of filtered()) if(!row.protected) selected.add(row.id);renderList();};
  el('db-clear').onclick=()=>{selected.clear();renderList();};
  el('db-prev').onclick=()=>{page--;renderList();};el('db-next').onclick=()=>{page++;renderList();};
  if(location.hash==='#db-links') show(true);
})();
