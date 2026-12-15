// All settings come from environment variables (see .env.example).
const env = process.env;

function required(name) {
  const v = env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v.replace(/\/+$/, '');
}

export const config = {
  // Acumatica site root, e.g. https://acumatica.example.com  or  http://localhost/AcumaticaSite
  acumaticaUrl: required('ACUMATICA_URL'),
  // Contract-based REST endpoint name/version
  endpoint: env.ACUMATICA_ENDPOINT || 'Default/25.200.001',
  // Public HTTPS address of THIS server, as Claude will reach it, e.g. https://timesheet-mcp.example.com
  publicUrl: required('PUBLIC_URL'),
  port: Number(env.PORT || 3000),
  // Time zone used when a date/time is given without an offset
  defaultTimeZone: env.DEFAULT_TIMEZONE || 'Asia/Kolkata',
  // Project code for time that is not billed to a project ("X" = Non-Project Code)
  defaultProject: env.DEFAULT_PROJECT || 'X',
  // Optional default activity type code (blank = Acumatica's default)
  defaultActivityType: env.DEFAULT_ACTIVITY_TYPE || '',
  // Scopes requested from Acumatica. openid lets the server check tokens via userinfo.
  scopes: env.OAUTH_SCOPES || 'openid api offline_access',
  // Extra named accounts in one connector (optional). The server signs those people in itself,
  // as the Connected Application, and keeps their refresh tokens in Azure Key Vault.
  clientId: env.OAUTH_CLIENT_ID || '',
  clientSecret: env.OAUTH_CLIENT_SECRET || '',
  keyVaultUrl: (env.KEYVAULT_URL || '').replace(/\/+$/, ''),
  accountStore: env.ACCOUNT_STORE || '', // "memory" = local testing only
  // Path Acumatica sends sign-ins back to. Must be in the Connected Application's Redirect URIs.
  callbackPath: '/' + (env.CALLBACK_PATH || 'accounts/callback').replace(/^\/+/, ''),
  // More app callback addresses allowed to receive sign-ins, comma-separated (a trailing * = prefix)
  extraRedirects: (env.REDIRECT_URIS || '').split(',').map((s) => s.trim()).filter(Boolean),
};

export const acuIdentity = `${config.acumaticaUrl}/identity`;
