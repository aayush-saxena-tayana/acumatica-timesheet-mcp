// OAuth for the Claude / ChatGPT connector.
//
// The person always signs in on Acumatica's own page (e.g. with Active Directory), and Acumatica
// issues the tokens. This server is the OAuth server the AI app talks to. It runs in one of two modes:
//
// Broker mode (OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET set): anyone can connect with just the URL.
//  - Apps register themselves (RFC 7591 /register): no client ID or secret to type.
//  - Acumatica always sends the browser back to this server's one callback (config.callbackPath), so the
//    Connected Application needs only that redirect URI, whatever app or connector is used.
//  - The server exchanges the code with Acumatica, seals the tokens into its own short-lived,
//    single-use code for the app, and checks the app's PKCE at /token. Nothing is stored.
//  - Only known app callback addresses are accepted (Claude, ChatGPT, localhost, REDIRECT_URIS),
//    so a sign-in cannot be sent to someone else's site.
//
// Pass-through mode (no client secret on the server): every step is forwarded to Acumatica as-is,
// and each person enters the client ID and secret in their connector settings.
import express from 'express';
import { config, acuIdentity } from './config.js';
import { seal, unseal, s256, randomToken, sha } from './seal.js';
import { page } from './ui.js';

const SCOPES = config.scopes.split(/\s+/).filter(Boolean);
const CALLBACK = config.callbackPath;
export const CALLBACK_ROUTES = [...new Set([CALLBACK, '/oauth/callback', '/accounts/callback'])];
const SIGNIN_MINUTES = 15;
const CODE_MINUTES = 5;

export const PROFILE = /^[A-Za-z0-9_-]{1,32}$/;
export const brokerMode = () => !!(config.clientId && config.clientSecret);

export function protectedResourceMetadataUrl(profile) {
  return `${config.publicUrl}/.well-known/oauth-protected-resource${profile ? `/mcp/${profile}` : ''}`;
}

function resourceMetadata(req, res) {
  const profile = req.params.profile;
  if (profile !== undefined && !PROFILE.test(profile)) return res.status(404).json({ error: 'not_found' });
  res.json({
    resource: `${config.publicUrl}/mcp${profile ? `/${profile}` : ''}`,
    authorization_servers: [config.publicUrl],
    scopes_supported: SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: profile ? `Acumatica Timesheet (${profile})` : 'Acumatica Timesheet',
  });
}

function authServerMetadata(_req, res) {
  const broker = brokerMode();
  res.json({
    issuer: config.publicUrl,
    authorization_endpoint: `${config.publicUrl}/authorize`,
    token_endpoint: `${config.publicUrl}/token`,
    revocation_endpoint: `${config.publicUrl}/revoke`,
    ...(broker ? { registration_endpoint: `${config.publicUrl}/register` } : {}),
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: broker
      ? ['none', 'client_secret_post', 'client_secret_basic']
      : ['client_secret_post', 'client_secret_basic'],
    scopes_supported: SCOPES,
    // In broker mode this server adds iss to its redirects (RFC 9207). ChatGPT then uses its
    // fixed callback instead of one per connector.
    ...(broker ? { authorization_response_iss_parameter_supported: true } : {}),
  });
}

// ---------- which app callback addresses may receive a sign-in ----------
const KNOWN_REDIRECTS = [
  /^https:\/\/claude\.ai\/api\/mcp\/auth_callback$/,
  /^https:\/\/claude\.com\/api\/mcp\/auth_callback$/,
  /^https:\/\/chatgpt\.com\/connector_platform_oauth_redirect$/,
  /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]+$/,
  /^https:\/\/platform\.openai\.com\/apps-manage\/oauth$/,
  /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\/[^?#]*$/, // Claude Code, MCP Inspector, local tools
];

export function redirectAllowed(uri) {
  if (typeof uri !== 'string' || uri.length > 2000) return false;
  if (KNOWN_REDIRECTS.some((re) => re.test(uri))) return true;
  return config.extraRedirects.some((p) => (p.endsWith('*') ? uri.startsWith(p.slice(0, -1)) : uri === p));
}

function errorPage(res, status, title, message, extra = {}) {
  page(res, { status, kind: 'error', title, message, ...extra });
}

// ---------- is the Connected Application set up for this server? ----------
// Galaxy answers a bad client ID or a missing redirect URI with a bare "unauthorized_client"
// page. Ask it first (a plain request, no sign-in happens), and explain the fix on our own page.
const preflight = { ok: null, at: 0 };
export async function acumaticaAccepts(authorizeUrl) {
  if (preflight.ok !== null && Date.now() - preflight.at < (preflight.ok ? 10 * 60000 : 30000)) return preflight.ok;
  try {
    const r = await fetch(authorizeUrl, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    const loc = r.headers.get('location') || '';
    const ok = !(r.status >= 400 || /\/identity\/(ui\/)?error/i.test(loc));
    Object.assign(preflight, { ok, at: Date.now() });
    if (!ok) console.error('Acumatica refused the sign-in request (unauthorized_client): check the client ID and redirect URI', `${config.publicUrl}${CALLBACK}`);
    return ok;
  } catch {
    return true; // cannot tell (Acumatica slow or unreachable): let the browser try
  }
}

export function notSetUpPage(res) {
  errorPage(res, 503, 'Sign-in isn\'t set up yet',
    'Acumatica did not accept this connector\'s sign-in request. Nothing is wrong with your account: an Acumatica administrator needs to finish the setup.', {
      steps: [
        'Open Connected Applications (SM303010) and the application whose Client ID is on the server (OAUTH_CLIENT_ID).',
        'On the Redirect URIs tab, add the address below and save.',
        'Come back and click Connect again.',
      ],
      code: `${config.publicUrl}${CALLBACK}`,
      note: 'If the address is already there, the Client ID or secret on the server may be wrong (the Client ID must end with @ and the tenant name).',
    });
}

function backToApp(res, redirectUri, params) {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  u.searchParams.set('iss', config.publicUrl);
  res.redirect(302, u.toString());
}

// ---------- Acumatica token calls ----------
// Forward a form POST to Acumatica and relay the answer unchanged. In broker mode the
// server's own client credentials replace whatever the app sent.
async function forwardForm(req, res, target, { forceScope = false } = {}) {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(req.body || {})) {
    if (k === 'resource') continue; // RFC 8707 resource indicator: Acumatica does not use it
    form.set(k, String(v));
  }
  if (forceScope && form.get('grant_type') === 'authorization_code') form.delete('scope');
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (brokerMode()) {
    form.set('client_id', config.clientId);
    form.set('client_secret', config.clientSecret);
  } else if (req.headers.authorization) {
    headers.Authorization = req.headers.authorization; // client_secret_basic
  }
  try {
    const upstream = await fetch(target, { method: 'POST', headers, body: form });
    const text = await upstream.text();
    res.status(upstream.status).type(upstream.headers.get('content-type') || 'application/json').set('Cache-Control', 'no-store').send(text);
  } catch (e) {
    res.status(502).json({ error: 'temporarily_unavailable', error_description: `Cannot reach Acumatica: ${e.message}` });
  }
}

// ---------- refresh (broker mode) ----------
// Acumatica's refresh tokens are single-use. If the app sends the same refresh token twice
// (a retry, or two requests racing), the second call would fail and the app would show
// "sign-in expired". So the answer to each refresh is kept for a short while and replayed.
const REPLAY_MS = 10 * 60000;
const refreshAnswers = new Map(); // sha(refresh_token) -> { exp, status, body } or a pending Promise
async function refresh(req, res) {
  const rt = String((req.body || {}).refresh_token || '');
  if (!rt) return tokenError(res, 400, 'invalid_request', 'refresh_token is required.');
  const key = sha(rt).toString('hex');
  const now = Date.now();
  for (const [k, v] of refreshAnswers) if (v.exp && v.exp < now) refreshAnswers.delete(k);
  let entry = refreshAnswers.get(key);
  if (!entry) {
    const p = (async () => {
      const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt, client_id: config.clientId, client_secret: config.clientSecret });
      try {
        const up = await fetch(`${acuIdentity}/connect/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: form });
        const body = await up.text();
        let j = {}; try { j = JSON.parse(body); } catch {}
        if (up.ok) console.log('Refresh ok:', 'expires_in', j.expires_in, 'new refresh_token', j.refresh_token ? 'yes' : 'NO');
        else console.error('Refresh refused by Acumatica:', up.status, j.error || body.slice(0, 200), j.error_description || '');
        return { status: up.status, type: up.headers.get('content-type') || 'application/json', body, exp: Date.now() + (up.ok ? REPLAY_MS : 5000) };
      } catch (e) {
        console.error('Refresh failed, cannot reach Acumatica:', e.message);
        return { status: 502, type: 'application/json', body: JSON.stringify({ error: 'temporarily_unavailable', error_description: 'Cannot reach Acumatica' }), exp: Date.now() + 1000 };
      }
    })();
    refreshAnswers.set(key, { pending: p });
    entry = await p;
    refreshAnswers.set(key, entry);
  } else if (entry.pending) {
    entry = await entry.pending;
  } else {
    console.log('Refresh replayed for a repeated refresh token');
  }
  res.status(entry.status).type(entry.type).set('Cache-Control', 'no-store').send(entry.body);
}

const tokenError = (res, status, error, description) =>
  res.status(status).set('Cache-Control', 'no-store').json({ error, error_description: description });

// Codes this server handed out and that were already used (single replica; codes live 5 minutes).
const usedCodes = new Map();
function markUsed(id) {
  const now = Date.now();
  for (const [k, exp] of usedCodes) if (exp < now) usedCodes.delete(k);
  if (usedCodes.has(id)) return false;
  usedCodes.set(id, now + CODE_MINUTES * 60000);
  return true;
}

export function oauthRouter() {
  const r = express.Router();
  r.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp',
         '/.well-known/oauth-protected-resource/mcp/:profile'], resourceMetadata);
  r.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp',
         '/.well-known/oauth-authorization-server/mcp/:profile',
         '/.well-known/openid-configuration', '/.well-known/openid-configuration/mcp',
         '/.well-known/openid-configuration/mcp/:profile'], authServerMetadata);
  const form = express.urlencoded({ extended: false });

  // ----- registration (broker mode): the client ID is a sealed copy of the app's details -----
  r.post('/register', express.json({ limit: '64kb' }), (req, res) => {
    if (!brokerMode()) return res.status(404).json({ error: 'not_found' });
    const uris = Array.isArray(req.body?.redirect_uris) ? req.body.redirect_uris : [];
    if (!uris.length) return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris is required' });
    const bad = uris.find((u) => !redirectAllowed(u));
    if (bad) return res.status(400).json({ error: 'invalid_redirect_uri', error_description: `Redirect URI not allowed: ${bad}` });
    const name = String(req.body?.client_name || 'MCP client').slice(0, 100);
    const issued = Math.floor(Date.now() / 1000);
    res.status(201).set('Cache-Control', 'no-store').json({
      client_id: `mcp-${seal('client', { r: uris, n: name, t: issued })}`,
      client_id_issued_at: issued,
      client_name: name,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  });

  // ----- authorize -----
  r.get('/authorize', async (req, res) => {
    if (!brokerMode()) {
      // Pass-through: send the browser to Acumatica's sign-in page with the same request.
      const url = new URL(`${acuIdentity}/connect/authorize`);
      for (const [k, v] of Object.entries(req.query)) {
        if (k === 'resource' || k === 'scope') continue;
        url.searchParams.set(k, String(v));
      }
      url.searchParams.set('scope', config.scopes); // always ask for API + refresh token
      if (!url.searchParams.has('prompt')) url.searchParams.set('prompt', 'login');
      return res.redirect(302, url.toString());
    }

    const q = req.query;
    const clientId = String(q.client_id || '');
    const redirectUri = String(q.redirect_uri || '');
    // Never redirect to an address we have not checked: show errors on our own page instead.
    let registered = null;
    if (clientId.startsWith('mcp-')) registered = unseal('client', clientId.slice(4));
    else if (clientId !== config.clientId) return errorPage(res, 400, 'This app isn\'t registered', 'The app that opened this page is not registered with the connector.', { steps: ['Remove the Acumatica connector in Claude or ChatGPT.', 'Add it again with just the URL, and click Connect.'] });
    if (clientId.startsWith('mcp-') && !registered) return errorPage(res, 400, 'This app isn\'t registered', 'The app registration is not valid, for example after a server change.', { steps: ['Remove the Acumatica connector in Claude or ChatGPT.', 'Add it again with just the URL, and click Connect.'] });
    if (!redirectAllowed(redirectUri) || (registered && !registered.r.includes(redirectUri))) {
      return errorPage(res, 400, 'This app can\'t use the connector', 'For safety, sign-ins are only handed back to Claude, ChatGPT and local tools. An administrator can allow another app with REDIRECT_URIS on the server.');
    }
    if (q.response_type !== 'code') return backToApp(res, redirectUri, { error: 'unsupported_response_type', state: q.state });
    if (!q.code_challenge || (q.code_challenge_method || 'plain') !== 'S256') {
      return backToApp(res, redirectUri, { error: 'invalid_request', error_description: 'PKCE with S256 is required', state: q.state });
    }

    const verifier = randomToken();
    const url = new URL(`${acuIdentity}/connect/authorize`);
    const go = async () => (await acumaticaAccepts(url.toString())) ? res.redirect(302, url.toString()) : notSetUpPage(res);
    url.search = new URLSearchParams({
      client_id: config.clientId,
      response_type: 'code',
      redirect_uri: `${config.publicUrl}${CALLBACK}`,
      scope: config.scopes,
      code_challenge: s256(verifier),
      code_challenge_method: 'S256',
      prompt: String(q.prompt || 'login'),
      state: seal('signin', {
        c: clientId, r: redirectUri, s: q.state ?? null, cc: String(q.code_challenge),
        v: verifier, e: Date.now() + SIGNIN_MINUTES * 60000,
      }),
    }).toString();
    return go();
  });

  // ----- Acumatica sends the browser back here (broker mode) -----
  r.get(CALLBACK_ROUTES, async (req, res, next) => {
    if (!brokerMode()) return res.status(404).send('Not found');
    const st = unseal('signin', req.query.state);
    if (!st) return next(); // not a connector sign-in: maybe an add-account sign-in (accounts.js)
    if (st.e < Date.now()) return errorPage(res, 400, 'Sign-in took too long', `The sign-in has to be finished within ${SIGNIN_MINUTES} minutes.`, { steps: ['Go back to Claude or ChatGPT.', 'Click Connect again.'] });
    if (req.query.error) {
      return backToApp(res, st.r, { error: String(req.query.error), error_description: req.query.error_description, state: st.s });
    }
    try {
      const upstream = await fetch(`${acuIdentity}/connect/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', code: String(req.query.code || ''),
          redirect_uri: `${config.publicUrl}${CALLBACK}`, code_verifier: st.v,
          client_id: config.clientId, client_secret: config.clientSecret,
        }),
      });
      const t = await upstream.json().catch(() => ({}));
      if (!upstream.ok || !t.access_token) {
        console.error('Sign-in code exchange failed:', upstream.status, t.error, t.error_description);
        return backToApp(res, st.r, { error: 'access_denied', error_description: 'Acumatica did not accept the sign-in', state: st.s });
      }
      console.log('Sign-in ok:', 'expires_in', t.expires_in, 'refresh_token', t.refresh_token ? 'yes' : 'NO', 'scope', t.scope);
      const code = seal('code', {
        id: randomToken(12), c: st.c, r: st.r, cc: st.cc, e: Date.now() + CODE_MINUTES * 60000,
        t: { access_token: t.access_token, token_type: t.token_type || 'Bearer', expires_in: t.expires_in, refresh_token: t.refresh_token, scope: t.scope },
      });
      return backToApp(res, st.r, { code, state: st.s });
    } catch (e) {
      console.error('Sign-in failed:', e.message);
      return backToApp(res, st.r, { error: 'temporarily_unavailable', error_description: 'Cannot reach Acumatica', state: st.s });
    }
  });

  // ----- token -----
  r.post('/token', form, (req, res) => {
    if (!brokerMode()) return forwardForm(req, res, `${acuIdentity}/connect/token`, { forceScope: true });
    const b = req.body || {};
    if (b.grant_type === 'refresh_token') return refresh(req, res);
    if (b.grant_type !== 'authorization_code') return tokenError(res, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
    const c = unseal('code', b.code);
    if (!c || c.e < Date.now()) return tokenError(res, 400, 'invalid_grant', 'The sign-in code is not valid or has expired. Connect again.');
    let clientId = b.client_id;
    if (!clientId && /^Basic /i.test(req.headers.authorization || '')) {
      clientId = decodeURIComponent(Buffer.from(req.headers.authorization.slice(6), 'base64').toString().split(':')[0]);
    }
    if (clientId && clientId !== c.c) return tokenError(res, 400, 'invalid_grant', 'The code was issued to another app.');
    if (b.redirect_uri && b.redirect_uri !== c.r) return tokenError(res, 400, 'invalid_grant', 'redirect_uri does not match.');
    if (!b.code_verifier || s256(String(b.code_verifier)) !== c.cc) return tokenError(res, 400, 'invalid_grant', 'PKCE check failed.');
    if (!markUsed(c.id)) return tokenError(res, 400, 'invalid_grant', 'The sign-in code was already used. Connect again.');
    res.set('Cache-Control', 'no-store').json(c.t);
  });

  r.post('/revoke', form, (req, res) => forwardForm(req, res, `${acuIdentity}/connect/revocation`));
  return r;
}
