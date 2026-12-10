import { sourceOption, PRICE_FIELDS } from '../src/registered-price.mjs';

export const checkKind = 'registered_price_check_v1';
const positive = v => Number.isSafeInteger(v) && v > 0 && v <= 2147483647;
const time = s => typeof s === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) && Number.isFinite(Date.parse(s));

export function validateChecks(source, data, now = Date.now()) {
  if (!['returns','goldbox','specials'].includes(source) || data?.sourceKey !== source ||
      data.checkKind !== checkKind || data.origin !== checkKind || data.collectionComplete !== false ||
      data.status !== 'partial' || !Array.isArray(data.products) || data.products.length !== data.productCount ||
      data.productCount < 1 || data.productCount > 8 || !time(data.startedAt) || !time(data.finishedAt) ||
      data.startedAt > data.finishedAt || Date.parse(data.finishedAt) > now) throw Error('Invalid price batch');
  const keys = new Set();
  for (const row of data.products) {
    const url = sourceOption({...row, sourceKey:source});
    const check = row.priceCheck;
    if (keys.has(url) || !time(row.observedAt) || row.observedAt < data.startedAt || row.observedAt > data.finishedAt ||
        !time(check?.previousObservedAt) || check.previousObservedAt >= row.observedAt || check.checkedAt !== row.observedAt ||
        check.kind !== checkKind || !['changed','confirmed'].includes(check.status) || !Array.isArray(check.fields) ||
        !(check.previousListedPrice === null || positive(check.previousListedPrice))) throw Error('Invalid option check');
    const prices = check.fields.filter(f => PRICE_FIELDS.includes(f));
    if (!(prices.includes('listedPrice') || (source === 'returns' && prices.includes('usedLowestPrice'))) ||
        prices.some(f => !positive(row[f]) || (source !== 'returns' && f === 'usedLowestPrice'))) throw Error('Invalid price evidence');
    keys.add(url);
  }
}

export function mergeChecked(source, old, input) {
  const check = input.priceCheck;
  if (!old || Date.parse(old.observedAt) !== Date.parse(check.previousObservedAt) ||
      (old.listedPrice ?? null) !== check.previousListedPrice) return null;
  const identity = row => sourceOption({...row, id:undefined, sourceKey:source});
  try { if (identity(old) !== identity(input)) return null; } catch { return null; }
  const row = {...old, observedAt:input.observedAt};
  for (const field of PRICE_FIELDS) {
    if (check.fields.includes(field)) row[field] = input[field];
    else if (old[field] > 0) return null;
  }
  const pct = input.listedDiscountPercent;
  if (check.fields.includes('listedDiscountPercent') && check.fields.includes('listedOriginalPrice') &&
      check.fields.includes('listedPrice') && Number.isInteger(pct) && pct >= 0 && pct <= 100) row.listedDiscountPercent = pct;
  else if (old.listedPrice !== row.listedPrice || old.listedOriginalPrice !== row.listedOriginalPrice) row.listedDiscountPercent = null;
  return row;
}
