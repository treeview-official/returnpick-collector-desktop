const $ = id => document.getElementById(id);
let state, toastTimer, queue = Promise.resolve(), serverFormDirty = false;
const labels = { idle: '준비됨', running: '수집 중', stopping: '저장 준비 중', complete: '수집 완료', partial: '부분 저장', error: '확인 필요' };
const sourceLabels = { returns: '반품마켓', goldbox: '골드박스', specials: '판매자특가', registered: '등록 링크 가격 점검', rocketfresh: '로켓프레시' };
const stamp = value => new Date(value).toLocaleString('ko-KR', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const time = value => new Date(value).toLocaleTimeString('ko-KR', { hour12: false, hour: '2-digit', minute: '2-digit' });
const stageMarkets = ['returns', 'goldbox', 'specials', 'registered', 'rocketfresh'];
const stageStatus = { waiting: 'DB 저장 대기', confirmed: '서버 저장 확인', local: '내 PC 저장', empty: '전송 생략', blocked: '확인 필요', stopped: '중지됨', skipped: '건너뜀' };
const freshEnabled = config => config.sourceKey === 'rocketfresh' || (config.sourceKey === 'all' && config.collectRocketFresh === true);
const validStage = rec => rec && stageMarkets.includes(rec.market) && Object.hasOwn(stageStatus, rec.status) ? rec : null;
function renderStage(config, busy) {
  const stage = validStage(state.stageUpload), history = state.stageHistory || {};
  const waiting = stage?.status === 'waiting';
  const records = Object.fromEntries(stageMarkets.map(market => [market, stage?.market === market ? stage : validStage(history[market])?.market === market ? history[market] : null]));
  const active = busy ? (stageMarkets.includes(state.currentSource) ? state.currentSource : waiting ? stage.market : null) : waiting ? stage.market : null;
  const all = config.sourceKey === 'all', fourth = config.checkRegisteredPrices === true, fifth = freshEnabled(config);
  const any = stageMarkets.some(market => records[market]);
  $('stage-flow').hidden = !all && !any && !active;
  document.querySelectorAll('[data-stage]').forEach(item => {
    const market = item.dataset.stage, current = active === market;
    // The running market shows its own progress unless its upload record is the live one.
    const rec = current && stage?.market !== market ? null : records[market];
    const off = ((market === 'registered' && !fourth) || (market === 'rocketfresh' && !fifth)) && !current && !rec;
    item.dataset.state = rec ? rec.status : current ? 'running' : off ? 'off' : '';
    if (current) item.setAttribute('aria-current', 'step'); else item.removeAttribute('aria-current');
    item.lastElementChild.textContent = rec ? (rec.access || stageStatus[rec.status]) : current ? (market === 'registered' ? '점검 중' : '수집 중') : off ? '꺼짐' : '';
  });
  const caption = $('stage-caption');
  caption.textContent = busy || waiting ? '진행 중인 회차' : (any ? '지난 회차 결과' : '') + (state.nextRunAt ? `${any ? ' · ' : ''}다음 수집 ${time(state.nextRunAt)} 예약` : '');
  caption.hidden = $('stage-flow').hidden || !caption.textContent;
  const line = $('stage-upload');
  line.hidden = !stage;
  line.dataset.status = stage?.status || '';
  line.textContent = stage?.access ? `${sourceLabels[stage.market]} · ${stage.message}`
    : stage ? `서버 저장 · ${sourceLabels[stage.market]} · ${stageStatus[stage.status]}${typeof stage.message === 'string' && stage.message ? ' · ' + stage.message.slice(0, 160) : ''}` : '';
  return waiting;
}
function retrySummary(p) {
  if (!p) return '';
  const count = p.deferred ?? p.retryDeferred;
  const { hidden, ended } = p.excludedReasons || {};
  const why = { option_busy: '다른 작업 중', option_unverified: '옵션 검증', offer_wait: '반품 확인', url_rejected: '주소 거절', invalid_source: '원본 오류', missing_result: '결과 없음', duplicate_result: '결과 중복', incomplete_result: '응답 누락', used_detail_missing: '반품 조건', link_unverified: '링크 검증', sync_busy: '서버 작업', worker_blocked: '발급 대기', hourly_budget_exhausted: '시간당 한도', api_cooldown: 'API 대기' };
  const reasons = Object.entries(p.deferredReasons || {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 2)
    .map(([key, n]) => `${why[key] || '기타'} ${n}`).join(', ');
  return (Number.isSafeInteger(count) ? ` · 재시도 보류 ${count.toLocaleString()}개${reasons ? ` (${reasons})` : ''}` : '')
    + (count && p.nextRetryAt > Date.now() ? ` · 재시도 ${stamp(p.nextRetryAt)}부터` : '')
    + (hidden || ended ? ` · 제외: 숨김 ${hidden || 0} / 마감 ${ended || 0}` : '');
}
function renderServer(server, config, locked) {
  const enabled = config.uploadEnabled !== false;
  const status = $('server-status');
  let text = '설정 전 · 내 PC에만 저장', tone = '';
  if (!enabled) text = '서버 자동 저장 꺼짐 · 내 PC에만 저장';
  else if (server.configured) {
    if (server.lastUploadError) { text = `업로드 재시도 대기 ${server.outbox}건 · ${server.lastUploadError}`; tone = 'warn'; }
    else if (server.awaitingDb) text = `서버 접수됨 · DB 저장 확인 대기 ${server.outbox}건`;
    else if (server.lastPollError) { text = `서버 연결 확인 필요 · ${server.lastPollError}`; tone = 'warn'; }
    else {
      text = [server.lastPollAt ? `연결됨 ${time(server.lastPollAt)}` : '연결 확인 중', server.lastUploadAt ? `마지막 업로드 ${time(server.lastUploadAt)}` : null,
        server.outbox ? `대기 ${server.outbox}건` : null].filter(Boolean).join(' · ');
      tone = server.lastPollAt ? 'ok' : '';
    }
  } else if (config.serverUrl && !server.tokenSet) text = '업로드 토큰을 입력해주세요';
  status.textContent = text; status.className = tone; status.title = text;
  const pipeline=$('preflight-status'), p=server.preflight?.progress;
  if(pipeline) {
    pipeline.hidden=!enabled;
    const auto=server.autoLinks, ap=auto?.progress;
    pipeline.textContent=auto ? '수집 → 서버 저장 · 딥링크는 따로 자동 변환 · '+(auto.running
        ? (ap ? `진행 ${(ap.applied+ap.failed).toLocaleString()}/${ap.total.toLocaleString()}개 · 반영 ${ap.applied.toLocaleString()}개 · ${ap.step||''}` : '준비 중')
        : '다음 확인 '+(auto.nextAt ? new Date(auto.nextAt).toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit'}) : '-')) + retrySummary(ap || auto.last)
      : '수집 → PC 딥링크 검증 → 업로드 · PC 재시도 대기 '+(server.preflight?.waiting||0)+'개'+
      (p?' | '+sourceLabels[p.source]+' '+p.total+'개 중 재사용 '+p.reuse+'개 · 신규 발급 '+p.issued+'개 · 미통과 '+p.held+'개 '+p.note:'');
  }
  const links = server.partnerLinks;
  $('db-keys-notice').hidden=server.partnerKeysSet;
  const states = {idle:'대기 항목 없음',pending:'발급 대기',awaiting_pc:'PC 발급·결과 반영 대기',pc_offline:'발급 PC 연결 대기',cooldown:'호출 제한 대기',blocked:'API 응답 확인 필요',unavailable:'작업 확인 필요',offline:'작업 응답 없음'};
  $('partner-setup').textContent = server.partnerKeysSet ? 'PC 딥링크 발급 설정 · 키 등록됨' : 'PC 딥링크 발급 설정 · 키 등록 필요';
  const partner = $('partner-status');
  partner.hidden = !links || !Object.hasOwn(states, links.state);
  if (!partner.hidden) {
    const counts = [ ['ready','사용 중'], ['pending','대기'], ['review','검증 보류'] ]
      .filter(([key]) => Number.isSafeInteger(links[key]))
      .map(([key,label]) => `${label} ${links[key].toLocaleString()}개`);
    partner.textContent = ['기존 운영 목록 · '+states[links.state], ...counts].join(' · ');
  }
  $('save-target').textContent = enabled && server.configured ? '내 PC + 서버 DB에 저장' : '내 PC에 저장';
  if (!serverFormDirty) {
    $('server-url').value = config.serverUrl || '';
    $('server-agent').value = config.agent || '';
    $('server-token').placeholder = server.tokenSet ? '저장됨 (바꿀 때만 입력)' : '서버에서 발급한 업로드 토큰';
  }
  $('server-test').disabled = $('server-flush').disabled = $('server-latest').disabled = !enabled || !server.configured || locked;
  $('server-enabled').checked = enabled; $('server-enabled').disabled = locked;
  $('server-fields').disabled = locked;
  const note = $('server-note');
  note.hidden = !locked && enabled && server.configured;
  note.textContent = locked ? '실행 중에는 서버 설정을 바꿀 수 없습니다. 중지한 뒤 변경하세요.' : !enabled ? '꺼져 있어 결과를 내 PC에만 저장합니다. 3개 모두·4·5단계도 서버 없이 진행합니다.' : '서버 설정 전에는 3개 모두·4단계 회차가 시작되지 않습니다. 단독 수집과 수동 가격 점검은 내 PC에 저장합니다.';
}
function comparisonLine(market, row) {
  const n = value => value.toLocaleString('ko-KR');
  const mode = row.pageOnly ? `페이지 관측 ${n(row.count)} · 누락 판정 안 함` : `${n(row.before)} → ${n(row.count)}`;
  return `${sourceLabels[market]} · ${stamp(row.at)} · ${row.alert ? '변동 주의 · ' : ''}${mode} · 신규 ${n(row.fresh)}`
    + (row.legacy ? ` · 마감 전 누락 ${n(row.pending)} · 재등장 ${n(row.reappeared)} (이전 버전)`
      : ` · 정상 관측 ${n(row.observed)} · 재등장 ${n(row.reappeared)} · 명시 품절 ${n(row.soldOut)}`
        + (row.pageOnly ? '' : ` · 재확인 대기 ${n(row.pending)} · 장기 미확인 ${n(row.stale)}`)
        + (market === 'specials' || market === 'goldbox' ? ` · 특가 마감 ${n(row.ended)}` : ''))
    + (row.trimmed ? ` · 보관 한도 제외 ${n(row.trimmed)}` : '');
}
let comparisonPanel, comparisonKey;
function renderCoverage(config, busy) {
  const groups = stageMarkets.filter(m => state.coverage?.[m]?.length && (config.sourceKey === 'all' || config.sourceKey === m));
  const key = JSON.stringify([busy, groups.map(m => [m, state.coverage[m][0].runId])]);
  if (key === comparisonKey) return;
  comparisonKey = key;
  if (!groups.length) { if (comparisonPanel) comparisonPanel.hidden = true; return; }
  if (!comparisonPanel) {
    comparisonPanel = document.createElement('section');
    comparisonPanel.id = 'local-coverage';
    comparisonPanel.className = 'stage-upload';
    $('fresh-note').after(comparisonPanel);
  }
  const make = (tag, text) => { const node = document.createElement(tag); node.textContent = text; return node; };
  const children = [make('strong', '최근 옵션 비교 · 내 PC')];
  for (const market of groups) {
    const [latest, ...past] = state.coverage[market];
    const line = make('p', comparisonLine(market, latest));
    if (latest.alert) line.className = 'error';
    children.push(line);
    if (busy || !past.length) continue;
    const details = document.createElement('details');
    details.append(make('summary', `${sourceLabels[market]} 이전 ${past.length}회 기록`));
    for (const row of past) details.append(make('p', comparisonLine(market, row)));
    children.push(details);
  }
  if (!busy) children.push(make('small', '상품·아이템·판매 옵션 번호가 모두 같은 경우만 비교합니다. 전체 수집에서 3회 연속 보이지 않으면 장기 미확인으로 표시하며, 품절로 간주하지 않습니다.'));
  comparisonPanel.hidden = false;
  comparisonPanel.replaceChildren(...children);
}
function renderVersion(value) {
  const version = typeof value === 'string' ? value.trim() : '';
  const title = version ? `ReturnPick Collector v${version}` : 'ReturnPick Collector';
  const label = version ? `실행 버전 ${version}` : '버전 확인 불가';
  const badge = $('app-version'), footer = $('footer-version');
  if (badge.textContent !== label) badge.textContent = label;
  if (footer.textContent !== title) footer.textContent = title;
  if (document.title !== title) document.title = title;
}
function render(next) {
  state = next;
  renderVersion(state.appVersion);
  const { config, busy } = state;
  const stageWaiting = renderStage(config, busy);
  renderCoverage(config, busy);
  const all = config.sourceKey === 'all';
  const saved = all ? null : state.lastResults[config.sourceKey];
  document.querySelectorAll('[data-source]').forEach(button => {
    const selected = all ? (button.dataset.source !== 'rocketfresh' || config.collectRocketFresh === true) : button.dataset.source === config.sourceKey;
    button.classList.toggle('selected', selected); button.setAttribute('aria-pressed', String(selected)); button.disabled = busy || stageWaiting;
  });
  $('all').checked = all;
  $('repeat').checked = config.repeat; $('interval').value = config.intervalMinutes; $('pause').value = config.pauseMs; $('autorun').checked = config.autoRun;
  $('check-registered-prices').checked = config.checkRegisteredPrices === true;
  $('collect-rocketfresh').checked = config.collectRocketFresh === true;
  for (const id of ['all', 'repeat', 'interval', 'pause', 'choose', 'check-registered-prices', 'collect-rocketfresh']) $(id).disabled = busy || stageWaiting;
  const accessError = state.phase === 'error' && state.stageUpload?.access;
  $('status').textContent = (accessError ? '접근 제한 대기' : labels[state.phase] || state.phase) + (busy && state.currentSource && sourceLabels[state.currentSource] ? ` · ${sourceLabels[state.currentSource]}` : '');
  $('status').className = 'status ' + state.phase;
  $('action').textContent = state.lastAction;
  $('count').textContent = (state.phase === 'idle' ? (all ? Object.values(state.lastResults).reduce((sum, r) => sum + (r?.count || 0), 0) : saved?.count || 0) : state.count).toLocaleString();
  $('start').disabled = busy || stageWaiting; $('check-registered').disabled = busy || stageWaiting; $('stop').disabled = !busy && !stageWaiting && !state.nextRunAt;
  $('resume').disabled = busy || stageWaiting || !saved?.resumable;
  $('browser').disabled = !busy || stageWaiting || state.currentSource === 'registered';
  const check = state.registered?.lastRun;
  const note = $('registered-summary');
  note.hidden = !check;
  if (check) note.textContent = `최근 등록 링크 점검 · 가격 변경 ${check.changed || 0} · 동일 ${check.confirmed || 0} · 옵션 표시가만 확인 ${check.offerVerified || 0} · 미확인 ${check.skipped || 0} · 오류 ${check.errors || 0}${check.access ? ' · ' + check.access : ''}`;
  // Fresh stage notes: shared Coupang access cooldown and a connected server without rocketfresh_v1.
  const freshNote = $('fresh-note'), cooldown = state.fresh?.cooldown, cooldownUntil = cooldown?.until;
  const unsupported = freshEnabled(config) && config.uploadEnabled !== false && state.server.configured && state.server.lastPollAt && !state.server.freshSupported;
  freshNote.textContent = cooldown?.manual === true || (cooldownUntil && Date.parse(cooldownUntil) > Date.now())
    ? `${cooldown.notice} · 로켓프레시와 등록 상품 점검을 쉽니다.`
    : unsupported ? '연결된 서버가 로켓프레시 수신(rocketfresh_v1)을 지원하지 않아 5단계는 건너뜁니다. 1~4단계는 그대로 진행합니다.' : '';
  freshNote.hidden = !freshNote.textContent;
  $('activity').classList.toggle('active', busy);
  $('saved').textContent = all ? Object.entries(state.lastResults).map(([key, r]) => `${sourceLabels[key]} ${r.count.toLocaleString()}`).join(' · ') || '기록 없음'
    : saved ? `${time(saved.updatedAt)} · ${saved.complete ? '전체 수집' : '부분 결과'} ${saved.count.toLocaleString()}개` : '이 목록의 기록이 없습니다';
  $('folder').textContent = state.outputDir; $('folder').title = state.outputDir;
  $('error').hidden = !state.error; $('error').textContent = state.error || '';
  renderServer(state.server, config, busy || stageWaiting);
  $('server-required').hidden = !((all || config.checkRegisteredPrices === true) && config.uploadEnabled !== false && !state.server.configured);
  const log = $('logs');
  if (state.logs.length) {
    log.replaceChildren(...state.logs.map(entry => { const p = document.createElement('p'), t = document.createElement('time'); t.textContent = time(entry.at); p.append(t, document.createTextNode(entry.message)); return p; }));
    log.scrollTop = log.scrollHeight;
  }
  updateClocks();
}
function updateClocks() {
  if (!state) return;
  const seconds = state.startedAt ? Math.floor(((state.busy ? Date.now() : Date.parse(state.logs.at(-1)?.at || state.startedAt)) - Date.parse(state.startedAt)) / 1000) : 0;
  $('elapsed').textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(Math.max(0, seconds % 60)).padStart(2, '0')}`;
  $('next').textContent = state.nextRunAt ? time(state.nextRunAt) : '예약 없음';
}
function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 5000);
}
function action(fn) {
  queue = queue.then(fn).catch(error => toast(error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')));
}
document.querySelectorAll('[data-source]').forEach(button => button.addEventListener('click', () => action(() => window.collector.settings({ sourceKey: button.dataset.source }))));
$('all').addEventListener('change', () => action(() => window.collector.settings({ sourceKey: $('all').checked ? 'all' : 'returns' })));
for (const id of ['repeat', 'interval', 'pause']) $(id).addEventListener('change', () => action(() => window.collector.settings({ repeat: $('repeat').checked, intervalMinutes: Number($('interval').value), pauseMs: Number($('pause').value) })));
$('server-enabled').addEventListener('change', () => action(async () => { await window.collector.settings({ uploadEnabled: $('server-enabled').checked }); toast($('server-enabled').checked ? '서버 자동 저장을 켰습니다.' : '서버 자동 저장을 껐습니다. 내 PC에만 저장합니다.'); }));
$('autorun').addEventListener('change', () => action(() => window.collector.settings({ autoRun: $('autorun').checked })));
for (const id of ['server-url', 'server-token', 'server-agent']) $(id).addEventListener('input', () => { serverFormDirty = true; });
$('server-form').addEventListener('submit', event => {
  event.preventDefault();
  const value = { serverUrl: $('server-url').value.trim(), agent: $('server-agent').value.trim() || 'home-pc' };
  if ($('server-token').value.trim()) value.token = $('server-token').value.trim();
  action(async () => { await window.collector.settings(value); serverFormDirty = false; $('server-token').value = ''; render(await window.collector.state()); toast('서버 설정을 저장했습니다.'); });
});
$('server-test').addEventListener('click', () => action(async () => { const next = await window.collector.testServer(); render(next); toast(next.server.lastPollError ? '연결 실패: ' + next.server.lastPollError : '서버 연결 정상'); }));
$('server-flush').addEventListener('click', () => action(async () => { const next = await window.collector.flushOutbox(); render(next); toast(next.server.outbox ? `아직 ${next.server.outbox}건 대기 중` : next.server.preflight?.waiting ? '딥링크 확인 대기 '+next.server.preflight.waiting+'개 · PC 보관 중' : '대기 중인 업로드가 없습니다.'); }));
$('start').addEventListener('click', () => action(() => window.collector.start(false)));
$('resume').addEventListener('click', () => action(() => window.collector.start(true)));
$('check-registered-prices').addEventListener('change', () => action(() => window.collector.settings({ checkRegisteredPrices: $('check-registered-prices').checked })));
$('collect-rocketfresh').addEventListener('change', () => action(() => window.collector.settings({ collectRocketFresh: $('collect-rocketfresh').checked })));
$('check-registered').addEventListener('click', () => action(async () => { if (!state?.server.configured) toast('점검 결과는 내 PC에 저장합니다. 서버 반영은 전용 수신 기능이 연결된 경우에만 가능합니다.'); await window.collector.checkRegistered(); }));
$('stop').addEventListener('click', () => action(() => window.collector.stop()));
$('choose').addEventListener('click', () => action(() => window.collector.selectFolder()));
$('open').addEventListener('click', () => action(() => window.collector.openFolder()));
$('browser').addEventListener('click', () => action(() => window.collector.showBrowser()));
window.collector.onChange(render);
$('partner-form').addEventListener('submit', event => {
  event.preventDefault();
  action(async () => {
    const next = await window.collector.setPartnerKeys({access:$('partner-access').value.trim(),secret:$('partner-secret').value.trim()});
    $('partner-form').reset(); render(next); toast('이 PC에 파트너스 키를 저장했습니다.');
  });
});
$('server-latest').addEventListener('click', () => action(async () => {
  const count = await window.collector.queueLatest();
  toast(count ? `상품군별 최근 완료본 ${count}건을 전송 대기열에 추가했습니다.` : '저장 폴더에 이전 완료본이 없습니다.');
}));
action(async () => render(await window.collector.state()));
setInterval(updateClocks, 1000);
