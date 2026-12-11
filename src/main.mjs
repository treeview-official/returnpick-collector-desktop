import { app, BrowserWindow, ipcMain, dialog, shell, Menu, safeStorage } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Collector } from './controller.mjs';
import { PRODUCTION_UPLOAD } from './settings.mjs';
import { writeJson } from './storage.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const smoke = process.argv.includes('--smoke-test');
const probe = process.argv.includes('--probe-list');
const collectTest = process.argv.includes('--collect-test');
const collectAll = process.argv.includes('--collect-all');
if (smoke || probe || collectTest || collectAll) app.setPath('userData', path.join(app.getPath('temp'), `returnpick-electron-test-${process.pid}`));
const configureUpload = process.argv.includes('--configure-upload');
if (!app.requestSingleInstanceLock()) app.exit(configureUpload ? 2 : 0);
else if (configureUpload) {
  // Packaged Windows GUI executables may not inherit stdin; a one-process
  // environment variable also allows provisioning without a command-line secret.
  await app.whenReady();
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 자격 증명 암호화를 사용할 수 없습니다.');
  let token = process.env.RETURNPICK_PROVISION_TOKEN || '';
  delete process.env.RETURNPICK_PROVISION_TOKEN;
  if (!token) {
    for await (const chunk of process.stdin) {
      token += chunk;
      if (token.length > 300) throw new Error('잘못된 업로드 토큰');
    }
  }
  token = token.trim();
  if (!/^[A-Za-z0-9_-]{40,128}$/.test(token)) throw new Error('잘못된 업로드 토큰');
  const file = path.join(app.getPath('userData'), 'settings.json');
  const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  if (settings.serverUrl && settings.serverUrl !== PRODUCTION_UPLOAD && (settings.tokenEnc || settings.token))
    throw new Error('기존 서버 연결 설정을 확인해주세요.');
  settings.serverUrl = PRODUCTION_UPLOAD;
  settings.uploadEnabled = true;
  settings.tokenEnc = safeStorage.encryptString(token).toString('base64');
  delete settings.token;
  writeJson(file, settings);
  app.exit(0);
}
else {
  let window, collector, closing = false;
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.show(); } });
  await app.whenReady();
  Menu.setApplicationMenu(null);
  const runningVersion = app.getVersion();
  collector = new Collector(app.getPath('userData'), path.join(app.getPath('documents'), 'ReturnPick', 'exports'), runningVersion);
  const testMode = smoke || probe || collectTest || collectAll;
  // Windows login → start this app with --autorun. Portable builds run from a temp folder, so register the real EXE.
  const applyLoginItem = config => {
    if (!app.isPackaged || testMode) return;
    const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
    app.setLoginItemSettings({ openAtLogin: !!config.autoRun, path: exe, args: ['--autorun'] });
  };
  applyLoginItem(collector.config);
  collector.on('settings', applyLoginItem);
  window = new BrowserWindow({
    width: 1080, height: 820, minWidth: 880, minHeight: 710,
    title: `ReturnPick Collector v${runningVersion}`, backgroundColor: '#f5f7fb',
    webPreferences: { preload: path.join(here, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, backgroundThrottling: false }
  });
  const uiPath = path.join(here, 'ui', 'index.html');
  const diagnostics = app.isPackaged ? path.join(app.getPath('temp'), 'ReturnPick-Collector-tests') : path.join(app.getAppPath(), '.runtime');
  const trusted = event => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || fileURLToPath(event.senderFrame.url) !== uiPath) throw new Error('허용되지 않은 요청입니다.');
  };
  const handle = (name, fn) => ipcMain.handle('collector:' + name, async (event, ...args) => { trusted(event); return fn(...args); });
  handle('state', () => collector.snapshot());
  handle('queueLatest', () => collector.queueLatest());
  handle('settings', value => collector.settings(value));
  handle('partnerKeys', keys => collector.setPartnerKeys(keys));
  handle('dbLinks',(action,ids)=>collector.dbLinkAction(action,ids));
  handle('openLegacy',async()=>{
    const result=await dialog.showOpenDialog(window,{title:'예전 프로그램의 링크 DB 선택',properties:['openFile'],
      filters:[{name:'SQLite 데이터베이스',extensions:['sqlite','sqlite3','db']}]});
    if(result.canceled) return collector.dbLinks.view();
    return collector.dbLinks.importLegacy(result.filePaths[0]);
  });
  handle('start', resume => collector.start(resume === true));
  handle('stop', () => collector.stop());
  // Manual only, fixed action: the renderer cannot pass URLs or any argument.
  handle('checkRegistered', () => collector.checkRegistered());
  handle('showBrowser', () => collector.showBrowser());
  handle('flushOutbox', async () => { await collector.sync.flush(true); return collector.snapshot(); });
  handle('testServer', async () => { await collector.pollServer(); return collector.snapshot(); });
  handle('openFolder', async () => { fs.mkdirSync(collector.outputDir, { recursive: true }); const error = await shell.openPath(collector.outputDir); if (error) throw new Error(error); });
  handle('selectFolder', async () => {
    if (collector.running) throw new Error('수집을 중지한 뒤 폴더를 변경해주세요.');
    const result = await dialog.showOpenDialog(window, { title: '수집 결과 저장 폴더', defaultPath: collector.outputDir, properties: ['openDirectory', 'createDirectory'] });
    return result.canceled ? collector.snapshot() : collector.settings({ outputDir: result.filePaths[0] });
  });
  collector.on('change', value => { if (!window.isDestroyed()) window.webContents.send('collector:change', value); });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.on('close', async event => {
    if (closing) return;
    event.preventDefault();
    if (collector.dbLinks.busy && !collector.autoLinks) {
      await dialog.showMessageBox(window,{type:'info',message:'DB 링크 작업이 진행 중입니다. 기존 DB 링크 탭에서 처리 중지를 누른 뒤 종료해주세요.'});
      return;
    }
    if (collector.running && !smoke && !probe && !collectTest && !collectAll) {
      const answer = await dialog.showMessageBox(window, { type: 'question', buttons: ['계속 수집', '저장 후 종료'], defaultId: 0, cancelId: 0, title: '수집 중입니다', message: '수집을 중지하고 현재 결과를 저장한 뒤 종료할까요?' });
      if (answer.response === 0) return;
    }
    closing = true;
    await collector.shutdown();
    app.quit();
  });
  const openDbLinks = process.argv.includes('--db-links');
  await window.loadFile(uiPath,openDbLinks ? {hash:'db-links'} : {});
  app.on('window-all-closed', () => app.quit());
  if (!testMode && !openDbLinks && collector.config.autoRun) {
    if (process.argv.includes('--autorun')) window.minimize();
    // Give Windows networking a moment after login, then begin (repeat schedule follows the 자동 반복 option).
    setTimeout(() => {
      if (collector.running) return;
      try { collector.log('자동 실행: 수집을 시작합니다.'); collector.start(false); } catch (error) { collector.log(`자동 실행 실패: ${error.message}`); }
    }, 30000);
  }
  if (collectAll) {
    const source = 'specials', outputDir = path.join(diagnostics, 'full-live-test');
    fs.mkdirSync(outputDir, { recursive: true });
    collector.settings({ sourceKey: source, outputDir, repeat: false });
    collector.on('change', state => fs.writeFileSync(path.join(outputDir, 'progress.json'), JSON.stringify({ phase: state.phase, count: state.count, actions: state.actions, action: state.lastAction, error: state.error, checkpoint: collector.checkpoint(source) }, null, 2)));
    try {
      collector.start(false); await collector.running;
      const data = JSON.parse(fs.readFileSync(collector.checkpoint(source), 'utf8'));
      const result = { count: data.productCount, complete: data.collectionComplete, coverage: data.coverage, outputDir };
      fs.writeFileSync(path.join(outputDir, 'result.json'), JSON.stringify(result, null, 2));
      console.log('FULL_COLLECTION_RESULT', JSON.stringify(result));
      await collector.shutdown(); app.exit(data.collectionComplete ? 0 : 2);
    } catch (error) { console.error(error.message); await collector.shutdown(); app.exit(1); }
  }
  if (collectTest) {
    const source = process.argv.includes('--rocketfresh') ? 'rocketfresh' : process.argv.includes('--specials') ? 'specials' : process.argv.includes('--goldbox') ? 'goldbox' : 'returns';
    const outputDir = path.join(diagnostics, 'live-test', source);
    collector.settings({ sourceKey: source, outputDir });
    const stopAfter = state => { if (state.phase === 'running' && state.actions >= 2) collector.stop(); };
    collector.on('change', stopAfter);
    try {
      collector.start(false); await collector.running;
      if (!collector.state.count || collector.state.phase !== 'partial') throw new Error('실제 수집/중지 테스트 실패: ' + JSON.stringify(collector.snapshot()));
      const firstCount = collector.state.count;
      collector.start(true); await collector.running;
      if (collector.state.count < firstCount || collector.state.phase !== 'partial') throw new Error('이어 수집 테스트 실패');
      const result = { source, firstCount, resumedCount: collector.state.count, status: collector.state.phase, outputDir };
      fs.writeFileSync(path.join(diagnostics, `collect-test-${source}.json`), JSON.stringify(result, null, 2));
      console.log('COLLECT_TEST_OK', JSON.stringify(result));
      await collector.shutdown(); app.exit(0);
    } catch (error) { console.error(error.message); await collector.shutdown(); app.exit(1); }
  }
  if (smoke) {
    try {
      collector.dbLinks.data={at:1,rows:Array.from({length:65},(_,i)=>({
        id:String(i), title:'옵션 '+i, status:i===0?'ready':i===1?'offer_wait':'pending',optionLink:i===0,offerCheck:i===1?'price':'verified'
      }))};
      // The isolated smoke profile must never request an actual issuance.
      const originalAction=collector.dbLinkAction.bind(collector);
      collector.dbLinkAction=(action,ids)=>action==='convert'
        ? collector.dbLinks.run(action,ids,async op=>{
            if(op!=='reserveGroup') throw Error('unexpected relay action');
            return {wait:88,quota:{remaining:40,limit:100,nextIn:88,reason:'pace'}};
          },{},async()=>{throw Error('unexpected issuance');})
        : originalAction(action,ids);
      const result = await window.webContents.executeJavaScript(`(async () => {
        const state = await window.collector.state();
        await window.collector.settings({ sourceKey: 'specials' });
        const specials = (await window.collector.state()).config.sourceKey === 'specials' && document.querySelector('[data-source="specials"]');
        const registeredButton = document.getElementById('check-registered'), registeredToggle = document.getElementById('check-registered-prices');
        document.getElementById('db-tab').click();
        await window.collector.dbLinks('view');
        if (document.getElementById('db-screen').hidden || !document.getElementById('collect-screen').hidden) throw Error('DB tab unavailable');
        const dbControl=id=>document.getElementById('db-'+id);
        if(!dbControl('rows').textContent.includes('반품 옵션 사용 중') || !dbControl('rows').textContent.includes('반품 최저가 확인 필요'))
          throw Error('return option labels missing');
        dbControl('all').click();
        if(!dbControl('auto').textContent.includes('63건') || dbControl('rows').querySelectorAll('input:disabled').length!==2)
          throw Error('DB ready or protected skip failed');
        dbControl('next').click();dbControl('next').click();
        if(dbControl('rows').querySelectorAll('input:checked').length!==5) throw Error('DB select all pages failed');
        dbControl('rows').querySelector('input').click();
        if(!dbControl('all').indeterminate) throw Error('partial selection state');
        dbControl('clear').click();
        if(dbControl('all').checked || document.documentElement.scrollWidth>innerWidth) throw Error('DB controls or width failed');
        dbControl('all').click();dbControl('convert').click();
        const until=Date.now()+8000;
        while(!dbControl('next-call').textContent && Date.now()<until) await new Promise(r=>setTimeout(r,150));
        if(dbControl('pace').hidden || !dbControl('quota').textContent.includes('40 / 100') ||
           !dbControl('next-call').textContent.includes('자동 재개') || document.documentElement.scrollWidth>innerWidth)
          throw Error('DB pacing UI failed');
        dbControl('stop').click();
        while(!dbControl('stop').hidden && Date.now()<until) await new Promise(r=>setTimeout(r,150));
        if(!dbControl('pace').hidden||!dbControl('summary').textContent.includes('작업 중지')) throw Error('DB stop failed');
        document.getElementById('collect-tab').click();
        const freshToggle = document.getElementById('collect-rocketfresh'), freshSource = document.querySelector('[data-source="rocketfresh"]');
        const secretFree = !/tokenEnc|"token"|partnerKeys"|secret"/.test(JSON.stringify(state));
        return { dbSelection:true, appVersion: state.appVersion, versionLabel: document.querySelector('header #app-version')?.textContent, footerVersion: document.querySelector('footer #footer-version')?.textContent, bridge: !!state.config, registeredControls: typeof window.collector.checkRegistered === 'function' && !!registeredButton && !!registeredToggle, registeredDefaultOff: state.config.checkRegisteredPrices === false && registeredToggle?.checked === false, freshControls: !!freshToggle && !!freshSource, freshDefaultOff: state.config.collectRocketFresh === false && freshToggle?.checked === false, secretFree, specials: !!specials, buttons: document.querySelectorAll('button').length, title: document.title, nodeBlocked: typeof require === 'undefined', overflow: document.documentElement.scrollWidth > innerWidth };
      })()`);
      result.dbPacing=true;
      const expectedTitle = `ReturnPick Collector v${runningVersion}`;
      if (result.appVersion !== runningVersion || result.versionLabel !== `실행 버전 ${runningVersion}` || result.footerVersion !== expectedTitle || result.title !== expectedTitle || window.getTitle() !== expectedTitle) throw Error('실행 버전 표시 확인 실패: ' + JSON.stringify(result));
      if (!result.bridge || !result.registeredControls || !result.registeredDefaultOff || !result.freshControls || !result.freshDefaultOff || !result.secretFree || !result.specials || !result.nodeBlocked || result.overflow) throw new Error(JSON.stringify(result));
      // Exercise the actual renderer in the temporary profile. Never open a market, provision a token or send an upload.
      const preview = await collector.settings({ sourceKey: 'all', checkRegisteredPrices: true, collectRocketFresh: true });
      if (preview.server.configured) throw Error('격리 프로필에 서버 설정이 있습니다.');
      const stageUi = await window.webContents.executeJavaScript(`(async () => {
        const base = await window.collector.state(); render(base);
        const cards = [...document.querySelectorAll('#stage-flow [data-stage]')];
        const order = cards.map(card => card.dataset.stage).join(',');
        const missingHint = !document.getElementById('server-required').hidden;
        const prior = {market:'returns',status:'confirmed',message:'fixture'}, current = {market:'goldbox',status:'waiting',message:'fixture'};
        render({...base,busy:true,currentSource:'goldbox',stageUpload:current,stageHistory:{returns:prior,goldbox:current}});
        const waitLocks = document.getElementById('start').disabled && !document.getElementById('stop').disabled && document.getElementById('server-fields').disabled;
        const savedHistory = cards[0].dataset.state === 'confirmed' && cards[1].getAttribute('aria-current') === 'step';
        render(base);
        const skipped = {market:'rocketfresh',status:'skipped',message:'fixture'};
        render({...base,stageUpload:skipped,stageHistory:{returns:prior,rocketfresh:skipped}});
        const freshSkipShown = cards[4].dataset.state === 'skipped' && cards[0].dataset.state === 'confirmed' && !document.getElementById('stage-upload').hidden;
        render(base);
        return {stageOrder:order==='returns,goldbox,specials,registered,rocketfresh',missingHint,waitLocks,savedHistory,freshSkipShown};
      })()`);
      const stageLayout = {};
      for (const width of [880, 1080]) {
        window.setContentSize(width, 820);
        stageLayout[width] = await window.webContents.executeJavaScript(`new Promise(resolve => {
          let attempts=0; const check=()=>{ if (Math.abs(innerWidth-${width})<=2 || ++attempts>=40) { const badge=document.querySelector('header #app-version'), b=badge.getBoundingClientRect(), h=document.querySelector('header h1').getBoundingClientRect(), save=document.querySelector('header .private-label').getBoundingClientRect(); resolve(Math.abs(innerWidth-${width})<=2 && document.documentElement.scrollWidth<=innerWidth && !document.getElementById('stage-flow').hidden && badge.checkVisibility() && b.width>0 && b.left>=h.right && b.right<=save.left && b.top>=0 && b.bottom<=innerHeight); } else setTimeout(check,50); }; check(); })`);
      }
      Object.assign(result, stageUi, { stageLayout });
      if (![...Object.values(stageUi),...Object.values(stageLayout)].every(v=>v===true)) throw Error('단계 UI 확인 실패: '+JSON.stringify(result));
      // Hidden-window test runs may suspend animation frames; keep this wait bounded.
      await Promise.race([window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))'), new Promise(resolve => setTimeout(resolve, 1500))]);
      let png;
      for (let attempt = 0; attempt < 4; attempt++) {
        try { png = await window.webContents.capturePage(); break; }
        catch (error) { if (attempt === 3) throw error; await new Promise(resolve => setTimeout(resolve, 300)); }
      }
      const folder = diagnostics; fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'smoke.png'), png.toPNG());
      const brandRect = await window.webContents.executeJavaScript(`(() => { const b=document.querySelector('header .brand').getBoundingClientRect(); return {x:Math.max(0,Math.floor(b.x)-10),y:Math.max(0,Math.floor(b.y)-10),width:Math.ceil(b.width)+20,height:Math.ceil(b.height)+20}; })()`);
      fs.writeFileSync(path.join(folder, 'version-header.png'), (await window.webContents.capturePage(brandRect)).toPNG());
      fs.writeFileSync(path.join(folder, 'smoke.json'), JSON.stringify(result, null, 2));
      console.log('SMOKE_OK', JSON.stringify(result));
      await collector.shutdown(); app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
  }
  if (probe) {
    const { ElectronPage } = await import('./electron-browser.mjs');
    const { SOURCE_URL } = await import(process.argv.includes('--goldbox') ? './engine/goldbox.mjs' : './engine/browser.mjs');
    const page = new ElectronPage({ sourceUrl: SOURCE_URL });
    try {
      await page.goto(SOURCE_URL);
      await new Promise(resolve => setTimeout(resolve, 4000));
      const result = { url: page.url(), cards: await page.locator(process.argv.includes('--goldbox') ? '.m-product-item' : '.product-unit-info__title').count(), text: (await page.locator('body').textContent()).slice(0, 400) };
      console.log('PROBE', JSON.stringify(result));
      fs.mkdirSync(diagnostics, { recursive: true });
      fs.writeFileSync(path.join(diagnostics, 'probe.json'), JSON.stringify(result, null, 2));
      await page.close(); await collector.shutdown(); app.exit(result.cards ? 0 : 2);
    } catch (error) {
      console.error(error);
      if (!page.isClosed()) {
        fs.mkdirSync(diagnostics, { recursive: true });
        fs.writeFileSync(path.join(diagnostics, 'probe-error.png'), (await page.window.webContents.capturePage()).toPNG());
        console.log('PROBE_ERROR_PAGE', JSON.stringify({ url: page.url(), text: (await page.locator('body').textContent()).slice(0, 400) }));
      }
      await collector.shutdown(); app.exit(1);
    }
  }
}
