// Server upload, retry outbox, heartbeat and remote commands. No Electron imports (unit-testable).
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';

export const RETRY_MINUTES = [1, 2, 5, 10, 30, 60];
const SOURCES = ['returns', 'goldbox', 'specials'];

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
  constructor({ profile, getServer, log = () => {}, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 90000 }) {
    super();
    this.outboxDir = path.join(profile, 'outbox');
    this.rejectedDir = path.join(this.outboxDir, 'rejected');
    fs.mkdirSync(this.outboxDir, { recursive: true });
    this.getServer = getServer; this.log = log; this.fetch = fetchImpl; this.now = now; this.timeoutMs = timeoutMs;
    this.failures = 0; this.nextAttemptAt = 0;
    this.pendingReceipt = null;
    this.lastUploadAt = null; this.lastUploadError = null; this.lastPollAt = null; this.lastPollError = null;
  }
  configured() { const s = this.getServer(); return !!(s.enabled !== false && s.serverUrl && s.token); }
  pending() {
    try { return fs.readdirSync(this.outboxDir).filter(name => name.endsWith('.json.gz')).sort(); } catch { return []; }
  }
  status() {
    return { configured: this.configured(), outbox: this.pending().length, awaitingDb: !!this.pendingReceipt, failures: this.failures,
      nextAttemptAt: this.nextAttemptAt || null, lastUploadAt: this.lastUploadAt, lastUploadError: this.lastUploadError,
      lastPollAt: this.lastPollAt, lastPollError: this.lastPollError };
  }
  changed() { this.emit('change', this.status()); }

  // Saves the finished run to the outbox first, so nothing is lost if the server is unreachable.
  enqueue(source, data) {
    if (!SOURCES.includes(source) || !/^[\w-]+$/.test(data.runId || '')) throw new Error('업로드할 수집 정보가 올바르지 않습니다.');
    const server = this.getServer();
    const body = zlib.gzipSync(JSON.stringify({ agent: server.agent || 'collector', source, data }));
    const file = path.join(this.outboxDir, `${String(this.now()).padStart(15, '0')}-${data.runId}.json.gz`);
    fs.writeFileSync(file + '.tmp', body);
    fs.renameSync(file + '.tmp', file);
    this.nextAttemptAt = 0;
    this.changed();
    return file;
  }

  async request(file, query, body, gzip = false) {
    const server = this.getServer();
    const response = await this.fetch(endpoint(server.serverUrl, file, query), {
      method: 'POST', redirect: 'error',
      headers: { 'Authorization': `Bearer ${server.token}`, 'X-RP-Token': server.token, 'Content-Type': 'application/json',
        ...(gzip ? { 'Content-Encoding': 'gzip' } : {}), 'User-Agent': 'ReturnPick-Collector' },
      body, signal: AbortSignal.timeout(this.timeoutMs),
    });
    let json = null;
    try { json = await response.json(); } catch {}
    if (response.status === 202 && json?.pending === true && /^[a-f0-9]{64}$/.test(json.receipt)) return json;
    if (!response.ok || !json?.ok) {
      const error = new Error(`서버 응답 ${response.status}${json?.error ? ' · ' + json.error : ''}`);
      error.status = response.status;
      throw error;
    }
    return json;
  }

  // Sends queued runs oldest first. Retries with backoff; a rejected (4xx except 401/408/429) file is set aside.
  async flush(force = false) {
    if (!this.configured() || this.flushing) return this.status();
    if (!force && this.now() < this.nextAttemptAt) return this.status();
    this.flushing = true;
    try {
      for (const name of this.pending()) {
        const file = path.join(this.outboxDir, name);
        try {
          const payload=fs.readFileSync(file);
          const id=createHash('sha256').update(payload).digest('hex');
          let result;
          if (this.pendingReceipt === id)
            result=await this.request('rp-ingest.php','receipt='+id,'{}');
          if (!result || result.missing)
            result=await this.request('rp-ingest.php','',payload,true);
          if (result.pending && result.receipt===id) {
            this.pendingReceipt=id;
            this.lastUploadError=null;
            this.nextAttemptAt=this.now()+30000;
            break;
          }
          if (!result.ok || !SOURCES.includes(result.source) || !Number.isSafeInteger(result.saved) || result.saved<1)
            throw Error('DB 저장 확인 응답을 기다리는 중입니다.');
          this.pendingReceipt=null;
          fs.rmSync(file, { force: true });
          this.failures = 0; this.nextAttemptAt = 0;
          this.lastUploadAt = new Date(this.now()).toISOString(); this.lastUploadError = null;
          this.log(`서버 DB 저장 확인 · ${result.source} ${Number(result.saved).toLocaleString()}개`);
        } catch (error) {
          if ([400,413,422].includes(error.status)) {
            this.pendingReceipt = null;
            fs.mkdirSync(this.rejectedDir, { recursive: true });
            fs.renameSync(file, path.join(this.rejectedDir, name));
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
    } finally { this.flushing = false; this.changed(); }
    return this.status();
  }

  async poll(state) {
    if (!this.configured()) return [];
    try {
      const result = await this.request('rp-agent.php', 'action=poll', JSON.stringify({ agent: this.getServer().agent, state: { ...state, outbox: this.pending().length } }));
      this.lastPollAt = new Date(this.now()).toISOString(); this.lastPollError = null;
      return Array.isArray(result.commands) ? result.commands : [];
    } catch (error) {
      this.lastPollError = error.message;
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
