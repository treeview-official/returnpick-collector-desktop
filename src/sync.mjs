// Server upload, retry outbox, heartbeat and remote commands. No Electron imports (unit-testable).
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';

export const RETRY_MINUTES = [1, 2, 5, 10, 30, 60];
const SOURCES = ['returns', 'goldbox', 'specials'];
const PRICE_CHECK = 'registered_price_check_v1';
// Rocket Fresh category rows (stage 5). Sent only to a server that advertised this capability for this credential,
// as a normal gzip list POST to rp-ingest.php?market=rocketfresh; never to an old NAS or the generic list route.
export const FRESH_SOURCE = 'rocketfresh';
export const FRESH_KIND = 'rocketfresh_v1';
export const FRESH_QUERY = 'market=rocketfresh';
const KNOWN_CAPABILITIES = [PRICE_CHECK, FRESH_KIND];
const targetId = s => createHash('sha256').update(JSON.stringify([s.serverUrl,s.token])).digest('hex');

export function endpoint(serverUrl, file, query = '') {
  const base = new URL(serverUrl.endsWith('/') ? serverUrl : serverUrl + '/');
  const url = new URL(file, base);
  if (query) url.search = query;
  return url.href;
}

export function validServerUrl(value) {
  if (value === '') return true;
  try {
    const url = new URL(value);
    if (url.username || url.password) return false;
    return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  } catch { return false; }
}

export class ServerSync extends EventEmitter {
  constructor({ profile, getServer, linkQueue=null, log = () => {}, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 90000,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), tickMs = 250 }) {
    super();
    this.outboxDir = path.join(profile, 'outbox');
    this.rejectedDir = path.join(this.outboxDir, 'rejected');
    fs.mkdirSync(this.outboxDir, { recursive: true });
    this.linkQueue=linkQueue; this.getServer = getServer; this.log = log; this.fetch = fetchImpl; this.now = now; this.timeoutMs = timeoutMs;
    this.sleep = sleep; this.tickMs = tickMs;
    this.failures = 0; this.nextAttemptAt = 0;
    this.pendingReceipt = null; this.flushing = null;
    // Small in-memory ledger of outcomes seen by this process: a missing file alone never counts as delivered.
    this.receipts = new Map(); this.meta = new Map();
    this.lastUploadAt = null; this.lastUploadError = null; this.lastPollAt = null; this.lastPollError = null;
  }
  // Capability belongs only to this server and credential, not to the last server visited by the app.
  get capabilities() { return this.peer === targetId(this.getServer()) && this.peerUntil > this.now() ? [...(this.peerCaps || [])] : []; }
  configured() { const s = this.getServer(); return !!(s.enabled !== false && s.serverUrl && s.token); }
  pending() {
    try { return fs.readdirSync(this.outboxDir).filter(name => name.endsWith('.json.gz')).sort(); } catch { return []; }
  }
  status() {
    return { preflight:this.linkQueue?.status, configured: this.configured(), outbox: this.pending().length, awaitingDb: !!this.pendingReceipt, failures: this.failures,
      nextAttemptAt: this.nextAttemptAt || null, lastUploadAt: this.lastUploadAt, lastUploadError: this.lastUploadError,
      lastPollAt: this.lastPollAt, lastPollError: this.lastPollError,
      partnerLinks: this.configured() && this.partnerPeer === targetId(this.getServer()) && this.peerUntil > this.now() ? this.partnerLinks : null };
  }
  changed() { this.emit('change', this.status()); }

  // Saves the finished run to the outbox first, so nothing is lost if the server is unreachable.
  enqueue(source, data) {
    const fresh = source === FRESH_SOURCE;
    if ((!SOURCES.includes(source) && !fresh) || !/^[\w-]+$/.test(data?.runId || '')) throw new Error('업로드할 수집 정보가 올바르지 않습니다.');
    const server = this.getServer();
    const check = data.checkKind === PRICE_CHECK;
    if (data.checkKind && !check) throw Error('지원하지 않는 점검 형식입니다.');
    if (check && (!this.configured() || !this.capabilities.includes(PRICE_CHECK) || data.collectionComplete !== false || data.status !== 'partial'))
      throw Error('등록 가격 점검 수신이 확인된 서버에만 보낼 수 있습니다.');
    if (fresh && (check || !this.configured() || !this.capabilities.includes(FRESH_KIND)))
      throw Error('로켓프레시 수신(rocketfresh_v1)이 확인된 서버에만 보낼 수 있습니다.');
    // An empty Fresh run is never a deliverable result (and never a DB success).
    if (fresh && (data.sourceKey !== FRESH_SOURCE || data.kind !== FRESH_KIND || data.checkKind !== undefined || !Array.isArray(data.products) || !data.products.length || data.productCount !== data.products.length))
      throw Error('보낼 로켓프레시 결과가 없습니다.');
    const body = zlib.gzipSync(JSON.stringify({ agent: server.agent || 'collector', source, data }));
    const suffix = check ? `.verified-${targetId(server)}` : fresh ? `.fresh-${targetId(server)}` : '';
    const file = path.join(this.outboxDir, `${String(this.now()).padStart(15, '0')}-${data.runId}${suffix}.json.gz`);
    fs.writeFileSync(file + '.tmp', body);
    fs.renameSync(file + '.tmp', file);
    const name = path.basename(file);
    this.receipts.delete(name); this.meta.set(name, { source, runId: data.runId });
    // No backoff reset here: a new file must not bypass a retry window or a pending DB receipt.
    this.changed();
    return file;
  }
  remember(name, status, extra = {}) {
    this.receipts.delete(name); this.meta.delete(name);
    this.receipts.set(name, { status, ...extra });
    if (this.receipts.size > 256) this.receipts.delete(this.receipts.keys().next().value);
  }
  runOf(name, payload) {
    if (!this.meta.has(name)) {
      const { source, data } = JSON.parse(zlib.gunzipSync(payload, { maxOutputLength: 64 * 1024 * 1024 }));
      this.meta.set(name, { source, runId: data?.runId });
    }
    return this.meta.get(name);
  }
  routable(name) {
    const verified = name.match(/\.verified-([a-f0-9]{64})\.json\.gz$/);
    const fresh = name.match(/\.fresh-([a-f0-9]{64})\.json\.gz$/);
    if (fresh) return fresh[1] === targetId(this.getServer()) && this.capabilities.includes(FRESH_KIND);
    return !verified || (verified[1] === targetId(this.getServer()) && this.capabilities.includes(PRICE_CHECK));
  }

  async request(file, query, body, gzip = false, proof=null) {
    const server = this.getServer();
    const response = await this.fetch(endpoint(server.serverUrl, file, query), {
      method: 'POST', redirect: 'error',
      headers: { ...(proof?{'X-RP-Worker':proof}:{}), 'Authorization': `Bearer ${server.token}`, 'X-RP-Token': server.token, 'Content-Type': 'application/json',
        ...(gzip ? { 'Content-Encoding': 'gzip' } : {}), 'User-Agent': 'ReturnPick-Collector' },
      body, signal: AbortSignal.timeout(this.timeoutMs),
    });
    let json = null;
    try { json = await response.json(); } catch {}
    // Any 202 (or pending flag) means "not yet in the DB"; nothing else from that body is trusted.
    if (response.status === 202 || json?.pending === true) return { pending: true, receipt: /^[a-f0-9]{64}$/.test(json?.receipt) ? json.receipt : null };
    if (!response.ok || !json?.ok) {
      const error = new Error(`서버 응답 ${response.status}${json?.error ? ' · ' + json.error : ''}`);
      error.status = response.status;
      throw error;
    }
    return json;
  }

  // Sends queued runs oldest first. Retries with backoff; a rejected (4xx except 401/408/429) file is set aside.
  // Single-flight: a call during a running flush joins it instead of reporting early.
  flush(force = false) {
    if (this.flushing) return this.flushing;
    if (!this.configured() || (!force && this.now() < this.nextAttemptAt)) return Promise.resolve(this.status());
    this.flushing = this.drain(force).catch(error => { this.lastUploadError = error.message; this.nextAttemptAt = this.now() + 60000; })
      .finally(() => { this.flushing = null; this.changed(); }).then(() => this.status());
    return this.flushing;
  }
  async drain(force) {
      this.linkQueue?.wake(this,force);
      for (const name of this.pending()) {
        const file = path.join(this.outboxDir, name);
        // Never send a price-only check to an old full-row ingest endpoint, including after restart.
        if (!this.routable(name)) continue;
        const verified = name.includes('.verified-');
        const fresh = name.includes('.fresh-');
        try {
          let payload=fs.readFileSync(file);
          const linked = !verified && this.linkQueue ? await this.linkQueue.load(this,file,payload) : null;
          if (linked) {
            if (!linked.payload) {
              this.linkQueue.finish(file,linked);
              this.remember(name,'held',{held:linked.held,note:linked.note});
              this.failures=0; this.nextAttemptAt=0; this.lastUploadError=null;
              continue;
            }
            payload=linked.payload;
          }
          const id=createHash('sha256').update(payload).digest('hex');
          let result;
          if (verified) {
            result = await this.request('rp-registered-prices.php','',payload,true);
            if (!result.pending && (!Number.isSafeInteger(result.reviewed) || result.reviewed < 1 || result.reviewed > 8 || result.saved > result.reviewed))
              throw Error('가격 점검 저장 확인을 기다리는 중입니다.');
          } else {
            if (this.pendingReceipt === id) result=await this.request('rp-ingest.php','receipt='+id,'{}');
            if (!result || result.missing) result=linked
              ? await this.request('rp-preflight.php','action=ingest'+(fresh?'&'+FRESH_QUERY:''),payload,true,linked.proof)
              : await this.request('rp-ingest.php',fresh ? FRESH_QUERY : '',payload,true);
          }
          if (result.pending) {
            // Our receipt: ask by receipt next time. Missing/foreign receipt: still only waiting, re-offer later (server dedups by hash).
            const ours = result.receipt===id;
            this.pendingReceipt=ours ? id : 'unmatched';
            this.lastUploadError=ours ? null : 'DB 저장 확인 응답을 기다리는 중입니다.';
            this.nextAttemptAt=this.now()+30000;
            break;
          }
          // Only a receipt for this exact run, source, kind and payload counts; zero saved is allowed only for checks.
          const run = this.runOf(name, payload);
          // Fresh receipts must name the exact run, payload hash and kind explicitly (no defaults) and save at least one row.
          const freshOk = !fresh || (run.source === FRESH_SOURCE && result.runId === run.runId && result.receipt === id && result.kind === FRESH_KIND);
          if ((linked && result.saved!==linked.pass) || !result.ok || !freshOk || result.source !== run.source || (result.runId ?? run.runId) !== run.runId || (result.receipt ?? id) !== id ||
              (result.kind ?? null) !== (verified ? PRICE_CHECK : fresh ? FRESH_KIND : null) || !Number.isSafeInteger(result.saved) || result.saved<(verified ? 0 : 1))
            throw Error('DB 저장 확인 응답을 기다리는 중입니다.');
          this.pendingReceipt=null;
          if (linked) this.linkQueue.finish(file,linked);
          else fs.rmSync(file, { force: true });
          this.remember(name, 'confirmed', { ...(linked?{held:linked.held}:{}), source: run.source, saved: result.saved, reviewed: verified ? result.reviewed : null });
          this.failures = 0; this.nextAttemptAt = 0;
          this.lastUploadAt = new Date(this.now()).toISOString(); this.lastUploadError = null;
          this.log(`서버 DB 저장 확인 · ${result.source} ${Number(result.saved).toLocaleString()}개`);

        } catch (error) {
          if (error.status===409 && error.message.includes('unverified option') && !verified && this.linkQueue) {
            // No receipt exists and the server revoked a cached mapping between check and submit.
            this.pendingReceipt=null;
            for(const suffix of ['.links','.links.ready','.links.rest']) fs.rmSync(file+suffix,{force:true});
          }
          if ([400,413,422].includes(error.status)) {
            this.pendingReceipt = null;
            fs.mkdirSync(this.rejectedDir, { recursive: true });
            fs.renameSync(file, path.join(this.rejectedDir, name));
            for(const ext of ['.links','.links.rest','.links.ready']) if(fs.existsSync(file+ext))
              fs.renameSync(file+ext,path.join(this.rejectedDir,name+ext));
            this.remember(name, 'rejected', { error: error.message });
            this.lastUploadError = `서버가 거부해 보류함: ${error.message}`;
            this.log(this.lastUploadError);
            await this.event('error', `업로드 거부(${name}): ${error.message}`);
            continue;
          }
          this.failures++;
          const wait = RETRY_MINUTES[Math.min(this.failures - 1, RETRY_MINUTES.length - 1)];
          this.nextAttemptAt = this.now() + wait * 60000;
          this.lastUploadError = error.message;
          this.log(`서버 업로드 실패(${this.failures}회) · ${wait}분 뒤 재시도: ${error.message}`);
          if (this.failures === 3) await this.event('error', `업로드가 3회 연속 실패했습니다: ${error.message}`);
          break;
        }
      }
  }

  // Resolves only when every file returned by enqueue() has a verified DB receipt (or a definite non-success).
  // Never forces a send: respects retry backoff and the 30 s pending-receipt window, joins a running flush,
  // and checks shouldStop every tick so a stop returns promptly even if the network hangs.
  async waitForUploads(files, { shouldStop = () => false, onWaiting = () => {} } = {}) {
    const outbox = path.resolve(this.outboxDir);
    const names = [].concat(files ?? []).map(file => typeof file === 'string' && path.dirname(path.resolve(file)) === outbox &&
      /^[\w.-]+\.json\.gz$/.test(path.basename(file)) ? path.basename(file) : null);
    let last = '';
    for (;;) {
      const states = names.map(name => !name ? 'unknown' :
        this.receipts.get(name)?.status ?? (fs.existsSync(path.join(outbox, name)) ? 'pending' : 'unknown'));
      const count = state => states.filter(s => s === state).length;
      const waiting = names.filter((name, i) => states[i] === 'pending');
      const progress = () => ({ pending: waiting.length, reason: this.flushing ? 'uploading' : waiting.some(name => !this.routable(name)) ? 'capability' :
        this.pendingReceipt ? 'db-pending' : this.failures ? 'retry' : 'queued', nextAttemptAt: this.nextAttemptAt || null });
      // Server-reported counts of the confirmed files only (null when absent), so a 0-row CAS result never reads as a change.
      const sum = key => names.reduce((total, name) => { const n = this.receipts.get(name)?.[key];
        return Number.isSafeInteger(n) ? (total ?? 0) + n : total; }, null);
      const done = status => ({ status, total: names.length, confirmed: count('confirmed'), rejected: count('rejected'),
        ...(sum('held')?{held:sum('held')}:{}), saved: sum('saved'), reviewed: sum('reviewed'), ...progress(), error: status === 'confirmed' ? null : names.map(name => this.receipts.get(name)?.error).find(Boolean) ?? this.lastUploadError });
      if (!names.length || count('unknown')) return done('unconfirmed');
      if (count('rejected')) return done('rejected');
      if (!waiting.length) return done(count('held')?'held':'confirmed');
      if (shouldStop()) return done('stopped');
      if (!this.configured()) return done('unconfigured');
      // Only start a flush that can send one of these files; otherwise just tick (an instant no-op flush must not spin).
      if (!this.flushing && this.now() >= this.nextAttemptAt && waiting.some(name => this.routable(name))) this.flush();
      const update = progress(), key = JSON.stringify(update);
      if (key !== last) { last = key; try { onWaiting(update); } catch {} }
      await Promise.race([this.flushing, this.sleep(this.tickMs)].filter(Boolean));
      await new Promise(resolve => setImmediate(resolve));   // always yield to timers/IO between checks
    }
  }

  async poll(state) {
    if (!this.configured()) return [];
    try {
      const peer = targetId(this.getServer());
      const result = await this.request('rp-agent.php', 'action=poll', JSON.stringify({ agent: this.getServer().agent, state: { ...state, outbox: this.pending().length } }));
      this.peerCaps = Array.isArray(result.capabilities) ? KNOWN_CAPABILITIES.filter(kind => result.capabilities.includes(kind)) : [];
      this.peer = this.peerCaps.length ? peer : null;
      this.peerUntil = this.now() + 120000;
      this.partnerPeer = peer;
      this.partnerLinks = result.partnerLinks ?? null;
      this.lastPollAt = new Date(this.now()).toISOString(); this.lastPollError = null;
      return Array.isArray(result.commands) ? result.commands : [];
    } catch (error) {
      this.peer = null; this.peerCaps = []; this.partnerPeer = null; this.lastPollError = error.message;
      return [];
    } finally { this.changed(); }
  }
  async ack(id, result) {
    try { await this.request('rp-agent.php', 'action=ack', JSON.stringify({ agent: this.getServer().agent, id, result })); } catch {}
  }
  async event(level, message) {
    if (!this.configured()) return;
    try { await this.request('rp-agent.php', 'action=event', JSON.stringify({ agent: this.getServer().agent, level, message })); } catch {}
  }
}
