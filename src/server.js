import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { config } from './config.js';
import { AcumaticaClient, checkToken } from './acumatica.js';
import { oauthRouter, protectedResourceMetadataUrl, PROFILE } from './oauth.js';
import { registerTools } from './tools.js';
import { Accounts } from './accounts.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

app.get('/healthz', (_req, res) => res.json({ ok: true }));
app.use(oauthRouter());
const accounts = new Accounts();
app.use(accounts.router());

function challenge(res, error, profile) {
  const parts = [`resource_metadata="${protectedResourceMetadataUrl(profile)}"`];
  if (error) parts.push(`error="${error}"`);
  res.set('WWW-Authenticate', `Bearer ${parts.join(', ')}`).status(401).json({ error: error || 'unauthorized' });
}

// Stateless Streamable HTTP: a fresh MCP server per request, bound to the caller's token.
// /mcp/<label> is the same server under a custom profile label (see oauth.js).
function validProfile(req, res, next) {
  const { profile } = req.params;
  if (profile !== undefined && !PROFILE.test(profile)) return res.status(404).json({ error: 'Unknown path. A profile label may use letters, digits, - and _ (up to 32).' });
  next();
}

app.post(['/mcp', '/mcp/:profile'], validProfile, express.json({ limit: '1mb' }), async (req, res) => {
  const { profile } = req.params;
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!m) return challenge(res, undefined, profile);
  const token = m[1].trim();
  const check = await checkToken(token);
  if (!check.valid) return challenge(res, 'invalid_token', profile);

  const acu = new AcumaticaClient(token);
  const server = new McpServer({ name: profile ? `acumatica-timesheet-${profile}` : 'acumatica-timesheet', version: '1.1.0' });
  const extra = [];
  registerTools(server, () => acu, check.user, profile, accounts, (c) => extra.push(c));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); acu.logout(); extra.forEach((c) => c.logout()); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('MCP request failed:', e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
});

// Stateless server: no SSE stream, no sessions to delete.
app.all(['/mcp', '/mcp/:profile'], validProfile, (_req, res) => res.set('Allow', 'POST').status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));

app.listen(config.port, () => {
  console.log(`Acumatica Timesheet MCP on :${config.port}`);
  console.log(`  Acumatica: ${config.acumaticaUrl} (${config.endpoint})`);
  console.log(`  Public URL: ${config.publicUrl}/mcp`);
  console.log(`  Extra accounts: ${accounts.enabled ? (config.keyVaultUrl ? `Key Vault ${config.keyVaultUrl}` : 'in memory (testing)') : 'off'}`);
});
