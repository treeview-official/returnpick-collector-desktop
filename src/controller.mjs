import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { powerSaveBlocker, safeStorage } from 'electron';
import { ElectronPage, helpers } from './electron-browser.mjs';
import * as returns from './engine/browser.mjs';
import * as goldbox from './engine/goldbox.mjs';
import * as specials from './engine/specials.mjs';
import { readJson, writeJson, saveExport } from './storage.mjs';
import { ServerSync } from './sync.mjs';
import { runPartnerWork, validKeys } from './partner-worker.mjs';
import { SOURCES, LABELS, defaults, validateSettings, SERVER_KEYS } from './settings.mjs';
import { runRegisteredCheck, registeredStatus, uploadGate } from './registered-stage.mjs';

export { defaults, validateSettings };

export class Collector extends EventEmitter {
  constructor(profile, outputDir, version = '') {
    super();
    this.profile = profile;
    this.version = version;
    fs.mkdirSync(profile, { recursive: true });
    const stored = readJson(path.join(profile, 'settings.json'), {});
    try { this.config = validateSettings(stored); } catch { this.config = { ...defaults }; }
    this.outputDir = typeof stored.outputDir === 'string' && path.isAbsolute(stored.outputDir) ? stored.outputDir : outputDir;
    this.token = this.readToken(stored);
    this.partnerKeyFile = path.join(profile,'partner-credentials.dat');
    try {
      this.partnerKeys = JSON.parse(safeStorage.decryptString(fs.readFileSync(this.partnerKeyFile)));
    } catch { this.partnerKeys = null; }
    this.state = { phase: 'idle', count: 0, actions: 0, lastAction: '수집할 목록을 선택하고 시작해주세요.', logs: [], nextRunAt: null, lastResults: {}, currentSource: null, stageUpload: null, stageHistory: {} };
    for (const source of SOURCES) {
      const saved = readJson(this.checkpoint(source));
      if (saved) this.state.lastResults[source] = this.summary(saved);
    }
    try { this.state.registered = registeredStatus(profile); } catch { this.state.registered = { cooldown: null, lastRun: null }; }
    this.sync = new ServerSync({ profile, log: message => this.log(message),
      getServer: () => ({ serverUrl: this.config.serverUrl, token: this.token, agent: this.config.agent, enabled: this.config.uploadEnabled }) });
    this.sync.on('change', () => this.publish());
    this.timer = setInterval(() => { this.schedule(); this.sync.flush(); }, 10000);
    this.pollTimer = setInterval(() => this.pollServer(), 60000);
    this.firstPoll = setTimeout(() => { this.sync.flush(true); this.pollServer(); }, 5000);
  }
  // The upload token is encrypted with the Windows user account when available (DPAPI via safeStorage).
  readToken(stored) {
    try {
      if (stored.tokenEnc && safeStorage.isEncryptionAvailable()) return safeStorage.decryptString(Buffer.from(stored.tokenEnc, 'base64'));
    } catch {}
    return typeof stored.token === 'string' ? stored.token : '';
  }
  persist() {
    const value = { ...this.config, outputDir: this.outputDir };
    if (this.token) {
      if (safeStorage.isEncryptionAvailable()) value.tokenEnc = safeStorage.encryptString(this.token).toString('base64');
      else value.token = this.token;
    }
    writeJson(path.join(this.profile, 'settings.json'), value);
  }
  checkpoint(source = this.config.sourceKey) { return path.join(this.profile, 'checkpoints', `${source}.json`); }
  summary(data) { return { count: data.productCount || 0, updatedAt: data.updatedAt, complete: !!data.collectionComplete, resumable: !data.collectionComplete && !!data.products?.length, status: data.status }; }
  setPartnerKeys(keys) {
    if (!validKeys(keys) || !safeStorage.isEncryptionAvailable()) throw Error('파트너스 키와 Windows 암호화 설정을 확인해주세요.');
    const credentials = {access:keys.access,secret:keys.secret};
    fs.writeFileSync(this.partnerKeyFile+'.tmp',safeStorage.encryptString(JSON.stringify(credentials)));
    fs.renameSync(this.partnerKeyFile+'.tmp',this.partnerKeyFile);
    this.partnerKeys = credentials;
    this.pollServer();
    return this.snapshot();
  }
  snapshot() { return { ...this.state, config: { ...this.config }, outputDir: this.outputDir, busy: !!this.running, server: { ...this.sync.status(), tokenSet: !!this.token, partnerKeysSet:validKeys(this.partnerKeys) } }; }
  publish() { this.emit('change', this.snapshot()); }
  log(message) {
    this.state.logs.push({ at: new Date().toISOString(), message });
    this.state.logs = this.state.logs.slice(-80);
    // Only application status is logged; no cookies, headers, credentials, or page console output.
    fs.appendFileSync(path.join(this.profile, 'collector.log'), `${new Date().toISOString()} ${message}\n`);
    this.publish();
  }
  settings(value) {
    if (!value || typeof value !== 'object') throw new Error('설정 형식이 올바르지 않습니다.');
    // A round may not switch the recipient, credentials, or delivery mode mid-flight.
    if (this.running && ['serverUrl', 'token', 'uploadEnabled', 'agent'].some(key => key in value))
      throw new Error('수집과 서버 저장을 중지한 뒤 연결 설정을 변경해주세요.');
    const serverOnly = Object.keys(value).length > 0 && Object.keys(value).every(key => SERVER_KEYS.includes(key));
    if (this.running && !serverOnly) throw new Error('진행 중인 수집을 중지한 뒤 설정을 변경해주세요.');
    if ('token' in value && value.token !== null && (typeof value.token !== 'string' || value.token.length > 300)) throw new Error('업로드 토큰 형식이 올바르지 않습니다.');
    const config = validateSettings(value, this.config);
    if ((value.token || this.token) && !safeStorage.isEncryptionAvailable())
      throw new Error('업로드 토큰을 저장하려면 Windows 자격 증명 암호화가 필요합니다.');
    if (config.serverUrl !== this.config.serverUrl && this.token && !value.token && value.token !== null)
      throw new Error('서버 주소를 바꿀 때는 새 서버의 업로드 토큰을 함께 입력해주세요.');
    this.config = config;
    if (typeof value.token === 'string' && value.token.trim()) this.token = value.token.trim();
    if (value.token === null) this.token = '';
    if ('outputDir' in value) {
      if (typeof value.outputDir !== 'string' || !path.isAbsolute(value.outputDir)) throw new Error('올바른 저장 폴더가 필요합니다.');
      fs.mkdirSync(value.outputDir, { recursive: true });
      this.outputDir = value.outputDir;
    }
    this.persist();
    this.emit('settings', this.config);
    if (serverOnly) {
      if ('serverUrl' in value || 'token' in value || 'uploadEnabled' in value) { this.sync.flush(true); this.pollServer(); }
      this.publish();
      return this.snapshot();
    }
    this.state.nextRunAt = null;
    this.state.stageUpload = null; this.state.stageHistory = {};
    this.state.phase = 'idle'; this.state.count = 0; this.state.actions = 0; this.state.startedAt = null; this.state.error = null;
    this.state.lastAction = '수집할 목록을 선택하고 시작해주세요.';
    this.publish();
    return this.snapshot();
  }
  async queueLatest() {
    if (!this.sync.configured()) throw new Error('서버 연결을 먼저 설정해주세요.');
    let count = 0;
    for (const source of SOURCES) {
      const file = path.join(this.outputDir, source, 'latest-complete.json');
      if (!fs.existsSync(file)) continue;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data.collectionComplete !== true || data.status !== 'complete' || !data.productCount ||
          data.productCount !== data.products?.length) throw new Error(`${LABELS[source]} 완료본을 확인해주세요.`);
      this.sync.enqueue(source, data);
      count++;
    }
    await this.sync.flush(true);
    return count;
  }
  start(resume = false, override = null) {
    if (this.running) throw new Error('이미 수집 중입니다.');
    const source = override || this.config.sourceKey;
    if (resume && (source === 'all' || !this.state.lastResults[source]?.resumable)) throw new Error('이어받을 부분 결과가 없습니다.');
    this.stopRequested = false;
    this.state.stageUpload = null; this.state.stageHistory = {};
    if ((source === 'all' || (!resume && this.config.checkRegisteredPrices)) && this.config.uploadEnabled && !this.sync.configured()) {
      this.state.count = 0; this.state.actions = 0; this.state.startedAt = null; this.state.currentSource = null;
      this.blockStage(source === 'all' ? SOURCES[0] : source, '서버 주소와 업로드 토큰을 저장한 뒤 시작해주세요. PC에만 저장하려면 서버 자동 저장을 꺼주세요.');
      return this.snapshot();
    }
    this.state.phase = 'running'; this.state.count = 0; this.state.actions = 0;
    this.state.startedAt = new Date().toISOString();
    this.state.lastAction = resume ? '저장된 결과 이어받는 중' : '목록 브라우저 여는 중';
    this.state.error = null;
    if (!override || this.config.repeat) this.state.nextRunAt = this.config.repeat ? Date.now() + this.config.intervalMinutes * 60000 : null;
    this.running = this.cycle(source === 'all' ? SOURCES : [source], resume).finally(() => { this.running = null; this.publish(); });
    this.publish();
    return this.snapshot();
  }
  setStage(market, status, message) {
    const prior = this.state.stageUpload;
    if (prior?.market === market && prior.status === status && prior.message === message) return;
    const next = { market, status, message };
    this.state.stageUpload = next; this.state.stageHistory = { ...this.state.stageHistory, [market]: next };
    this.publish();
  }
  blockStage(market, message) {
    this.state.phase = 'error'; this.state.error = message; this.state.nextRunAt = null;
    this.state.lastAction = `${LABELS[market] || '기존 등록 상품'} 단계 중단`;
    this.setStage(market, 'blocked', message); this.log(`${this.state.lastAction} · ${message}`);
    return false;
  }
  failAfterStage(market, message) {
    // Collection can fail even though a partial export was committed. Keep those two outcomes separate.
    const receipt = this.state.stageHistory[market];
    if (receipt?.status !== 'confirmed') return this.blockStage(market, message);
    this.state.phase = 'error'; this.state.error = message; this.state.nextRunAt = null;
    this.state.lastAction = `${LABELS[market] || '기존 등록 상품'} 부분 결과 서버 저장 후 회차 중단`;
    this.log(`${this.state.lastAction} · ${message}`); return false;
  }
  async confirmStage(market, outcome) {
    const files = outcome?.files || [];
    const stopped = () => {
      this.state.phase = 'partial'; this.state.nextRunAt = null;
      this.state.lastAction = '현재 회차를 중지했습니다.';
      this.setStage(market, 'stopped', files.length ? '서버 저장을 기다리지 않고 중지했습니다. 미확인 파일은 대기열에 보관합니다.' : '다음 단계를 시작하지 않았습니다.');
      return false;
    };
    if (this.stopRequested) return stopped();
    if (!outcome || outcome.disposition === 'failed') return this.blockStage(market, outcome?.message || '로컬 저장 또는 전송 준비에 실패했습니다.');
    if (outcome.disposition === 'local') { this.setStage(market, 'local', outcome.message || 'PC에만 저장했습니다. 서버에 보내지 않았습니다.'); return true; }
    if (!files.length) { this.setStage(market, 'empty', outcome.message || '보낼 수 있는 결과가 없습니다.'); return true; }
    this.state.phase = 'running'; this.state.lastAction = `${LABELS[market] || '기존 등록 상품'} · DB 저장 확인 대기`;
    this.setStage(market, 'waiting', `${files.length}개 파일의 DB 응답을 기다립니다.`);
    let receipt;
    try {
      receipt = await this.sync.waitForUploads(files, {
        shouldStop: () => !!this.stopRequested,
        onWaiting: ({ pending = files.length, nextAttemptAt, reason } = {}) => {
          const when = nextAttemptAt ? ` · ${new Date(nextAttemptAt).toLocaleTimeString('ko-KR', { hour12: false })} 재확인` : '';
          const why = reason === 'capability' ? '가격 전용 서버 연결 확인 대기' : this.sync.lastUploadError ? '연결 또는 응답 오류 · 재시도 대기' : reason === 'db-pending' ? '서버 접수됨 · DB 저장 확인 대기' : 'DB 저장 확인 대기';
          this.setStage(market, 'waiting', `${why} ${pending}건${when}`);
        },
      });
    } catch { return this.blockStage(market, '전송 상태를 확인할 수 없습니다. 대기열과 로컬 결과를 확인해주세요.'); }
    if (this.stopRequested || receipt.status === 'stopped') return stopped();
    if (receipt.status !== 'confirmed') {
      const messages = { rejected: '서버가 결과를 거부했습니다. 보류 파일과 로컬 결과를 확인해주세요.', unconfigured: '서버 설정이 없어 DB 저장을 확인하지 못했습니다.', unconfirmed: '이 파일의 DB 저장을 확인하지 못했습니다. 로컬 결과와 대기열을 확인해주세요.' };
      return this.blockStage(market, messages[receipt.status] || '해당 결과의 서버 저장 확인이 없습니다.');
    }
    const saved = Number.isSafeInteger(receipt.saved) ? ` · 서버 반영 ${receipt.saved}건` : '';
    const reviewed = Number.isSafeInteger(receipt.reviewed) ? ` · 검토 ${receipt.reviewed}건` : '';
    this.setStage(market, 'confirmed', `해당 단계 ${files.length}개 파일 DB 처리 확인${reviewed}${saved}`);
    return true;
  }
  async cycle(sources, resume) {
    const results = []; let total = 0, partial = false, market = sources[0];
    try {
      for (const source of sources) {
        if (this.stopRequested) return;
        market = source; this.state.currentSource = source; this.state.stageUpload = null;
        this.state.phase = 'running'; this.state.count = 0; this.state.actions = 0;
        this.state.lastAction = `${LABELS[source]} 수집 준비`; this.publish();
        const outcome = await this.run(source, resume);
        const count = Number.isSafeInteger(outcome?.count) ? outcome.count : 0;
        total += count; partial ||= outcome?.partial === true;
        results.push(`${LABELS[source]} ${count}개${outcome?.partial ? '(부분)' : ''}`);
        if (!await this.confirmStage(source, outcome)) { this.state.count = total; return; }
        if (outcome?.errorAfterDelivery) { this.state.count = total; this.failAfterStage(source, outcome.errorAfterDelivery); return; }
      }
      let registered = null;
      if (!resume && this.config.checkRegisteredPrices === true && !this.stopRequested) {
        market = 'registered'; registered = await this.registeredStep('auto');
        if (this.stopRequested || this.state.stageUpload?.status === 'blocked' || this.state.stageUpload?.status === 'stopped' || this.state.phase === 'error') { this.state.count = total; return; }
        partial ||= !!(registered?.blocked || registered?.errors || registered?.cancelled);
      }
      if (this.stopRequested) return;
      this.state.count = total; this.state.phase = partial ? 'partial' : 'complete';
      this.state.lastAction = `이번 회차 ${partial ? '부분 완료' : '완료'} · 목록 ${total.toLocaleString()}개` + (registered ? ` · 기존 상품 점검 ${registered.checked}개` : '');
      this.log(`${this.state.lastAction} (${results.join(' · ')})`);
    } catch (error) { this.state.count = total; this.blockStage(market, error.message); }
    finally { this.state.currentSource = null; this.publish(); }
  }
  // Manual stage-4 run (IPC). Returns right away like start(); the round runs in this.running so stop/close/schedule see it.
  async checkRegistered() {
    if (this.running) throw new Error('이미 수집 중입니다.');
    this.stopRequested = false;
    this.state.phase = 'running'; this.state.count = 0; this.state.actions = 0;
    this.state.startedAt = new Date().toISOString();
    this.state.lastAction = '등록 링크 가격 점검 준비';
    this.state.stageUpload = null; this.state.stageHistory = {}; this.state.error = null;
    this.running = this.registeredStep('manual').finally(() => { this.running = null; this.state.currentSource = null; this.publish(); });
    this.publish();
    return this.snapshot();
  }
  // Upload of this batch type stays off until the server says it understands it (sync.capabilities), the user
  // enabled uploads and a token is stored. Otherwise results are kept locally only.
  registeredUploadAllowed() {
    return uploadGate({ uploadEnabled: this.config.uploadEnabled, token: this.token, configured: this.sync.configured(), capabilities: this.sync.capabilities });
  }
  async registeredStep(trigger) {
    this.state.currentSource = 'registered'; this.state.phase = 'running'; this.state.stageUpload = null;
    this.state.lastAction = '등록 링크 가격 점검 준비';
    this.publish();
    let blocker = null, summary = null;
    try {
      const price = await import('./registered-price.mjs');
      const browser = await import('./registered-browser.mjs');
      blocker = powerSaveBlocker.start('prevent-app-suspension');
      const files = [];
      const upload = this.registeredUploadAllowed() ? (market, batch) => { files.push(this.sync.enqueue(market, batch)); } : null;
      summary = await runRegisteredCheck({
        profile: this.profile, outputDir: this.outputDir, price, trigger, upload,
        openInspector: () => browser.createInspector({ inspectDocument: price.inspectDocument }),
        gapMs: Math.max(3000, this.config.pauseMs || 3000),
        shouldStop: () => !!this.stopRequested,
        log: message => this.log(message),
        onProgress: progress => {
          this.state.count = progress.checked; this.state.actions = progress.checked;
          this.state.lastAction = `등록 링크 가격 점검 · ${progress.message}`;
          this.state.registered = { ...this.state.registered, current: progress };
          this.publish();
        },
      });
      const verified = summary.changed + summary.confirmed;
      const outcome = files.length ? { disposition: 'queued', files } : verified && !upload ? { disposition: 'local', message: '검증된 일반 가격을 PC에 보관했습니다. 전용 서버 수신이 확인되지 않았거나 자동 저장이 꺼져 있습니다.' } : { disposition: 'empty', message: '전송할 검증 일반 가격이 없습니다. 쿠폰 표시가는 PC에만 남깁니다.' };
      const storageIssue = summary.reasons?.queue_error || summary.reasons?.save_error;
      // If some batches were queued successfully, settle those first; never label a mixed result as fully delivered.
      if (storageIssue && !files.length) Object.assign(outcome, { disposition: 'failed', message: '가격 점검 결과의 저장 또는 전송 준비에 실패했습니다.' });
      if (!await this.confirmStage('registered', outcome)) return summary;
      if (storageIssue) { this.blockStage('registered', '가격 점검 배치 일부의 저장 또는 전송 준비에 실패했습니다.'); return summary; }
      if (summary.blocked || (summary.errors && !verified && !summary.offerVerified)) {
        this.failAfterStage('registered', summary.blocked ? `접근 제한으로 ${summary.cooldownUntil}까지 가격 점검을 쉽니다.` : '기존 상품 가격 점검을 마치지 못했습니다. 점검 기록을 확인해주세요.'); return summary;
      }
      if (trigger === 'manual') {
        this.state.phase = summary.cancelled || summary.errors ? 'partial' : 'complete';
        this.state.lastAction = `등록 링크 가격 점검 · 확인 ${summary.checked}개 · 변경 ${summary.changed} · 동일 ${summary.confirmed}`;
        this.state.count = summary.checked;
      }
    } catch (error) {
      this.blockStage('registered', `등록 링크 가격 점검 중단: ${error.message}`);
    } finally {
      if (blocker !== null && powerSaveBlocker.isStarted(blocker)) powerSaveBlocker.stop(blocker);
      try { this.state.registered = registeredStatus(this.profile); } catch {}
      this.state.currentSource = null;
      this.publish();
    }
    return summary;
  }
  async run(source, resume) {
    const module = { returns, goldbox, specials }[source];
    const checkpointFile = this.checkpoint(source);
    const stopFile = path.join(path.dirname(checkpointFile), 'stop');
    fs.mkdirSync(path.dirname(checkpointFile), { recursive: true });
    fs.rmSync(stopFile, { force: true });
    const runId = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_') + '-' + source;
    let job, failure;
    let outcome = { disposition: 'failed', files: [], count: 0, message: '목록을 열지 못했습니다. 접근 상태와 인터넷 연결을 확인해주세요.' };
    const blocker = powerSaveBlocker.start('prevent-app-suspension');
    this.log(`${LABELS[source]} ${resume ? '이어 ' : ''}수집을 시작했습니다.`);
    try {
      job = await module.initialize({
        context: { newPage: async () => {
          this.page = new ElectronPage({ sourceUrl: module.SOURCE_URL });
          return this.page;
        }},
        config: { ...this.config, sourceUrl: module.SOURCE_URL, bottomStableRounds: 5, maxActions: 12000, maxRunMinutes: 180, closeTabOnFinish: true },
        helpers, checkpointFile, runId, seedFile: resume ? checkpointFile : null
      });
      while (job.status === 'running') {
        if (this.stopRequested) fs.writeFileSync(stopFile, 'stop');
        const progress = await module.step(job, 1);
        this.state.count = progress.count;
        this.state.actions = progress.actions;
        this.state.lastAction = progress.lastAction;
        this.publish();
      }
    } catch (error) {
      failure = error;
      this.state.error = error.message;
      this.log(`수집 중단: ${error.message}`);
    } finally {
      try {
        if (job) {
          await module.close(job, !!failure || this.stopRequested);
          const data = readJson(checkpointFile);
          data.sourceKey = source;
          if (failure) { data.errors ||= []; data.errors.push(failure.message); }
          writeJson(checkpointFile, data);
          const folder = saveExport(this.outputDir, source, data);
          this.state.lastResults[source] = this.summary(data);
          this.state.count = data.productCount;
          this.state.phase = this.stopRequested ? 'stopping' : 'running';
          this.state.lastAction = `${data.productCount.toLocaleString()}개 ${data.collectionComplete ? '수집 완료' : '부분 결과 저장'}`;
          this.state.lastFolder = folder;
          this.log(`${this.state.lastAction} · JSON / CSV 저장 완료`);
          // Return only this export's durable outbox handle. cycle() waits for this file, not a global flush.
          outcome = { disposition: data.productCount ? 'local' : 'empty', files: [], count: data.productCount, partial: !data.collectionComplete };
          if (failure) outcome.errorAfterDelivery = `${LABELS[source]} 수집 중단: ${failure.message}`;
          if (this.sync.configured() && data.productCount > 0) {
            outcome.files = [this.sync.enqueue(source, data)]; outcome.disposition = 'queued';
          }
          if (failure) this.sync.event('error', `${LABELS[source]} 수집 중단: ${failure.message} (${data.productCount}개 부분 저장)`);
        } else {
          this.state.phase = this.stopRequested ? 'partial' : 'error';
          this.state.lastAction = '목록을 열지 못했습니다. 접근 상태와 인터넷 연결을 확인해주세요.';
          if (!this.stopRequested) this.sync.event('error', `${LABELS[source]} 목록을 열지 못했습니다: ${failure?.message || '알 수 없는 오류'}`);
        }
      } catch (error) {
        outcome = { ...outcome, disposition: 'failed', message: `결과 저장 또는 전송 준비 실패: ${error.message}` };
        this.state.phase = 'error'; this.state.error = error.message;
        this.log(`결과 저장 확인 필요: ${error.message}`);
        this.sync.event('error', `${LABELS[source]} 결과 저장 실패: ${error.message}`);
      }
      if (this.page && !this.page.isClosed()) await this.page.close();
      this.page = null;
      if (powerSaveBlocker.isStarted(blocker)) powerSaveBlocker.stop(blocker);
      fs.rmSync(stopFile, { force: true });
      this.publish();
    }
    return outcome;
  }
  stop() {
    this.state.nextRunAt = null;
    if (this.running) {
      this.stopRequested = true;
      this.state.phase = 'stopping';
      this.state.lastAction = '현재 동작이 끝나면 결과를 저장합니다.';
      this.publish();
    } else this.publish();
    return this.snapshot();
  }
  schedule() {
    if (!this.state.nextRunAt || Date.now() < this.state.nextRunAt) return;
    if (this.running) {
      this.state.nextRunAt += this.config.intervalMinutes * 60000;
      this.log('이전 수집이 진행 중이어서 이번 반복을 건너뛰었습니다.');
    } else this.start(false);
  }
  // Remote requests (Telegram bot / admin API → server queue → this PC). Only the fixed command list runs.
  async pollServer() {
    if (this.polling || !this.sync.configured()) return;
    this.polling = true;
    try {
      const commands = await this.sync.poll({ phase: this.state.phase, source: this.state.currentSource || this.config.sourceKey, count: this.state.count,
        lastAction: this.state.lastAction, nextRunAt: this.state.nextRunAt ? new Date(this.state.nextRunAt).toISOString() : null,
        repeat: this.config.repeat, version: this.version });
      if (!this.sync.lastPollError && validKeys(this.partnerKeys)) {
        try {
          const note = await runPartnerWork({profile:this.profile,server:{serverUrl:this.config.serverUrl,token:this.token},keys:this.partnerKeys});
          if (note) this.log(note);
          this.lastPartnerError = null;
        } catch (error) {
          if (this.lastPartnerError !== error.message) this.log('PC 딥링크 · '+error.message);
          this.lastPartnerError = error.message;
        }
      }
      for (const command of commands) {
        let result;
        try {
          if (command.command === 'run_now') {
            const source = [...SOURCES, 'all'].includes(command.source) ? command.source : 'all';
            if (this.running) result = '이미 수집 중이라 건너뜀';
            else { this.log(`서버 요청으로 ${LABELS[source]} 수집을 시작합니다.`); this.start(false, source); result = 'started'; }
          } else if (command.command === 'stop') {
            this.log('서버 요청으로 수집을 중지합니다.'); this.stop(); result = this.running ? 'stopping' : 'idle';
          } else if (command.command === 'flush_outbox') {
            const status = await this.sync.flush(true); result = `남은 업로드 ${status.outbox}건`;
          } else result = 'unknown command';
        } catch (error) { result = 'error: ' + error.message; }
        await this.sync.ack(command.id, result);
      }
    } finally { this.polling = false; }
  }
  showBrowser() { this.page?.show(); }
  async shutdown() {
    clearInterval(this.timer); clearInterval(this.pollTimer); clearTimeout(this.firstPoll);
    this.stop(); if (this.running) await this.running;
  }
}
