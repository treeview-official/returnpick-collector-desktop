import path from 'node:path';
import { readJson, writeJson } from './storage.mjs';

const markets = { returns: '반품마켓', goldbox: '골드박스', specials: '판매자특가', rocketfresh: '로켓프레시' };
export const COVERAGE_LIMITS = { entries: 30000, history: 24, ttl: 30 * 86400000, staleAfter: 3 };
const keyPattern = /^\d{1,24}:\d{1,24}:\d{1,24}$/;
const active = new Set(['new', 'observed', 'reappeared']);
const states = new Set([...active, 'pending', 'stale', 'soldOut', 'ended']);
const fileFor = (profile, source) => path.join(profile, 'checkpoints', `coverage-${source}.json`);
const number = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const validRun = id => typeof id === 'string' && /^[\w-]{1,160}$/.test(id);
const validId = id => (typeof id === 'string' && /^\d{1,24}$/.test(id)) || (Number.isSafeInteger(id) && id >= 0);

// Only bounded, whitelisted counters leave this module for the renderer. No prices or product metadata.
function historyOf(saved, now) {
  const rows = Array.isArray(saved?.history) ? saved.history : saved ? [saved] : [];
  return rows.slice(0, COVERAGE_LIMITS.history).filter(r => validRun(r?.runId) && Date.parse(r.at) >= now - COVERAGE_LIMITS.ttl).map(r => ({
    runId: r.runId, at: new Date(Date.parse(r.at)).toISOString(), pageOnly: r.pageOnly === true, alert: r.alert === true,
    before: number(r.before), count: number(r.count), fresh: number(r.fresh), observed: number(r.observed),
    pending: number(r.pending ?? r.missing), reappeared: number(r.reappeared ?? r.back), soldOut: number(r.soldOut),
    ended: number(r.ended), stale: number(r.stale), trimmed: number(r.trimmed), legacy: r.legacy === true || r.pending == null,
  }));
}
export function coverageHistory(profile, source, now = Date.now()) {
  if (!Object.hasOwn(markets, source)) return [];
  return historyOf(readJson(fileFor(profile, source)), now);
}

function previousEntries(saved, now) {
  const entries = new Map();
  const cutoff = now - COVERAGE_LIMITS.ttl;
  if (saved?.entries) {
    for (const [key, e] of Object.entries(saved.entries)) {
      if (!keyPattern.test(key) || !states.has(e?.state) || !Number.isFinite(e.lastSeen) || e.lastSeen < cutoff) continue;
      entries.set(key, { state: e.state, firstSeen: number(e.firstSeen), lastSeen: e.lastSeen,
        observations: number(e.observations), misses: number(e.misses), end: Number.isFinite(e.end) ? e.end : null });
    }
  } else if (Date.parse(saved?.at) >= cutoff) {
    // 1.5.9 saved only active IDs and one round of unexpired, missing deals.
    const at = Date.parse(saved.at);
    for (const group of ['seen', 'waiting']) {
      for (const [key, end] of Object.entries(saved[group] || {})) {
        if (keyPattern.test(key)) entries.set(key, { state: group === 'seen' ? 'observed' : 'pending',
          firstSeen: at, lastSeen: at, observations: 1, misses: group === 'seen' ? 0 : 1, end: Number.isFinite(end) ? end : null });
      }
    }
  }
  return entries;
}

// The three full-list engines finish with collectionComplete. Fresh normally finishes a page window,
// never a catalogue: even a no_next_link window cannot establish absence of an earlier option.
export function recordCoverage(profile, source, data, now = Date.now()) {
  if (!Object.hasOwn(markets, source) || !validRun(data?.runId) || !Array.isArray(data.products)) return null;
  const promo = source === 'specials' || source === 'goldbox';
  // Untagged 1.5.9 inputs were valid only for the two deal markets. New exports always supply sourceKey.
  if ((data.sourceKey ?? (promo ? source : null)) !== source) return null;
  const pageOnly = source === 'rocketfresh';
  if (pageOnly ? !['page_limit', 'no_next_link'].includes(data.stopReason) || data.cooldown
    : data.collectionComplete !== true || (data.status && data.status !== 'complete')) return null;
  if (data.productCount != null && data.productCount !== data.products.length) return null;
  const file = fileFor(profile, source), previous = readJson(file);
  const history = historyOf(previous, now);
  if (previous?.runId === data.runId || history.some(r => r.runId === data.runId)) return null;
  const prior = previousEntries(previous, now), current = new Map();
  for (const p of data.products) {
    const ids = [p?.productId, p?.itemId, p?.vendorItemId];
    if (!ids.every(validId) || (p.sourceKey && p.sourceKey !== source)) continue;
    const key = ids.join(':'), observed = Date.parse(p.observedAt) || 0;
    const end = promo ? Date.parse(p.promotionEndAtEstimated) : NaN;
    const state = p.soldOut === true ? 'soldOut' : end <= now ? 'ended' : null;
    const other = current.get(key);
    if (!other || observed > other.observed || (observed === other.observed && (state === 'soldOut' || !other.state))) {
      current.set(key, { observed, state, end: Number.isFinite(end) ? end : null });
    }
  }
  const report = { runId: data.runId, at: new Date(now).toISOString(), pageOnly, before: 0, count: 0,
    fresh: 0, observed: 0, reappeared: 0, pending: 0, soldOut: 0, ended: 0, stale: 0,
    missing: 0, back: 0, cleared: 0, trimmed: 0, alert: false };
  const next = new Map();
  for (const [key, row] of current) {
    const old = prior.get(key);
    const state = row.state || (!old ? 'new' : active.has(old.state) ? 'observed' : 'reappeared');
    if (active.has(state)) report.count++;
    report[state === 'new' ? 'fresh' : state]++;
    next.set(key, { state, firstSeen: old?.firstSeen ?? now, lastSeen: now, observations: (old?.observations || 0) + 1,
      misses: 0, end: row.end });
  }
  for (const [key, old] of prior) {
    if (pageOnly) {
      if (!current.has(key)) next.set(key, old);
      continue;
    }
    if (active.has(old.state)) report.before++;
    // Preserve the old one-round, deadline-only counters independently of the longer option lifecycle.
    if (old.state === 'pending' && old.misses === 1 && old.end > old.lastSeen) {
      if (active.has(next.get(key)?.state)) report.back++; else report.cleared++;
    }
    if (current.has(key)) continue;
    if (old.state !== 'soldOut' && old.state !== 'ended') {
      if (old.end !== null && old.end <= now) {
        old.state = 'ended'; report.ended++;
      } else {
        old.misses++;
        old.state = old.misses >= COVERAGE_LIMITS.staleAfter ? 'stale' : 'pending';
        report[old.state]++;
        if (old.misses === 1 && old.end > now) report.missing++;
      }
    }
    next.set(key, old);
  }
  if (pageOnly) report.before = history[0]?.count ?? 0;
  report.alert = !pageOnly && report.before >= 20 && (report.count < report.before * .7 || report.missing >= report.before * .4);
  let retained = [...next];
  if (retained.length > COVERAGE_LIMITS.entries) {
    report.trimmed = retained.length - COVERAGE_LIMITS.entries;
    retained.sort((a, b) => b[1].lastSeen - a[1].lastSeen);
    retained.length = COVERAGE_LIMITS.entries;
  }
  const recent = [report, ...history].slice(0, COVERAGE_LIMITS.history);
  const saved = { ...report, version: 2, entries: Object.fromEntries(retained), history: recent };
  if (promo) {
    saved.seen = {}; saved.waiting = {};
    for (const [key, e] of retained) {
      if (active.has(e.state)) saved.seen[key] = e.end;
      if (e.misses === 1 && e.state === 'pending' && e.end > now) saved.waiting[key] = e.end;
    }
  }
  writeJson(file, saved);
  const scope = pageOnly ? '페이지 관측' : report.alert ? '변동 주의' : '옵션 비교';
  const message = `${markets[source]} ${scope} · ${pageOnly ? '' : `이전 ${report.before} → `}현재 ${report.count} · 신규 ${report.fresh} · 정상 ${report.observed} · 재등장 ${report.reappeared} · 명시 품절 ${report.soldOut}`
    + (pageOnly ? ' · 누락 판정 안 함' : ` · 재확인 대기 ${report.pending} · 장기 미확인 ${report.stale}`)
    + (promo ? ` · 특가 마감 ${report.ended} · 마감 전 누락 ${report.missing}` : '');
  return { ...report, message, history: historyOf(saved, now) };
}
