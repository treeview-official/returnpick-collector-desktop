const hour = 3600000;
export function accessLimit(response, now = Date.now()) {
  const status = response.status();
  if (![401, 403, 429].includes(status)) return null;
  if (status !== 429) return { status: 'blocked', http: status, nextAttempt: null };
  const value = response.headers()['retry-after']?.trim();
  const until = /^\d+$/.test(value ?? '') ? now + Number(value) * 1000 : Date.parse(value);
  return { status: 'cooldown', http: status, nextAttempt: Math.max(now + hour, Number.isFinite(until) ? until : 0) };
}

export function eligible(previous, now = Date.now()) {
  return previous?.status !== 'blocked' && !(previous?.nextAttempt > now);
}

export function publishable(data) {
  return data?.collectionComplete === true && data.status === 'complete' &&
    Array.isArray(data.products) && data.products.length > 0 &&
    data.productCount === data.products.length;
}
