import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { powerSaveBlocker, safeStorage } from 'electron';
import { ElectronPage, helpers } from './electron-browser.mjs';
import * as returns from './engine/browser.mjs';
import * as goldbox from './engine/goldbox.mjs';
import * as specials from './engine/specials.mjs';
import { readJson, writeJson, saveExport } from './storage.mjs';
import { recordCoverage, coverageHistory } from './coverage-watch.mjs';
import { LinkQueue } from './link-queue.mjs';
import { ServerSync } from './sync.mjs';
import { runPartnerWork, validKeys,partnerRelay } from './partner-worker.mjs';
import { DbLinkBatch } from './db-link-batch.mjs';
import { SOURCES, COLLECTABLE, FRESH, FRESH_KIND, LABELS, defaults, validateSettings, SERVER_KEYS } from './settings.mjs';
import { accessNotice, runRegisteredCheck, registeredStatus, uploadGate, loadLedger, EXPORT_FOLDER } from './registered-stage.mjs';

export { defaults, validateSettings };

// ---------- Rocket Fresh (stage 5) access safety, shared with the registered price check (stage 4) ----------
// Any Coupang access restriction (401/403/429/captcha) seen by either stage pauses every later attempt of both.
export const FRESH_BLOCK_MIN_MS = 24 * 3600000;
// Engine contract: Retry-After is honoured exactly up to 730 days; longer or unreadable values are a manual hold.
export const FRESH_RETRY_MANUAL_MS = 730 * 86400000;
// A manual hold is mirrored into the stage-4 state as the furthest date (its reader needs a finite number) + manual flag.
export const MANUAL_HOLD_UNTIL = Date.UTC(9999, 11, 31);
const BLOCK_STOP = /^(?:blocked_(?:http_(401|403|429)|captcha)|cooldown_active)$/;
// Normal per-round ends of the page-limited Fresh engine (always status 'partial' by design; engine contract).
export const FRESH_NORMAL_STOPS = new Set(['page_limit', 'no_next_link']);
// Listing could not be verified: rows (if any) are still delivered through the DB gate, then the round stops.
export const FRESH_FAILED_STOPS = new Set(['listing_http_error', 'unexpected_navigation', 'list_not_found', 'load_failed']);

// Same parsing as the engine: absent -> null, delta-seconds or IMF-fixdate -> ms, anything else -> NaN (fail closed).
export function retryAfterMs(value, now = Date.now()) {
  if (value == null || String(value).trim() === '') return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) { const ms = Number(text) * 1000; return Number.isSafeInteger(ms) ? ms : NaN; }
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) return NaN;
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.max(0, date - now) : NaN;
}
// At least 24 h; a longer Retry-After is honoured exactly. Unreadable or > 730 days -> MANUAL_HOLD_UNTIL (manual release).
export function freshCooldownUntil(retryAfter, now = Date.now()) {
  const ms = retryAfterMs(retryAfter, now);
  if (Number.isNaN(ms) || ms > FRESH_RETRY_MANUAL_MS) return MANUAL_HOLD_UNTIL;
  return now + Math.max(FRESH_BLOCK_MIN_MS, ms ?? 0);
}
const untilOf = value => Number.isFinite(value) ? value : typeof value === 'string' ? Date.parse(value) : NaN;

// Access restriction reported by a Fresh run (checkpoint stopReason/cooldown or the thrown error), or null.
export function freshAccessBlock(data, failure, now = Date.now()) {
  const stop = typeof data?.stopReason === 'string' ? data.stopReason.match(BLOCK_STOP) : null;
  const errorStatus = [401, 403, 429].includes(failure?.status) ? failure.status : null;
  const challenge = !!(failure?.challenge || failure?.captcha || failure?.code === 'RP_FRESH_BLOCKED');
  const recordedManual = data?.cooldown?.manual === true || failure?.manual === true;
  const recorded = recordedManual ? MANUAL_HOLD_UNTIL : untilOf(data?.cooldown?.until);
  if (!stop && !errorStatus && !challenge && !(Number.isFinite(recorded) && recorded > now)) return null;
  const status = errorStatus ?? (stop?.[1] ? Number(stop[1]) : null);
  const retryAfter = failure?.retryAfter ?? data?.cooldown?.retryAfter ?? null;
  const until = Math.max(freshCooldownUntil(retryAfter, now), Number.isFinite(recorded) ? recorded : 0);
  const reason = stop && stop[0] !== 'cooldown_active' ? stop[0] : status ? `blocked_http_${status}` : challenge ? 'blocked_captcha' : String(data?.cooldown?.reason || 'blocked').slice(0, 60);
  return { status, retryAfter: retryAfter == null ? null : String(retryAfter).slice(0, 100), reason, until, manual: until >= MANUAL_HOLD_UNTIL };
}

// List pages (stages 1-3). An HTTP 403/429 from a market's own list API pauses only that market, with a growing
// hold (1, 2, 4, 8, 16, then 24 hours). A run that reaches the list without such an error clears it. The hold is
// local and never bypasses anything: the market is simply not opened until the hold ends.
export const LIST_HOLD_FILE = 'list-access.json';
const LIST_HOLD_MAX_HOURS = 24;
function listHoldFile(profile) { return path.join(profile, 'checkpoints', LIST_HOLD_FILE); }
export function listAccessHold(profile, source, now = Date.now()) {
  const entry = readJson(listHoldFile(profile), {})?.[source];
  return entry && Number.isFinite(entry.until) && entry.until > now ? entry : null;
}
export function noteListAccess(profile, source, data, now = Date.now()) {
  if (!SOURCES.includes(source) || !data) return null;
  const file = listHoldFile(profile);
  const all = readJson(file, {}) || {};
  const blocked = data.stopReason === 'listing_http_error' &&
    (data.errors || []).map(String).find(message => /HTTP (403|429)\b/.test(message));
  if (blocked) {
    const strikes = Math.min(10, (all[source]?.strikes || 0) + 1);
    const hours = Math.min(LIST_HOLD_MAX_HOURS, 2 ** (strikes - 1));
    all[source] = { until: now + hours * 3600000, strikes, hours, status: Number(blocked.match(/HTTP (\d{3})/)[1]), at: now };
  } else if (all[source] && Number(data.productCount) > 0) delete all[source];
  else return all[source] || null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJson(file, all);
  return all[source] || null;
}

// Extends (never shortens) the cooldown kept in the stage-4 state file, preserving its other fields.
export function recordSharedCooldown(profile, { until, status = null, reason = 'blocked', manual = false }, now = Date.now()) {
  const file = path.join(profile, EXPORT_FOLDER, 'state.json');
  const value = readJson(file, {}) || {};
  const hold = manual === true || !Number.isFinite(until) || until >= MANUAL_HOLD_UNTIL;
  const target = hold ? MANUAL_HOLD_UNTIL : until;
  const current = value.cooldown && Number.isFinite(value.cooldown.until) ? value.cooldown : null;
  if (current && current.until >= target) return current;
  value.version ??= 1;
  value.cooldown = { until: target, reason: `rocketfresh_${reason}`.slice(0, 80), status, at: now, source: FRESH, ...(hold ? { manual: true } : {}) };
  writeJson(file, value);
  return value.cooldown;
}

// Operator-only release of a Fresh manual hold (never called automatically): clears the engine gate and the mirrored
// shared hold that came from Fresh. A dated cooldown written by the stage-4 check itself is left untouched.
export function clearFreshManualHold({ profile, engine, gateFile = path.join(profile, 'checkpoints', 'rocketfresh-gate.json') }) {
  if (typeof engine?.clearCooldown !== 'function') throw new Error('로켓프레시 수동 해제 기능이 없습니다.');
  engine.clearCooldown(gateFile);
  const file = path.join(profile, EXPORT_FOLDER, 'state.json');
  const value = readJson(file, null);
  if (value?.cooldown?.source === FRESH && value.cooldown.manual === true) { value.cooldown = null; writeJson(file, value); }
}

// Active restriction from the stage-4 ledger, the Fresh engine gate or the last Fresh checkpoint; null when free.
export function activeAccessCooldown({ profile, gateFile = null, engine = null, checkpointFile = null }, now = Date.now()) {
  const found = [];
  const shared = loadLedger(profile).cooldown;
  if (shared && shared.until > now) found.push({ until: shared.until, reason: shared.reason || 'registered', status: shared.status, origin: 'shared', manual: shared.manual === true || shared.until >= MANUAL_HOLD_UNTIL });
  if (engine?.cooldownStatus && gateFile) {
    try {
      const gate = engine.cooldownStatus(gateFile, now);
      const until = untilOf(gate?.until);
      // active with until:null (manual hold) is never read as free.
      if (gate?.active) found.push(gate.manual === true || !(Number.isFinite(until) && until > now)
        ? { until: gate.manual === true ? MANUAL_HOLD_UNTIL : now + FRESH_BLOCK_MIN_MS, status: gate.status, reason: gate.reason || 'fresh_gate', origin: 'gate', manual: gate.manual === true }
        : { until, status: gate.status, reason: gate.reason || 'fresh_gate', origin: 'gate', manual: false });
    } catch { found.push({ until: now + FRESH_BLOCK_MIN_MS, reason: 'gate_unreadable', origin: 'gate', manual: false }); }
  }
  if (checkpointFile) {
    // Dated checkpoint cooldowns only: a manual hold is authoritative in the gate (released by clearCooldown).
    const saved = readJson(checkpointFile)?.cooldown;
    const until = untilOf(saved?.until);
    if (Number.isFinite(until) && until > now) found.push({ until, reason: saved.reason || 'fresh_checkpoint', status: saved.status, origin: 'checkpoint', manual: false });
  }
  return found.sort((a, b) => b.until - a.until)[0] || null;
}

const retryReasons = ['option_busy', 'option_unverified', 'sync_busy', 'worker_blocked', 'offer_wait', 'hourly_budget_exhausted', 'api_cooldown', 'url_rejected', 'invalid_source', 'missing_result', 'duplicate_result', 'incomplete_result', 'used_detail_missing', 'link_unverified', 'unknown'];
function linkProgress(p) {
  if (!p) return null;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const counts = (obj, keys) => Object.fromEntries(keys.filter(key => count(obj?.[key])).map(key => [key, obj[key]]));
  return { ...counts(p, ['total', 'applied', 'failed', 'calls', 'waitUntil', 'retryDeferred', 'deferred', 'nextRetryAt']),
    step: typeof p.step === 'string' ? p.step.slice(0, 120) : '',
    deferredReasons: counts(p.deferredReasons, retryReasons), excludedReasons: counts(p.excludedReasons, ['hidden', 'ended']) };
}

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
    this.state = { phase: 'idle', count: 0, actions: 0, lastAction: '수집할 목록을 선택하고 시작해주세요.', logs: [], nextRunAt: null, lastResults: {}, currentSource: null, stageUpload: null, stageHistory: {} };
    this.coverage = {};
    for (const source of COLLECTABLE) {
      this.coverage[source] = coverageHistory(profile, source);
      const saved = readJson(this.checkpoint(source));
      if (saved) this.state.lastResults[source] = this.summary(saved);
    }
    try { this.state.registered = registeredStatus(profile); } catch { this.state.registered = { cooldown: null, lastRun: null }; }
    this.refreshFreshStatus();
    // Deep links no longer gate uploads unless linkPreflight is on; see autoLinks below.
    if (!this.config.linkPreflight) this.retireLinkWait();
    this.autoLinks = null; this.nextAutoLinksAt = Date.now() + 60000; this.lastAutoLinksNote = null;
    this.sync = new ServerSync({ profile, linkQueue:this.config.linkPreflight ? new LinkQueue(profile,()=>this.partnerKeys,()=>this.stopRequested && !!this.running) : null, log: message => this.log(message),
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
  // Rows held by the old upload-time link check are superseded by the next collection; keep them aside, never upload twice.
  retireLinkWait() {
    const outbox = path.join(this.profile, 'outbox');
    if (!fs.existsSync(outbox)) return;
    try {
      for (const name of fs.readdirSync(outbox)) if (/\.json\.gz\.links(?:\.ready|\.rest)?$/.test(name)) fs.rmSync(path.join(outbox, name), { force: true });
      const wait = path.join(outbox, 'link-wait');
      if (fs.existsSync(wait) && fs.readdirSync(wait).length) {
        fs.renameSync(wait, path.join(outbox, 'link-wait-retired-' + Date.now()));
        this.log('업로드 전 딥링크 확인을 끄고 보류분을 보관 폴더로 옮겼습니다. 다음 수집부터 전체 목록을 바로 올립니다.');
      }
    } catch (error) { console.error('link-wait retire failed', error.message); }
  }
  // Background deep-link conversion, independent of collection: fill every published option without a verified link,
  // goldbox -> specials -> Fresh -> returns, paced by the shared 100-calls-per-hour quota. Re-checked every 10 minutes.
  maybeAutoLinks(now = Date.now()) {
    if (this.config.linkPreflight || this.autoLinks || this.dbLinks.busy || now < this.nextAutoLinksAt || !this.sync.configured() || !validKeys(this.partnerKeys)) return null;
    this.autoLinks = (async () => {
      try {
        await this.dbLinkAction('fillAll', null);
        const p = this.lastLinkProgress = linkProgress(this.dbLinks.progress);
        const retry = p?.deferred ?? p?.retryDeferred;
        const excluded = (p?.excludedReasons.hidden || 0) + (p?.excludedReasons.ended || 0);
        const note = p ? `딥링크 자동 변환 · 대상 ${p.total}개 · 반영 ${p.applied}개 · 보류 ${p.failed}개 · 호출 ${p.calls}회`
          + (retry != null ? ` · 재시도 보류 ${retry}개` : '') + (excluded ? ` · 숨김·마감 제외 ${excluded}개` : '') : null;
        if (note && (p.applied || p.failed || p.calls || retry || excluded)) this.log(note);
        this.lastAutoLinksNote = null;
      } catch (error) {
        if (this.lastAutoLinksNote !== error.message) this.log('딥링크 자동 변환 대기: ' + error.message);
        this.lastAutoLinksNote = error.message;
      } finally {
        this.autoLinks = null; this.nextAutoLinksAt = Date.now() + 10 * 60000; this.publish();
      }
    })();
    this.publish();
    return this.autoLinks;
  }
  dbLinkAction(action,ids) {
    if (['view','progress','stop','local','all'].includes(action)) return this.dbLinks.run(action);
    if (!this.sync.configured()) throw Error('서버 자동 저장 연결을 먼저 설정해주세요.');
    return this.dbLinks.run(action,ids,partnerRelay({serverUrl:this.config.serverUrl,token:this.token},this.partnerKeys),this.partnerKeys);
  }
  rememberCoverage(source, data) {
    try {
      const result = recordCoverage(this.profile, source, data);
      if (!result) return;
      this.coverage[source] = result.history;
      this.log(result.message);
    } catch (error) { this.log(`목록 수집 범위 기록 실패: ${error.message}`); }
  }
  snapshot() {
    const autoLinks = this.config.linkPreflight ? null : { running: !!this.autoLinks, nextAt: this.autoLinks ? null : this.nextAutoLinksAt,
      progress: this.autoLinks ? linkProgress(this.dbLinks.progress) : null, last: this.autoLinks ? null : this.lastLinkProgress };
    const coverage = Object.fromEntries(Object.entries(this.coverage).filter(([, rows]) => rows.length)
      .map(([market, rows]) => [market, rows.slice(0, this.running ? 1 : 8)]));
    return { ...this.state, coverage, appVersion: this.version, config: { ...this.config }, outputDir: this.outputDir, busy: !!this.running, server: { ...this.sync.status(), autoLinks, tokenSet: !!this.token, partnerKeysSet:validKeys(this.partnerKeys), freshSupported: this.sync.capabilities.includes(FRESH_KIND) } };
  }
  freshGateFile() { return path.join(this.profile, 'checkpoints', 'rocketfresh-gate.json'); }
  // Bounded, secret-free status for the renderer: only the cooldown end and a short reason code.
  refreshFreshStatus(engine = this.freshEngine) {
    try {
      const active = activeAccessCooldown({ profile: this.profile, gateFile: this.freshGateFile(), engine, checkpointFile: this.checkpoint(FRESH) });
      this.state.fresh = { cooldown: active ? { until: active.manual ? null : new Date(active.until).toISOString(), manual: active.manual === true, reason: String(active.reason).slice(0, 60), notice: accessNotice(active, active.origin === 'shared' ? null : LABELS[FRESH]) } : null };
    } catch { this.state.fresh = { cooldown: null }; }
    return this.state.fresh.cooldown;
  }
  async loadFresh() {
    // Lazy: the Fresh engine/browser are only loaded when stage 5 or a standalone Fresh run actually starts.
    const engine = await import('./engine/rocketfresh.mjs');
    const browser = await import('./fresh-browser.mjs');
    if (typeof engine.initialize !== 'function' || typeof engine.step !== 'function' || typeof engine.close !== 'function' ||
        typeof browser.createFreshContext !== 'function') throw new Error('로켓프레시 수집 모듈 형식이 올바르지 않습니다.');
    this.freshEngine = engine;
    return { engine, browser };
  }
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
    // Stage 5 runs after stages 1-4 in the sequential round when enabled, or alone when Rocket Fresh is selected.
    const fresh = source === FRESH || (source === 'all' && this.config.collectRocketFresh === true);
    const lists = source === 'all' ? SOURCES : source === FRESH ? [] : [source];
    this.stopRequested = false;
    this.state.stageUpload = null; this.state.stageHistory = {};
    if ((source === 'all' || (!resume && source !== FRESH && this.config.checkRegisteredPrices)) && this.config.uploadEnabled && !this.sync.configured()) {
      this.state.count = 0; this.state.actions = 0; this.state.startedAt = null; this.state.currentSource = null;
      this.blockStage(source === 'all' ? SOURCES[0] : source, '서버 주소와 업로드 토큰을 저장한 뒤 시작해주세요. PC에만 저장하려면 서버 자동 저장을 꺼주세요.');
      return this.snapshot();
    }
    this.state.phase = 'running'; this.state.count = 0; this.state.actions = 0;
    this.state.startedAt = new Date().toISOString();
    this.state.lastAction = resume ? '저장된 결과 이어받는 중' : '목록 브라우저 여는 중';
    this.state.error = null;
    if (!override || this.config.repeat) this.state.nextRunAt = this.config.repeat ? Date.now() + this.config.intervalMinutes * 60000 : null;
    this.running = this.cycle(lists, resume, { fresh }).finally(() => { this.running = null; this.publish(); });
    this.publish();
    return this.snapshot();
  }
  setStage(market, status, message, access = null) {
    const prior = this.state.stageUpload;
    if (prior?.market === market && prior.status === status && prior.message === message && (prior.access || null) === access) return;
    const next = { market, status, message, ...(access ? { access } : {}) };
    this.state.stageUpload = next; this.state.stageHistory = { ...this.state.stageHistory, [market]: next };
    this.publish();
  }
  blockStage(market, message, access = null) {
    this.state.phase = 'error'; this.state.error = message; this.state.nextRunAt = null;
    this.state.lastAction = `${LABELS[market] || '기존 등록 상품'} 단계 중단`;
    this.setStage(market, 'blocked', message, access); this.log(`${this.state.lastAction} · ${message}`);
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
  // Stage 5. Never opens Coupang while a shared access cooldown is active, and never sends to a server that did not
  // advertise rocketfresh_v1 for this credential. Returns { status: done|cooldown|skipped|failed|stopped, count, partial }.
  async freshStep(resume) {
    const market = FRESH;
    this.state.currentSource = FRESH; this.state.phase = 'running'; this.state.stageUpload = null;
    this.state.count = 0; this.state.actions = 0; this.state.lastAction = `${LABELS[FRESH]} 수집 준비`;
    this.publish();
    let modules;
    try { modules = await this.loadFresh(); }
    catch (error) { this.blockStage(market, `로켓프레시 수집 모듈을 불러오지 못했습니다: ${error.message}`); return { status: 'failed', count: 0 }; }
    const cooldown = this.refreshFreshStatus(modules.engine);
    if (cooldown) {
      this.state.lastAction = `${LABELS[FRESH]} · ${cooldown.notice}`;
      this.setStage(market, 'blocked', `${cooldown.notice} · 로켓프레시에 접속하지 않았습니다. 이전 단계 결과는 그대로 보존합니다.`, cooldown.notice);
      this.log(this.state.lastAction);
      return { status: 'cooldown', count: 0 };
    }
    if (this.config.uploadEnabled && this.sync.configured()) {
      if (!this.sync.capabilities.includes(FRESH_KIND)) {
        // Refresh the credential-bound capability once (joins a poll already in flight, bounded).
        await this.pollServer();
        for (let i = 0; i < 40 && this.polling && !this.stopRequested; i++) await new Promise(resolve => setTimeout(resolve, 250));
      }
      if (!this.sync.capabilities.includes(FRESH_KIND)) {
        this.state.lastAction = `${LABELS[FRESH]} 단계 건너뜀 · 서버 미지원`;
        this.setStage(market, 'skipped', '서버가 로켓프레시 수신(rocketfresh_v1)을 알리지 않아 5단계를 열지 않았습니다. 1~4단계 결과는 그대로 보존합니다.');
        this.log(`${LABELS[FRESH]} 단계 건너뜀 · 연결된 서버가 rocketfresh_v1 수신을 지원하지 않습니다.`);
        return { status: 'skipped', count: 0 };
      }
    }
    if (this.stopRequested) { await this.confirmStage(market, { files: [] }); return { status: 'stopped', count: 0 }; }
    const outcome = await this.runFresh(resume, modules);
    const count = Number.isSafeInteger(outcome?.count) ? outcome.count : 0;
    const active = this.refreshFreshStatus(modules.engine);
    const access = active?.notice || (outcome?.accessBlocked && accessNotice(outcome.accessBlocked, LABELS[FRESH]));
    if (outcome?.cooldownActive) {
      this.setStage(market, 'blocked', `${access} · 로켓프레시에 접속하지 않았습니다.`, access);
      this.log(`${LABELS[FRESH]} · ${access}`);
      return { status: 'cooldown', count: 0 };
    }
    if (this.stopRequested) { await this.confirmStage(market, outcome); return { status: 'stopped', count }; }
    if (outcome?.disposition === 'unsupported') {
      this.setStage(market, 'skipped', `서버 수신 기능(rocketfresh_v1)이 확인되지 않아 ${count}개를 내 PC에만 저장했습니다.`);
      if (outcome.errorAfterDelivery) { this.blockStage(market, outcome.errorAfterDelivery, access); return { status: 'failed', count }; }
      return { status: 'skipped', count };
    }
    // A Fresh run with no rows is never a success, whatever the reason.
    if (outcome?.disposition === 'empty' || (outcome?.disposition !== 'failed' && count < 1)) {
      this.blockStage(market, outcome?.errorAfterDelivery || '로켓프레시 결과가 0개입니다. 성공으로 처리하지 않고 회차를 멈췄습니다.', access);
      return { status: 'failed', count };
    }
    if (!await this.confirmStage(market, outcome)) return { status: this.stopRequested ? 'stopped' : 'failed', count };
    if (outcome.errorAfterDelivery && outcome.accessBlocked) {
      this.setStage(market, 'blocked', `${outcome.errorAfterDelivery} 수집한 ${count}개는 저장했고 다음 회차 예약은 유지합니다.`, access);
      this.log(`${LABELS[FRESH]} 접근 제한 · ${outcome.errorAfterDelivery} 다음 회차 예약은 유지합니다.`);
      return { status: 'done', count, partial: true, blocked: true };
    }
    if (outcome.errorAfterDelivery) { this.failAfterStage(market, outcome.errorAfterDelivery); return { status: 'failed', count }; }
    return { status: 'done', count, partial: outcome.partial === true };
  }
  async runFresh(resume, { engine, browser }) {
    const source = FRESH;
    const checkpointFile = this.checkpoint(source);
    const stopFile = path.join(path.dirname(checkpointFile), 'stop');
    const gateFile = this.freshGateFile();
    fs.mkdirSync(path.dirname(checkpointFile), { recursive: true });
    fs.rmSync(stopFile, { force: true });
    const runId = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_') + '-' + source;
    let job, failure, context = null;
    let outcome = { disposition: 'failed', files: [], count: 0, message: '로켓프레시 목록을 열지 못했습니다. 접근 상태와 인터넷 연결을 확인해주세요.' };
    const blocker = powerSaveBlocker.start('prevent-app-suspension');
    this.log(`${LABELS[source]} ${resume ? '이어 ' : ''}수집을 시작했습니다.`);
    try {
      context = browser.createFreshContext();
      this.freshContext = context;
      job = await engine.initialize({ context, config: { ...this.config, sourceUrl: engine.SOURCE_URL, maxRunMinutes: 180, closeTabOnFinish: true },
        // The 2-page cursor always continues from the last Fresh checkpoint (also on repeat/new rounds); the engine alone
        // validates the seed (source, URL, next link, age) and otherwise starts at page 1. No cursor is invented here.
        helpers: browser.helpers, checkpointFile, runId, seedFile: resume || fs.existsSync(checkpointFile) ? checkpointFile : null, gateFile });
      this.freshJob = job;
      while (job.status === 'running') {
        if (this.stopRequested) { fs.writeFileSync(stopFile, 'stop'); try { engine.requestStop?.(job); } catch {} }
        const progress = await engine.step(job, 1);
        this.state.count = Number.isSafeInteger(progress?.count) ? progress.count : this.state.count;
        this.state.actions = Number.isSafeInteger(progress?.actions) ? progress.actions : this.state.actions;
        if (typeof progress?.lastAction === 'string') this.state.lastAction = `${LABELS[source]} · ${progress.lastAction.slice(0, 160)}`;
        this.publish();
      }
    } catch (error) {
      failure = error;
      if (error?.code !== 'RP_FRESH_COOLDOWN') { this.state.error = error.message; this.log(`${LABELS[source]} 수집 중단: ${error.message}`); }
    } finally {
      try {
        if (job) {
          await engine.close(job, !!failure || this.stopRequested);
          const data = readJson(checkpointFile);
          data.sourceKey = source;
          if (failure) { data.errors ||= []; data.errors.push(failure.message); }
          writeJson(checkpointFile, data);
          const folder = saveExport(this.outputDir, source, data);
          this.state.lastResults[source] = this.summary(data);
          this.state.count = data.productCount || 0;
          this.state.phase = this.stopRequested ? 'stopping' : 'running';
          this.state.lastAction = `${LABELS[source]} ${(data.productCount || 0).toLocaleString()}개 ${data.stopReason && FRESH_NORMAL_STOPS.has(data.stopReason) ? '수집' : '부분 결과'} 저장`;
          this.state.lastFolder = folder;
          this.log(`${this.state.lastAction} · JSON / CSV 저장 완료`);
          const products = Array.isArray(data.products) ? data.products.length : 0;
          const count = products === data.productCount ? products : 0;
          outcome = { disposition: count ? 'local' : 'empty', files: [], count, partial: !FRESH_NORMAL_STOPS.has(data.stopReason) };
          const block = freshAccessBlock(data, failure);
          if (!block && !failure && !this.stopRequested && FRESH_NORMAL_STOPS.has(data.stopReason)) this.rememberCoverage(source, data);
          if (block) {
            this.recordFreshBlock(engine, gateFile, block);
            outcome.accessBlocked = block; outcome.partial = true;
            outcome.errorAfterDelivery = `${accessNotice(block, LABELS[FRESH])} · 로켓프레시와 등록 상품 점검을 중단합니다.`;
          } else if (failure) outcome.errorAfterDelivery = `${LABELS[source]} 수집 중단: ${failure.message}`;
          else if (FRESH_FAILED_STOPS.has(data.stopReason)) outcome.errorAfterDelivery = `${LABELS[source]} 목록 확인 실패(${data.stopReason}) · 사이트 구조나 접근 상태를 확인해주세요.`;
          const deliver = this.config.uploadEnabled === true && this.sync.configured();
          if (count && deliver) {
            if (this.sync.capabilities.includes(FRESH_KIND)) { outcome.files = [this.sync.enqueue(source, data)]; outcome.disposition = 'queued'; }
            else outcome.disposition = 'unsupported';
          }
          if (outcome.errorAfterDelivery) this.sync.event('error', `${outcome.errorAfterDelivery} (${count}개 부분 저장)`);
        } else if (failure?.code === 'RP_FRESH_COOLDOWN') {
          outcome = { ...outcome, cooldownActive: true, accessBlocked: failure, message: '접근 제한 대기 중' };
          this.state.phase = 'running';
        } else {
          const block = freshAccessBlock(null, failure);
          if (block) {
            this.recordFreshBlock(engine, gateFile, block);
            outcome = { ...outcome, accessBlocked: block, errorAfterDelivery: `${accessNotice(block, LABELS[FRESH])} · 로켓프레시와 등록 상품 점검을 중단합니다.` };
            outcome.message = outcome.errorAfterDelivery;
            outcome.access = accessNotice(block, LABELS[FRESH]);
          }
          this.state.phase = this.stopRequested ? 'partial' : 'error';
          this.state.lastAction = '로켓프레시 목록을 열지 못했습니다. 접근 상태와 인터넷 연결을 확인해주세요.';
          if (!this.stopRequested) this.sync.event('error', `${LABELS[source]} 목록을 열지 못했습니다: ${failure?.message || '알 수 없는 오류'}`);
        }
      } catch (error) {
        outcome = { ...outcome, disposition: 'failed', message: `결과 저장 또는 전송 준비 실패: ${error.message}` };
        this.state.phase = 'error'; this.state.error = error.message;
        this.log(`결과 저장 확인 필요: ${error.message}`);
        this.sync.event('error', `${LABELS[source]} 결과 저장 실패: ${error.message}`);
      }
      try { await context?.close(); } catch {}
      this.freshContext = null; this.freshJob = null;
      if (powerSaveBlocker.isStarted(blocker)) powerSaveBlocker.stop(blocker);
      fs.rmSync(stopFile, { force: true });
      this.publish();
    }
    return outcome;
  }
  recordFreshBlock(engine, gateFile, block) {
    try { recordSharedCooldown(this.profile, block); } catch (error) { this.log(`접근 제한 기록 실패: ${error.message}`); }
    try { engine?.recordBlock?.(gateFile, { status: block.status, retryAfter: block.retryAfter, reason: block.reason }); } catch {}
    this.log(accessNotice(block, LABELS[FRESH]));
    try { this.state.registered = registeredStatus(this.profile); } catch {}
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
    if (!outcome || outcome.disposition === 'failed') return this.blockStage(market, outcome?.message || '로컬 저장 또는 전송 준비에 실패했습니다.', outcome?.access);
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
          const why = reason === 'capability' ? (market === FRESH ? '로켓프레시 수신 서버 확인 대기' : '가격 전용 서버 연결 확인 대기') : this.sync.lastUploadError ? '연결 또는 응답 오류 · 재시도 대기' : reason === 'db-pending' ? '서버 접수됨 · DB 저장 확인 대기' : 'DB 저장 확인 대기';
          this.setStage(market, 'waiting', `${why} ${pending}건${when}`);
        },
      });
    } catch { return this.blockStage(market, '전송 상태를 확인할 수 없습니다. 대기열과 로컬 결과를 확인해주세요.'); }
    if (this.stopRequested || receipt.status === 'stopped') return stopped();
    if (receipt.held) {
      outcome.partial = true;
      this.state.linkPartial=true;
      if (receipt.status==='held') {
        this.setStage(market,'local',`딥링크 확인 대기 ${receipt.held}개 · PC에만 보관 중`);
        return true;
      }
    }
    if (receipt.status !== 'confirmed') {
      const messages = { rejected: '서버가 결과를 거부했습니다. 보류 파일과 로컬 결과를 확인해주세요.', unconfigured: '서버 설정이 없어 DB 저장을 확인하지 못했습니다.', unconfirmed: '이 파일의 DB 저장을 확인하지 못했습니다. 로컬 결과와 대기열을 확인해주세요.' };
      return this.blockStage(market, messages[receipt.status] || '해당 결과의 서버 저장 확인이 없습니다.');
    }
    const saved = Number.isSafeInteger(receipt.saved) ? ` · 서버 반영 ${receipt.saved}건` : '';
    const reviewed = Number.isSafeInteger(receipt.reviewed) ? ` · 검토 ${receipt.reviewed}건` : '';
    this.setStage(market, 'confirmed', `해당 단계 ${files.length}개 파일 DB 처리 확인${reviewed}${saved}${receipt.held?' · PC 보류 '+receipt.held+'개':''}`);
    return true;
  }
  async cycle(sources, resume, { fresh = false } = {}) {
    this.state.linkPartial=false;
    const results = []; let total = 0, partial = false, market = sources[0] ?? FRESH;
    try {
      for (const source of sources) {
        if (this.stopRequested) return;
        market = source; this.state.currentSource = source; this.state.stageUpload = null;
        const hold = resume ? null : listAccessHold(this.profile, source);
        if (hold) {
          const access = accessNotice(hold, '목록');
          partial = true; results.push(`${LABELS[source]} ${access}`);
          this.setStage(source, 'skipped', `${access} · 이 목록에 접속하지 않습니다.`, access);
          this.log(`${LABELS[source]} 건너뜀 · 목록 ${access}`);
          continue;
        }
        this.state.phase = 'running'; this.state.count = 0; this.state.actions = 0;
        this.state.lastAction = `${LABELS[source]} 수집 준비`; this.publish();
        const outcome = await this.run(source, resume);
        const count = Number.isSafeInteger(outcome?.count) ? outcome.count : 0;
        total += count; partial ||= outcome?.partial === true;
        results.push(`${LABELS[source]} ${count}개${outcome?.partial ? '(부분)' : ''}`);
        if (!await this.confirmStage(source, outcome)) { this.state.count = total; return; }
        if (outcome?.access) {
          partial = true;
          const receipt = this.state.stageHistory[source];
          this.setStage(source, receipt.status, `${outcome.access} · ${receipt.message}`, outcome.access);
        }
        if (outcome?.errorAfterDelivery) { this.state.count = total; this.failAfterStage(source, outcome.errorAfterDelivery); return; }
      }
      let registered = null;
      if (sources.length && !resume && this.config.checkRegisteredPrices === true && !this.stopRequested) {
        market = 'registered'; registered = await this.registeredStep('auto');
        const held = registered?.blocked === true && this.state.stageUpload?.status === 'blocked' && this.state.phase !== 'error';
        if (this.stopRequested || (this.state.stageUpload?.status === 'blocked' && !held) || this.state.stageUpload?.status === 'stopped' || this.state.phase === 'error') { this.state.count = total; return; }
        partial ||= !!(registered?.blocked || registered?.errors || registered?.cancelled);
      }
      let freshResult = null;
      if (fresh && !this.stopRequested) {
        market = FRESH; freshResult = await this.freshStep(resume);
        const count = Number.isSafeInteger(freshResult?.count) ? freshResult.count : 0;
        if (this.stopRequested || !freshResult || ['failed', 'stopped'].includes(freshResult.status) || this.state.phase === 'error') { this.state.count = total + count; return; }
        if (freshResult.status === 'done') { total += count; partial ||= freshResult.partial === true; results.push(`${LABELS[FRESH]} ${count}개${freshResult.blocked ? '(접근 제한)' : ''}`); }
        else { partial = true; results.push(`${LABELS[FRESH]} ${freshResult.status === 'skipped' ? '건너뜀(서버 미지원)' : '접근 제한 대기'}`); }
      }
      if (this.stopRequested) return;
      partial ||= !!this.state.linkPartial; this.state.count = total; this.state.phase = partial ? 'partial' : 'complete';
      this.state.lastAction = `이번 회차 ${partial ? '부분 완료' : '완료'} · 목록 ${total.toLocaleString()}개` + (registered ? ` · 기존 상품 점검 ${registered.checked}개` : '') +
        (freshResult ? ` · ${LABELS[FRESH]} ${freshResult.status === 'done' ? `${freshResult.count}개` : freshResult.status === 'skipped' ? '건너뜀(서버 미지원)' : '접근 제한 대기'}` : '');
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
        const message = summary.blocked ? summary.access : '기존 상품 가격 점검을 마치지 못했습니다. 점검 기록을 확인해주세요.';
        if (summary.blocked) {
          // The shared cooldown keeps stages 4-5 away from product pages; list stages 1-3 continue next round.
          const next = this.state.nextRunAt;
          const detail = next ? `${message} · 다음 회차 예약은 유지합니다.` : message;
          this.setStage('registered', 'blocked', detail, message);
          this.log(`기존 등록 상품 단계 · ${detail}`);
          if (trigger === 'manual') { this.state.phase = 'partial'; this.state.lastAction = `등록 링크 가격 점검 · ${message}`; }
          this.state.nextRunAt = next;
          return summary;
        }
        this.failAfterStage('registered', message); return summary;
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
      this.refreshFreshStatus();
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
          let access = null;
          try {
            const hold = noteListAccess(this.profile, source, data);
            if (hold?.until > Date.now()) {
              access = accessNotice(hold, '목록');
              this.log(`${LABELS[source]} · ${access}`);
            }
          } catch (error) { this.log(`목록 접근 기록 실패: ${error.message}`); }
          const folder = saveExport(this.outputDir, source, data);
          if (!failure && !this.stopRequested && !access) this.rememberCoverage(source, data);
          this.state.lastResults[source] = this.summary(data);
          this.state.count = data.productCount;
          this.state.phase = this.stopRequested ? 'stopping' : 'running';
          this.state.lastAction = `${data.productCount.toLocaleString()}개 ${data.collectionComplete ? '수집 완료' : '부분 결과 저장'}`;
          this.state.lastFolder = folder;
          this.log(`${this.state.lastAction} · JSON / CSV 저장 완료`);
          // Return only this export's durable outbox handle. cycle() waits for this file, not a global flush.
          outcome = { disposition: data.productCount ? 'local' : 'empty', files: [], count: data.productCount, partial: !data.collectionComplete, access };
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
      try { if (this.freshJob) this.freshEngine?.requestStop?.(this.freshJob); } catch {}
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
      // With the upload-time link check off, server-assigned single links never wait for collection or the batch fill
      // (an unclaimed job would still spend a quota slot). With it on, collection keeps priority as before.
      const partnerIdle = !this.config.linkPreflight || (!this.dbLinks.busy && !this.sync.flushing && !this.sync.pending().length && !this.running);
      if (!this.sync.lastPollError && partnerIdle && validKeys(this.partnerKeys)) {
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
            const source = [...COLLECTABLE, 'all'].includes(command.source) ? command.source : 'all';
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
      if (!this.sync.lastPollError) this.maybeAutoLinks();
    } finally { this.polling = false; }
  }
  showBrowser() { (this.freshContext?.page?.() || this.page)?.show?.(); }
  async shutdown() {
    clearInterval(this.timer); clearInterval(this.pollTimer); clearTimeout(this.firstPoll);
    this.nextAutoLinksAt = Infinity;
    if (this.autoLinks) { this.dbLinks.run('stop'); await Promise.race([this.autoLinks, new Promise(resolve => setTimeout(resolve, 15000))]); }
    this.stop(); if (this.running) await this.running;
  }
}
