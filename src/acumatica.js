import { config, acuIdentity } from './config.js';

export class AcumaticaError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// Collect field-level errors Acumatica puts inside a 422 response, e.g.
// { TimeActivity: { Project: { error: "'Project' cannot be empty." } } }
function collectErrors(node, path = [], out = []) {
  if (!node || typeof node !== 'object') return out;
  for (const [k, v] of Object.entries(node)) {
    if (k === 'error' && typeof v === 'string') out.push(path.length ? `${path.join('.')}: ${v}` : v);
    else if (v && typeof v === 'object' && k !== '_links') collectErrors(v, [...path, k], out);
  }
  return out;
}

/** One Acumatica REST client per MCP request, acting as the signed-in user (their bearer token). */
export class AcumaticaClient {
  constructor(token) {
    this.token = token;
    this.used = false;
  }

  async request(method, path, { query, body } = {}) {
    const url = new URL(`${config.acumaticaUrl}/entity/${config.endpoint}/${path}`);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    this.used = true;
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
    if (!res.ok) {
      if (res.status === 401) throw new AcumaticaError('Your Acumatica sign-in has expired. Reconnect the connector in Claude.', 401);
      const details = data ? collectErrors(data) : [];
      const msg = details.length ? details.join('; ') : (data?.exceptionMessage || data?.message || text.slice(0, 500));
      throw new AcumaticaError(`Acumatica ${method} ${path} failed (${res.status}): ${msg}`, res.status);
    }
    return data;
  }

  get(path, query) { return this.request('GET', path, { query }); }
  put(path, body, query) { return this.request('PUT', path, { body, query }); }
  post(path, body) { return this.request('POST', path, { body }); }
  del(path) { return this.request('DELETE', path); }

  /** End the API session so it does not hold an Acumatica license slot. The token stays valid. */
  async logout() {
    if (!this.used) return;
    try {
      await fetch(`${config.acumaticaUrl}/entity/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${this.token}` } });
    } catch { /* best effort */ }
  }
}

// ---- token check via Acumatica userinfo (cached briefly) ----
const cache = new Map(); // token -> { expires, user }
const CACHE_MS = 5 * 60 * 1000;

/**
 * Returns { valid: true, user } or { valid: false }.
 * A token without the openid scope gets 403 from userinfo: we cannot check it, so we let it through.
 */
export async function checkToken(token) {
  const hit = cache.get(token);
  if (hit && hit.expires > Date.now()) return { valid: true, user: hit.user };
  let res;
  try {
    res = await fetch(`${acuIdentity}/connect/userinfo`, { headers: { Authorization: `Bearer ${token}` } });
  } catch {
    return { valid: true, user: null }; // Acumatica unreachable: let the tool call report it
  }
  if (res.status === 401) { cache.delete(token); return { valid: false }; }
  const user = res.ok ? await res.json().catch(() => null) : null;
  cache.set(token, { expires: Date.now() + CACHE_MS, user });
  if (cache.size > 5000) cache.clear();
  return { valid: true, user };
}
