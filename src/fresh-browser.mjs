// Dedicated Electron window for the Rocket Fresh category list (src/engine/rocketfresh.mjs).
// - Own partition (no shared cookies with other collectors), default Electron user agent, no fingerprint changes, no proxy.
// - No Chrome debugger/CDP, no request or response body interception, no internal API reads. The page DOM is only read.
// - Sandboxed renderer without Node, no preload, popups/permissions/downloads/HTTP auth/client certificates refused.
// - Main-frame navigation limited to URLs the engine approved (the category page and the observed next page link).
// - Main document HTTP status and Retry-After are recorded read-only so the engine can stop on 401/403/429.
import { BrowserWindow, session } from 'electron';
import { SOURCE_URL } from './engine/rocketfresh.mjs';
export { helpers } from './page-helpers.mjs';

const PARTITION = 'persist:returnpick-rocketfresh';
const pages = new Map(); // webContents id -> FreshPage
let freshSession = null;

const normalize = url => { try { const u = new URL(url); u.hash = ''; return u.href; } catch { return null; } };

function getSession() {
  if (freshSession) return freshSession;
  const s = session.fromPartition(PARTITION);
  s.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  s.setPermissionCheckHandler(() => false);
  s.on('will-download', event => event.preventDefault());
  s.webRequest.onBeforeRequest((details, callback) => {
    const page = pages.get(details.webContentsId);
    if (!page || details.resourceType !== 'mainFrame' || page.allowed(details.url)) return callback({});
    page.blocked ||= String(details.url).slice(0, 300);
    callback({ cancel: true });
  });
  s.webRequest.onHeadersReceived((details, callback) => {
    const page = pages.get(details.webContentsId);
    if (page && details.resourceType === 'mainFrame') {
      page.lastStatus = details.statusCode;
      const header = Object.entries(details.responseHeaders || {}).find(([name]) => name.toLowerCase() === 'retry-after');
      page.lastRetryAfter = header ? String([].concat(header[1])[0]).slice(0, 100) : null;
    }
    callback({}); // headers pass through unchanged
  });
  freshSession = s;
  return s;
}

const withTimeout = (promise, ms, message) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]).finally(() => clearTimeout(timer));
};

export class FreshPage {
  constructor({ show = true, sourceUrl = SOURCE_URL, maxResultBytes = 2 * 1024 * 1024 } = {}) {
    this.approved = new Set([normalize(sourceUrl)]);
    this.logs = [];
    this.lastStatus = null; this.lastRetryAfter = null; this.blocked = null;
    this.maxResultBytes = maxResultBytes;
    this.window = new BrowserWindow({
      width: 1400, height: 1000, useContentSize: true, show, title: 'ReturnPick · 로켓프레시 목록', autoHideMenuBar: true,
      webPreferences: { session: getSession(), nodeIntegration: false, nodeIntegrationInSubFrames: false, contextIsolation: true, sandbox: true,
        webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, devTools: false, spellcheck: false, backgroundThrottling: false },
    });
    const wc = this.window.webContents;
    this.wcId = wc.id;
    pages.set(this.wcId, this);
    this.window.on('closed', () => pages.delete(this.wcId));
    wc.setAudioMuted(true);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    const guard = (event, url) => { if (!this.allowed(url)) { this.blocked ||= String(url).slice(0, 300); event.preventDefault(); } };
    wc.on('will-navigate', guard);
    wc.on('will-redirect', (event, url, _inPlace, mainFrame) => { if (mainFrame) guard(event, url); });
    wc.on('login', (event, _details, _authInfo, callback) => { event.preventDefault(); callback(); });
    wc.on('select-client-certificate', (event, _url, _list, callback) => { event.preventDefault(); callback(); });
    wc.on('console-message', details => { this.logs.push({ level: details?.level, message: String(details?.message || '').slice(0, 300) }); if (this.logs.length > 30) this.logs.shift(); });
  }
  allowNavigation(url) { const href = normalize(url); if (href) this.approved.add(href); }
  allowed(url) { const href = normalize(url); return !!href && this.approved.has(href); }
  async goto(url, { timeout = 30000 } = {}) {
    if (this.isClosed()) throw new Error('로켓프레시 브라우저가 닫혔습니다.');
    if (!this.allowed(url)) throw new Error('허용되지 않은 목록 주소입니다.');
    this.lastStatus = null; this.lastRetryAfter = null; this.blocked = null;
    try { await withTimeout(this.window.webContents.loadURL(url), timeout, '목록을 30초 안에 열지 못했습니다.'); }
    catch (error) {
      // A blocked status page or a refused redirect is reported to the engine instead of retried.
      if (!this.blocked && ![401, 403, 429].includes(this.lastStatus)) throw error;
    }
    return { status: this.lastStatus, retryAfter: this.lastRetryAfter, url: this.url(), blocked: this.blocked };
  }
  async evaluate(fn, arg) {
    if (this.isClosed()) throw new Error('로켓프레시 브라우저가 닫혔습니다.');
    const script = `(async () => { try { const value = await (${fn.toString()})(${JSON.stringify(arg ?? null)}); const text = JSON.stringify(value);
      return text.length > ${this.maxResultBytes} ? { ok: false, error: 'result_too_large' } : { ok: true, text }; }
      catch (error) { return { ok: false, error: String(error && error.message || error).slice(0, 300) }; } })()`;
    const result = await withTimeout(this.window.webContents.executeJavaScript(script), 15000, '목록 읽기 시간이 초과되었습니다.');
    if (!result?.ok) throw new Error(result?.error || '목록을 읽지 못했습니다.');
    return JSON.parse(result.text);
  }
  url() { return this.isClosed() ? '' : this.window.webContents.getURL(); }
  isClosed() { return this.window.isDestroyed(); }
  async close() { if (!this.isClosed()) this.window.destroy(); pages.delete(this.wcId); }
  show() { if (!this.isClosed()) this.window.show(); }
  async setViewportSize({ width, height }) { if (!this.isClosed()) this.window.setContentSize(width, height); }
}

// Context passed to engine.initialize({context}). One page at a time.
export function createFreshContext({ show = true } = {}) {
  let current = null;
  return {
    async newPage() { if (current && !current.isClosed()) await current.close(); current = new FreshPage({ show }); return current; },
    page: () => current,
    async close() { if (current && !current.isClosed()) await current.close(); current = null; },
  };
}
