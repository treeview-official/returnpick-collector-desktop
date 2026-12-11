// Settings validation (no Electron imports, unit-testable).
import { validServerUrl, FRESH_SOURCE, FRESH_KIND } from './sync.mjs';

// List stages 1-3 (order is the sequential round order). Stage 4 is the registered price check, stage 5 Rocket Fresh.
export const SOURCES = ['returns', 'goldbox', 'specials'];
export const FRESH = FRESH_SOURCE;
export { FRESH_KIND };
export const COLLECTABLE = [...SOURCES, FRESH];
export const LABELS = { returns: '반품마켓', goldbox: '골드박스', specials: '판매자특가 전체 탭', rocketfresh: '로켓프레시', all: '3개 목록' };
export const INTERVALS = [30, 60, 120, 180];
export const PRODUCTION_UPLOAD = 'https://todaykeywords.kr/project/returnpick/collector/';
// Options that may change while a collection is running.
export const SERVER_KEYS = ['serverUrl', 'token', 'agent', 'uploadEnabled', 'autoRun'];
export const defaults = Object.freeze({ sourceKey: 'returns', intervalMinutes: 60, repeat: false, pauseMs: 3000, scrollPixels: 650,
  autoRun: false, serverUrl: PRODUCTION_UPLOAD, agent: 'home-pc', uploadEnabled: true,
  // 4th stage after a normal collection: re-check prices of already registered links. Off unless the user turns it on.
  checkRegisteredPrices: false,
  // 5th stage after stage 4 in the sequential round: Rocket Fresh category. Off unless the user turns it on.
  collectRocketFresh: false,
  // Off: every collection is uploaded as collected and deep links are converted separately in the background.
  // On (1.5.3-1.5.7 behaviour): rows are uploaded only after this PC issued and verified their links.
  linkPreflight: false });

export function validateSettings(value, previous = defaults) {
  if (!value || typeof value !== 'object') throw new Error('설정 형식이 올바르지 않습니다.');
  const result = { ...defaults, ...previous };
  if ('sourceKey' in value) {
    if (![...COLLECTABLE, 'all'].includes(value.sourceKey)) throw new Error('수집할 목록을 선택해주세요.');
    result.sourceKey = value.sourceKey;
  }
  if ('intervalMinutes' in value) {
    if (!INTERVALS.includes(value.intervalMinutes)) throw new Error('반복 주기는 30분·1시간·2시간·3시간 중에서 고릅니다.');
    result.intervalMinutes = value.intervalMinutes;
  }
  if ('repeat' in value) result.repeat = value.repeat === true;
  if ('autoRun' in value) result.autoRun = value.autoRun === true;
  if ('checkRegisteredPrices' in value) result.checkRegisteredPrices = value.checkRegisteredPrices === true;
  if ('collectRocketFresh' in value) result.collectRocketFresh = value.collectRocketFresh === true;
  if ('linkPreflight' in value) result.linkPreflight = value.linkPreflight === true;
  if ('uploadEnabled' in value) result.uploadEnabled = value.uploadEnabled !== false;
  if ('pauseMs' in value) {
    if (!Number.isInteger(value.pauseMs) || value.pauseMs < 3000 || value.pauseMs > 10000) throw new Error('수집 간격은 3~10초입니다.');
    result.pauseMs = value.pauseMs;
  }
  if ('serverUrl' in value) {
    const url = typeof value.serverUrl === 'string' ? value.serverUrl.trim() : null;
    if (url === null || !validServerUrl(url)) throw new Error('서버 주소는 https:// 로 시작하는 폴더 주소여야 합니다.');
    result.serverUrl = url;
  }
  if ('agent' in value) {
    if (typeof value.agent !== 'string' || !/^[\w-]{1,40}$/.test(value.agent)) throw new Error('PC 이름은 영문·숫자·-·_ 40자 이내입니다.');
    result.agent = value.agent;
  }
  return result;
}
