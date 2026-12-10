// Electron window used by stage 4 (registered price check) to open one public product page at a time.
// Separate in-memory session (no list-collector cookies, nothing persisted), sandboxed renderer without Node,
// no popups, permissions, downloads or HTTP auth, and main-frame navigation limited to the same product page.
// The page is only read: inspectDocument() is serialized and run inside the page (runInPage).
import { BrowserWindow, session } from 'electron';
import { navigationVerdict, runInPage } from './registered-stage.mjs';

const PARTITION = 'returnpick-registered-check'; // no "persist:" prefix → in-memory only
let current = null;        // the one page check in progress (checks are strictly sequential)
let sessionReady = null;   // session handlers are registered once per process, not once per round

function checkSession() {
  if (sessionReady) return sessionReady;
  const browserSession = session.fromPartition(PARTITION);
  browserSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  browserSession.setPermissionCheckHandler(() => false);
  browserSession.on('will-download', event => event.preventDefault());
  browserSession.webRequest.onBeforeRequest((details, callback) => {
    if (!current || details.webContentsId !== current.wcId || details.resourceType !== 'mainFrame') return callback({});
    const verdict = navigationVerdict(details.url, current.productId);
    if (verdict === 'allow') return callback({});
    current.blocked ||= { verdict };
    callback({ cancel: true });
  });
  // Read-only: records the main document status; headers are passed through unchanged.
  browserSession.webRequest.onHeadersReceived((details, callback) => {
    if (current && details.webContentsId === current.wcId && details.resourceType === 'mainFrame') {
      current.status = details.statusCode;
      const header = Object.entries(details.responseHeaders || {}).find(([name]) => name.toLowerCase() === 'retry-after');
      current.retryAfter = header ? String([].concat(header[1])[0]).slice(0, 100) : null;
    }
    callback({});
  });
  sessionReady = browserSession;
  return browserSession;
}

export function createInspector({ inspectDocument, loadTimeoutMs = 30000, settleMs = 2500, evalTimeoutMs = 15000, maxResultBytes = 256 * 1024 }) {
  if (typeof inspectDocument !== 'function') throw new Error('가격 확인 모듈이 없습니다.');
  const browserSession = checkSession();
  let window = null;
  const timeout = (promise, ms, message) => {
    let timer;
    return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]).finally(() => clearTimeout(timer));
  };

  async function inspect(url, { productId }) {
    if (navigationVerdict(url, productId) !== 'allow') return { blockedNavigation: { verdict: 'blocked' } };
    window = new BrowserWindow({
      width: 1280, height: 900, show: false, title: 'ReturnPick · 등록 링크 가격 점검', autoHideMenuBar: true,
      webPreferences: { session: browserSession, nodeIntegration: false, nodeIntegrationInSubFrames: false, contextIsolation: true, sandbox: true,
        webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, devTools: false, spellcheck: false, backgroundThrottling: false }
    });
    const own = window, wc = own.webContents;
    const state = current = { wcId: wc.id, productId: String(productId), status: null, retryAfter: null, blocked: null };
    const guard = (event, target) => {
      const verdict = navigationVerdict(target, state.productId);
      if (verdict !== 'allow') { state.blocked ||= { verdict }; event.preventDefault(); }
    };
    try {
      wc.setAudioMuted(true);
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-navigate', guard);
      wc.on('will-redirect', (event, target, _inPlace, mainFrame) => { if (mainFrame) guard(event, target); });
      wc.on('login', (event, _details, _authInfo, callback) => { event.preventDefault(); callback(); });
      wc.on('select-client-certificate', (event, _url, _list, callback) => { event.preventDefault(); callback(); });
      try { await timeout(wc.loadURL(url), loadTimeoutMs, 'load timeout'); }
      catch { if (!state.blocked && ![401, 403, 429].includes(state.status)) return { error: 'load_failed', httpStatus: state.status }; }
      if (state.blocked) return { blockedNavigation: state.blocked, httpStatus: state.status, retryAfter: state.retryAfter };
      if ([401, 403, 429].includes(state.status)) return { httpStatus: state.status, retryAfter: state.retryAfter };
      await new Promise(resolve => setTimeout(resolve, settleMs));
      if (own.isDestroyed()) return { error: 'closed' };
      const finalVerdict = navigationVerdict(wc.getURL(), state.productId);
      if (state.blocked || finalVerdict !== 'allow') return { blockedNavigation: state.blocked || { verdict: finalVerdict }, httpStatus: state.status };
      try {
        const observation = await runInPage(wc, inspectDocument, { timeoutMs: evalTimeoutMs, maxBytes: maxResultBytes });
        return { httpStatus: state.status, finalUrl: wc.getURL(), observation };
      } catch (error) {
        return { error: error.message === 'result_too_large' ? 'result_too_large' : 'inspect_failed', httpStatus: state.status };
      }
    } finally {
      if (current === state) current = null;
      if (!own.isDestroyed()) own.destroy();
      if (window === own) window = null;
    }
  }
  function close() {
    current = null;
    if (window && !window.isDestroyed()) window.destroy();
    window = null;
  }
  return { inspect, close };
}
