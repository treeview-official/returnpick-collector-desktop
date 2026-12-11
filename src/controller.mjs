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
import { runPartnerWork, validKeys,partnerRelay } from './partner-worker.mjs';
import { DbLinkBatch } from './db-link-batch.mjs';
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
    this.dbLinks = new DbLinkBatch(profile);
    this.partnerKeyFile = path.join(profile,'partner-credentials.dat');
    try {
      this.partnerKeys = JSON.parse(safeStorage.decryptString(fs.readFileSync(this.partnerKeyFile)));
    } catch { this.partnerKeys = null; }
    this.state = { phase: 'idle', count: 0, actions: 0, lastAction: '수집할 목록을 선택하고 시작해주세요.', logs: [], nextRunAt: null, lastResults: {}, currentSource: null };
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
  dbLinkAction(action,ids) {
    if (['view','stop','local','all'].includes(action)) return this.dbLinks.run(action);
    if (!this.sync.configured()) throw Error('서버 자동 저장 연결을 먼저 설정해주세요.');
    return this.dbLinks.run(action,ids,partnerRelay({serverUrl:this.config.serverUrl,token:this.token},this.partnerKeys),this.partnerKeys);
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
    // Server and auto-run options may change while collecting; list options may not.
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
    this.state.phase = 'running'; this.state.count = 0; this.state.actions = 0;
    this.state.startedAt = new Date().toISOString();
    this.state.lastAction = resume ? '저장된 결과 이어받는 중' : '목록 브라우저 여는 중';
    this.state.error = null;
    if (!override || this.config.repeat) this.state.nextRunAt = this.config.repeat ? Date.now() + this.config.intervalMinutes * 60000 : null;
    this.running = this.cycle(source === 'all' ? SOURCES : [source], resume).finally(() => { this.running = null; this.publish(); });
    this.publish();
    return this.snapshot();
  }
  async cycle(sources, resume) {
    const results = [];
    for (const source of sources) {
      if (this.stopRequested) break;
      this.state.currentSource = source;
      if (sources.length > 1) { this.state.phase = 'running'; this.state.lastAction = `${LABELS[source]} 수집 준비`; this.publish(); }
      await this.run(source, resume);
      results.push(`${LABELS[source]} ${this.state.lastResults[source]?.count ?? 0}개(${this.state.phase})`);
    }
    this.state.currentSource = null;
    if (sources.length > 1) this.log(`이번 회차 끝: ${results.join(' · ')}`);
    // Optional 4th step (off by default): re-check a few already registered links after the selected lists.
    if (!resume && this.config.checkRegisteredPrices === true && !this.stopRequested) {
      const { phase, lastAction, count } = this.state;
      this.state.phase = 'running';
      await this.registeredStep('auto');
      // The list results stay the headline status of this run (the stage summary is in state.registered and the log).
      Object.assign(this.state, { phase, lastAction, count });
    }
  }
  // Manual stage-4 run (IPC). Returns right away like start(); the round runs in this.running so stop/close/schedule see it.
  async checkRegistered() {
    if (this.running) throw new Error('이미 수집 중입니다.');
    this.stopRequested = false;
    this.state.phase = 'running'; this.state.count = 0; this.state.actions = 0;
    this.state.startedAt = new Date().toISOString();
    this.state.lastAction = '등록 링크 가격 점검 준비';
    this.state.error = null;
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
    this.state.currentSource = 'registered';
    this.state.lastAction = '등록 링크 가격 점검 준비';
    this.publish();
    let blocker = null, summary = null;
    try {
      const price = await import('./registered-price.mjs');
      const browser = await import('./registered-browser.mjs');
      blocker = powerSaveBlocker.start('prevent-app-suspension');
      const upload = this.registeredUploadAllowed() ? (market, batch) => this.sync.enqueue(market, batch) : null;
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
      if (summary.queued) this.sync.flush(true);
      if (trigger === 'manual') {
        this.state.phase = summary.cancelled ? 'partial' : summary.blocked || (summary.errors && !summary.changed && !summary.confirmed) ? 'error' : 'complete';
        this.state.lastAction = `등록 링크 가격 점검 · ${summary.message}`;
        this.state.count = summary.checked;
        if (summary.blocked) this.state.error = `접근 제한으로 ${summary.cooldownUntil}까지 가격 점검을 쉽니다.`;
      }
    } catch (error) {
      this.log(`등록 링크 가격 점검 중단: ${error.message}`);
      if (trigger === 'manual') { this.state.phase = 'error'; this.state.error = error.message; this.state.lastAction = '등록 링크 가격 점검을 마치지 못했습니다.'; }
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
          this.state.phase = failure ? 'error' : data.collectionComplete ? 'complete' : 'partial';
          this.state.lastAction = `${data.productCount.toLocaleString()}개 ${data.collectionComplete ? '수집 완료' : '부분 결과 저장'}`;
          this.state.lastFolder = folder;
          this.log(`${this.state.lastAction} · JSON / CSV 저장 완료`);
          // Queue first (survives restarts and outages), then try to send right away.
          if (this.sync.configured() && data.productCount > 0) { this.sync.enqueue(source, data); this.sync.flush(true); }
          if (failure) this.sync.event('error', `${LABELS[source]} 수집 중단: ${failure.message} (${data.productCount}개 부분 저장)`);
        } else {
          this.state.phase = this.stopRequested ? 'partial' : 'error';
          this.state.lastAction = '목록을 열지 못했습니다. 접근 상태와 인터넷 연결을 확인해주세요.';
          if (!this.stopRequested) this.sync.event('error', `${LABELS[source]} 목록을 열지 못했습니다: ${failure?.message || '알 수 없는 오류'}`);
        }
      } catch (error) {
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
