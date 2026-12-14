// Extra named accounts inside one connector, like several mailboxes in one mail app.
//
// The connector itself is signed in as its owner (the person who connected it in Claude or
// ChatGPT). The owner can add more Acumatica accounts under a name they choose ("add account
// Team-B"): the server returns a sign-in link, that person signs in on Acumatica, and the server
// keeps the account's refresh token in Azure Key Vault. Tools then accept `account: "Team-B"`.
//
// Each stored account belongs to exactly one owner: it is found by a hash of the owner's
// Acumatica user ID, so no other user of the connector can see or use it.
import crypto from 'node:crypto';
import express from 'express';
import { config, acuIdentity } from './config.js';
import { AcumaticaClient } from './acumatica.js';

export const ACCOUNT_NAME = /^[A-Za-z0-9-]{1,32}$/; // Key Vault secret names allow letters, digits and -
const CALLBACK = '/accounts/callback';
const LINK_MINUTES = 15;

const sha = (s) => crypto.createHash('sha256').update(s).digest();
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const ownerKey = (ownerSub) => sha(`owner:${ownerSub}`).toString('hex').slice(0, 24);
const secretName = (ownerSub, label) => `acct-${ownerKey(ownerSub)}-${label.toLowerCase()}`;

// ---------- storage ----------
class MemoryStore {
  constructor() { this.m = new Map(); }
  async get(name) { return this.m.get(name) ?? null; }
  async set(name, value) { this.m.set(name, value); }
  async delete(name) { this.m.delete(name); }
  async list(prefix) { return [...this.m.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v); }
}

class KeyVaultStore {
  constructor(url) { this.url = url; }
  async client() {
    if (!this.c) {
      const [{ SecretClient }, { DefaultAzureCredential }] = await Promise.all([
        import('@azure/keyvault-secrets'), import('@azure/identity')]);
      this.c = new SecretClient(this.url, new DefaultAzureCredential());
    }
    return this.c;
  }
  async get(name) {
    const c = await this.client();
    try { return JSON.parse((await c.getSecret(name)).value); } catch (e) {
      if (e.statusCode === 404) return null;
      throw e;
    }
  }
  async set(name, value) {
    const c = await this.client();
    const body = JSON.stringify(value);
    const opts = { contentType: 'application/json', tags: { kind: 'acumatica-account' } };
    try { await c.setSecret(name, body, opts); } catch (e) {
      // A removed account stays soft-deleted for a while; bring the name back and overwrite it.
      if (e.statusCode !== 409) throw e;
      await (await c.beginRecoverDeletedSecret(name)).pollUntilDone();
      await c.setSecret(name, body, opts);
    }
  }
  async delete(name) {
    const c = await this.client();
    try { await c.beginDeleteSecret(name); } catch (e) { if (e.statusCode !== 404) throw e; }
  }
  async list(prefix) {
    const c = await this.client();
    const out = [];
    for await (const p of c.listPropertiesOfSecrets()) {
      if (p.name.startsWith(prefix) && p.enabled !== false) {
        const v = await this.get(p.name);
        if (v) out.push(v);
      }
    }
    return out;
  }
}

function makeStore() {
  if (config.keyVaultUrl) return new KeyVaultStore(config.keyVaultUrl);
  if (config.accountStore === 'memory') {
    console.warn('Extra accounts are kept in memory only (ACCOUNT_STORE=memory): for local testing.');
    return new MemoryStore();
  }
  return null;
}

// ---------- link state: encrypted, so the server keeps nothing while someone signs in ----------
const stateKey = () => sha(`state:${config.clientSecret}`);

function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', stateKey(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
  return b64u(Buffer.concat([iv, c.getAuthTag(), data]));
}

function unseal(s) {
  try {
    const buf = Buffer.from(String(s), 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', stateKey(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString());
  } catch { return null; }
}

// ---------- Acumatica token calls (as this server's Connected Application) ----------
async function tokenRequest(params) {
  const res = await fetch(`${acuIdentity}/connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error_description || data.error || `Acumatica sign-in failed (${res.status})`);
    err.code = data.error;
    throw err;
  }
  return data;
}

async function userinfo(accessToken) {
  const res = await fetch(`${acuIdentity}/connect/userinfo`, { headers: { Authorization: `Bearer ${accessToken}` } });
  return res.ok ? res.json().catch(() => null) : null;
}

// ---------- the manager ----------
export class Accounts {
  constructor() {
    this.store = (config.clientId && config.clientSecret) ? makeStore() : null;
    this.tokens = new Map();   // secret name -> { token, expires }
    this.pending = new Map();  // secret name -> in-flight refresh (refresh tokens may be one-time use)
  }

  get enabled() { return !!this.store; }

  notEnabled() {
    return 'Extra accounts are not set up on this server. An admin needs to set KEYVAULT_URL, OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET (see README → Several accounts in one connector).';
  }

  /** Sign-in link that adds `label` for `ownerSub`. */
  link(ownerSub, label) {
    const verifier = b64u(crypto.randomBytes(32));
    const url = new URL(`${acuIdentity}/connect/authorize`);
    url.search = new URLSearchParams({
      client_id: config.clientId,
      response_type: 'code',
      redirect_uri: `${config.publicUrl}${CALLBACK}`,
      scope: config.scopes,
      state: seal({ o: ownerSub, l: label, v: verifier, e: Date.now() + LINK_MINUTES * 60000 }),
      code_challenge: b64u(sha(verifier)),
      code_challenge_method: 'S256',
      prompt: 'login',
    }).toString();
    return url.toString();
  }

  async list(ownerSub) {
    const rows = await this.store.list(`acct-${ownerKey(ownerSub)}-`);
    return rows.map((r) => ({ account: r.label, acumatica_user: r.user, added: r.added }));
  }

  async remove(ownerSub, label) {
    const name = secretName(ownerSub, label);
    const rec = await this.store.get(name);
    if (!rec) return false;
    this.tokens.delete(name);
    try { // end the sign-in at Acumatica too
      await fetch(`${acuIdentity}/connect/revocation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, token: rec.refresh_token, token_type_hint: 'refresh_token' }),
      });
    } catch { /* best effort */ }
    await this.store.delete(name);
    return true;
  }

  /** An Acumatica client acting as the stored account `label` of `ownerSub`. */
  async client(ownerSub, label) {
    const name = secretName(ownerSub, label);
    const hit = this.tokens.get(name);
    if (hit && hit.expires > Date.now() + 60000) return { client: new AcumaticaClient(hit.token), label: hit.label };
    if (!this.pending.has(name)) {
      this.pending.set(name, this.refresh(name, label).finally(() => this.pending.delete(name)));
    }
    const t = await this.pending.get(name);
    return { client: new AcumaticaClient(t.token), label: t.label };
  }

  async refresh(name, label) {
    const rec = await this.store.get(name);
    if (!rec) throw new Error(`There is no account named "${label}". Add it with add_account, or see list_accounts.`);
    let data;
    try {
      data = await tokenRequest({ grant_type: 'refresh_token', refresh_token: rec.refresh_token });
    } catch (e) {
      if (e.code === 'invalid_grant') throw new Error(`The sign-in for account "${rec.label}" has expired. Add it again with add_account to sign in once more.`);
      throw e;
    }
    if (data.refresh_token && data.refresh_token !== rec.refresh_token) {
      await this.store.set(name, { ...rec, refresh_token: data.refresh_token });
    }
    const t = { token: data.access_token, expires: Date.now() + (Number(data.expires_in) || 3600) * 1000, label: rec.label };
    this.tokens.set(name, t);
    return t;
  }

  /** GET /accounts/callback: Acumatica sends the browser back here after the sign-in. */
  router() {
    const r = express.Router();
    r.get(CALLBACK, async (req, res) => {
      const page = (title, msg, status = 200) => res.status(status).type('html').send(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>` +
        `<body style="font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h2>${title}</h2><p>${msg}</p></body>`);
      if (!this.enabled) return page('Not available', 'Extra accounts are not set up on this server.', 404);
      if (req.query.error) return page('Sign-in cancelled', 'No account was added. You can close this tab.', 400);
      const st = unseal(req.query.state);
      if (!st || !req.query.code) return page('Link not valid', 'Ask Claude for a new add-account link.', 400);
      if (st.e < Date.now()) return page('Link expired', `Sign-in links work for ${LINK_MINUTES} minutes. Ask Claude for a new one.`, 400);
      try {
        const data = await tokenRequest({
          grant_type: 'authorization_code', code: String(req.query.code),
          redirect_uri: `${config.publicUrl}${CALLBACK}`, code_verifier: st.v,
        });
        if (!data.refresh_token) return page('Not added', 'Acumatica did not allow a lasting sign-in (offline access) for this application.', 400);
        const info = await userinfo(data.access_token);
        const user = info?.sub || 'unknown';
        await this.store.set(secretName(st.o, st.l), {
          label: st.l, user, refresh_token: data.refresh_token, added: new Date().toISOString(),
        });
        this.tokens.set(secretName(st.o, st.l), { token: data.access_token, expires: Date.now() + (Number(data.expires_in) || 3600) * 1000, label: st.l });
        const same = user === st.o ? ' Note: this is the same Acumatica user as your main sign-in.' : '';
        return page(`Account "${st.l}" added`, `Signed in as ${user.replace(/[<>&"]/g, '')}. You can close this tab and go back to the chat.${same}`);
      } catch (e) {
        console.error('Add account failed:', e.message);
        return page('Not added', 'Acumatica did not accept the sign-in. Ask Claude for a new link and try again.', 400);
      }
    });
    return r;
  }
}
