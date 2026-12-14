// OAuth for Claude's custom connector.
//
// This server does not store passwords or tokens. It presents itself as the OAuth server
// Claude talks to, and passes every step straight through to Acumatica's own identity
// server (/identity). The person signs in on Acumatica's page (e.g. with Active Directory),
// Acumatica issues the tokens, Claude keeps them and refreshes them, and sends the access
// token with every MCP request. Tools then call Acumatica as that person.
import express from 'express';
import { config, acuIdentity } from './config.js';

const SCOPES = config.scopes.split(/\s+/).filter(Boolean);

// A profile is a free label in the connector URL (/mcp/<label>), so one Claude or ChatGPT account
// can add the connector once per person. Each URL is its own connector with its own sign-in.
export const PROFILE = /^[A-Za-z0-9_-]{1,32}$/;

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
  res.json({
    issuer: config.publicUrl,
    authorization_endpoint: `${config.publicUrl}/authorize`,
    token_endpoint: `${config.publicUrl}/token`,
    revocation_endpoint: `${config.publicUrl}/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    scopes_supported: SCOPES,
  });
}

// Forward a form POST (token / revocation) to Acumatica and relay the answer unchanged.
async function forwardForm(req, res, target, { forceScope = false } = {}) {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(req.body || {})) {
    if (k === 'resource') continue; // RFC 8707 resource indicator: Acumatica does not use it
    form.set(k, String(v));
  }
  if (forceScope && form.get('grant_type') === 'authorization_code') form.delete('scope');
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (req.headers.authorization) headers.Authorization = req.headers.authorization; // client_secret_basic
  try {
    const upstream = await fetch(target, { method: 'POST', headers, body: form });
    const text = await upstream.text();
    res.status(upstream.status).type(upstream.headers.get('content-type') || 'application/json').set('Cache-Control', 'no-store').send(text);
  } catch (e) {
    res.status(502).json({ error: 'temporarily_unavailable', error_description: `Cannot reach Acumatica: ${e.message}` });
  }
}

export function oauthRouter() {
  const r = express.Router();
  r.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp',
         '/.well-known/oauth-protected-resource/mcp/:profile'], resourceMetadata);
  r.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp',
         '/.well-known/oauth-authorization-server/mcp/:profile',
         '/.well-known/openid-configuration', '/.well-known/openid-configuration/mcp',
         '/.well-known/openid-configuration/mcp/:profile'], authServerMetadata);

  // Send the browser to Acumatica's sign-in page with the same request.
  r.get('/authorize', (req, res) => {
    const url = new URL(`${acuIdentity}/connect/authorize`);
    for (const [k, v] of Object.entries(req.query)) {
      if (k === 'resource' || k === 'scope') continue;
      url.searchParams.set(k, String(v));
    }
    url.searchParams.set('scope', config.scopes); // always ask for API + refresh token
    // Always show the sign-in page, so connecting a second profile does not silently reuse
    // the Acumatica browser session of the person who signed in first.
    if (!url.searchParams.has('prompt')) url.searchParams.set('prompt', 'login');
    res.redirect(302, url.toString());
  });

  const form = express.urlencoded({ extended: false });
  r.post('/token', form, (req, res) => forwardForm(req, res, `${acuIdentity}/connect/token`, { forceScope: true }));
  r.post('/revoke', form, (req, res) => forwardForm(req, res, `${acuIdentity}/connect/revocation`));
  return r;
}
