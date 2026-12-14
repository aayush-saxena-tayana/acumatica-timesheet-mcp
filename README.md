# Acumatica Timesheet MCP

A remote [Model Context Protocol](https://modelcontextprotocol.io) server that lets **Claude log
time on Acumatica support cases as the signed-in user**. Each person connects once with their
own Acumatica sign-in, Active Directory included. After that, Claude renews the session
automatically.

> "Log 90 minutes on case 000160 for investigating the credit hold, billable."
> "What time have I logged on case 000117 this week?"
> "Find open cases for Veracity and put 30 minutes on the credit one for yesterday 3pm."

---

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Tools](#tools)
- [Setup](#setup)
  - [1. Connected Application in Acumatica](#1-connected-application-in-acumatica)
  - [2. Deploy to Azure Container Apps](#2-deploy-to-azure-container-apps)
  - [3. Add the connector in Claude](#3-add-the-connector-in-claude)
- [Configuration](#configuration)
- [Local development](#local-development)
- [Security](#security)
- [Troubleshooting](#troubleshooting)

---

## Features

- **Acts as you.** Every call uses your own Acumatica token, so permissions, audit trail and
  time card ownership are exactly as if you had used the Acumatica screens.
- **Sign in once.** OAuth 2.0 Authorization Code + PKCE through Acumatica's own identity
  server. Claude stores and refreshes the tokens.
- **Stores nothing.** No database, no passwords, no tokens on the server. Stateless, so it
  scales to zero.
- **Doesn't hold license slots.** Each Acumatica API session is closed after every request.
- **Time zone aware.** Dates without an offset are read in `DEFAULT_TIMEZONE`, e.g. Asia/Kolkata.

## How it works

Time against a case in Acumatica is an **Activity** linked to the case
(`RelatedEntityType = PX.Objects.CR.CRCase`, `RelatedEntityNoteID = Case.NoteID`) with
`TimeActivity.TrackTime = true`. It appears on the case's Activities tab and in the
employee's time card. The REST `TimeEntry` entity has no case field, so it isn't used.

```
            (1) MCP request, no token
 Claude ───────────────────────────────▶ this server ──▶ 401 + resource metadata
            (2) browser sign-in (once)
 Claude ──▶ /authorize ──302──▶ Acumatica /identity  (Active Directory / password)
            (3) code → /token ──────────▶ Acumatica /identity/connect/token
                                          ◀── access token (1 h) + refresh token
            (4) every tool call, Bearer <your token>
 Claude ───────────────────────────────▶ this server ──▶ Acumatica REST API (as you)
```

The server publishes OAuth discovery documents and passes `/authorize`, `/token` and `/revoke`
straight through to Acumatica. It always requests `openid api offline_access`, so a refresh
token is issued and the server can check tokens against Acumatica's `userinfo` endpoint.

**When will I have to sign in again?** Only if the refresh token goes unused longer than the
Connected Application's sliding lifetime, reaches its absolute lifetime, access is revoked
(**Revoke Access** on SM303010), your account is disabled, or you disconnect the connector.

## Tools

| Tool | What it does |
|---|---|
| `whoami` | Shows which Acumatica user the connector is signed in as |
| `search_cases` | Finds cases by subject text, owner name or business account (open only by default) |
| `get_case` | One case with description, priority, contact and so on |
| `log_case_time` | Logs minutes on a case, with summary, date, billable, project/task, activity type, and optionally completes it |
| `list_case_time` | Lists time entries on a case |
| `update_case_time` | Changes the minutes, summary or date of an **open** entry |
| `complete_case_time` | Marks an entry Completed (locks it) |
| `delete_case_time` | Deletes an **open** entry |

Completed entries are locked by Acumatica: they can't be edited or deleted through the API
or the UI.

## Setup

### 1. Connected Application in Acumatica

An Acumatica administrator opens **Connected Applications (SM303010)** and adds:

| Field | Value |
|---|---|
| Client Name | `Claude Timesheet` |
| Flow | **Authorization Code** |
| Refresh Tokens → Mode | **Sliding Expiration**: sliding lifetime e.g. 30 days; tick **Infinite** absolute lifetime if policy allows |
| Secrets tab | **Add Shared Secret**, then copy the value (shown only once) |
| Redirect URIs tab | `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback` |

Save, then note the **Client ID** and add `@<tenant login name>` to the end, for example
`XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX@Company`. The login name is on **Tenants (SM203520)**.

### 2. Deploy to Azure Container Apps

Requires the [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) and a
subscription. No local Docker needed: Azure builds the image from the `Dockerfile`.

```powershell
az login
az extension add --name containerapp --upgrade
az provider register --namespace Microsoft.App
az provider register --namespace Microsoft.OperationalInsights

# from the repository folder
az containerapp up `
  --name acumatica-timesheet-mcp `
  --resource-group rg-acumatica-timesheet-mcp `
  --location centralindia `
  --source . `
  --ingress external --target-port 3000 `
  --env-vars ACUMATICA_URL=https://acumatica.example.com ACUMATICA_ENDPOINT=Default/25.200.001 DEFAULT_TIMEZONE=Asia/Kolkata DEFAULT_PROJECT=X PUBLIC_URL=https://placeholder
```

Get the public address, then set `PUBLIC_URL` to it:

```powershell
$fqdn = az containerapp show -n acumatica-timesheet-mcp -g rg-acumatica-timesheet-mcp --query properties.configuration.ingress.fqdn -o tsv
az containerapp update -n acumatica-timesheet-mcp -g rg-acumatica-timesheet-mcp --set-env-vars PUBLIC_URL=https://$fqdn
"MCP URL: https://$fqdn/mcp"
```

Check that it's up:

```powershell
curl.exe https://$fqdn/healthz                               # {"ok":true}
curl.exe https://$fqdn/.well-known/oauth-protected-resource  # JSON metadata
```

**Scaling:** by default the app scales to zero when idle, which is cheapest, but the first
request after a quiet period takes a few seconds. To keep one instance warm:
`az containerapp update -n acumatica-timesheet-mcp -g rg-acumatica-timesheet-mcp --min-replicas 1`

**Updating:** pull the latest code and run the same `az containerapp up` command again.

**Custom domain (optional):** `az containerapp hostname add` / `bind` with a managed
certificate. Then update `PUBLIC_URL` and the connector URL in Claude.

### 3. Add the connector in Claude

**Team / Enterprise:** an Owner adds it once for the organization under *Admin settings →
Connectors → Add custom connector*. **Pro / Max:** *Settings → Connectors → Add custom connector*.

| Field | Value |
|---|---|
| Name | `Acumatica Timesheet` |
| Remote MCP server URL | `https://<fqdn>/mcp` |
| Advanced settings → OAuth Client ID | Client ID from step 1, **with** `@<tenant>` |
| Advanced settings → OAuth Client Secret | Shared secret from step 1 |

Each user then goes to *Settings → Connectors → Acumatica Timesheet → **Connect***, signs in
on the Acumatica page (e.g. **Active Directory**), and clicks **Yes, Allow**.

## Configuration

All settings are environment variables. See [`.env.example`](.env.example).

| Variable | Required | Default | Description |
|---|---|---|---|
| `ACUMATICA_URL` | ✅ | | Acumatica site root, no trailing slash |
| `PUBLIC_URL` | ✅ | | This server's public base URL, exactly as Claude reaches it (no `/mcp`) |
| `ACUMATICA_ENDPOINT` | | `Default/25.200.001` | Contract-based REST endpoint/version |
| `PORT` | | `3000` | Listen port |
| `DEFAULT_TIMEZONE` | | `Asia/Kolkata` | Zone for dates given without an offset |
| `DEFAULT_PROJECT` | | `X` | Project for non-project time (Acumatica's Non-Project Code) |
| `DEFAULT_ACTIVITY_TYPE` | | *(Acumatica default)* | Activity type code for logged time |
| `OAUTH_SCOPES` | | `openid api offline_access` | Scopes requested from Acumatica |

## Local development

```powershell
npm install
$env:ACUMATICA_URL = 'http://localhost/AcumaticaSite'
$env:PUBLIC_URL   = 'http://localhost:3000'
npm start
```

Endpoints: `POST /mcp` (Streamable HTTP, stateless), `GET /healthz`,
`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`,
`/authorize`, `/token`, `/revoke`.

To test Claude end to end against a local Acumatica, expose port 3000 with a tunnel (ngrok or
Cloudflare Tunnel), set `PUBLIC_URL` to the tunnel URL, and add Claude's redirect URIs to the
local Connected Application.

Project layout:

```
src/
  server.js     Express app, /mcp endpoint, bearer-token challenge
  oauth.js      Discovery documents + /authorize, /token, /revoke pass-through
  acumatica.js  REST client (per request, per user), userinfo token check, logout
  tools.js      MCP tool definitions
  config.js     Environment configuration
```

## Security

- The server holds **no secrets**. The Connected Application's client secret lives in
  Claude's connector settings and is sent only during token requests, which are forwarded to
  Acumatica as-is.
- Access tokens are checked with Acumatica (`userinfo`, cached 5 minutes) before any tool
  runs. Invalid or expired tokens get `401 invalid_token`, so Claude refreshes them.
- All Acumatica permissions apply: users can only see and change what their Acumatica role allows.
- To cut off a user: **Revoke Access** on SM303010, or disable the account.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Acumatica sign-in shows an error about `redirect_uri` | Add both Claude callback URLs to the Connected Application |
| `invalid_client` | Client ID is missing `@<tenant>`, or the secret is wrong |
| `'Project' cannot be empty` | Set `DEFAULT_PROJECT` to your Non-Project Code, or pass `project` |
| Logged time shows the wrong day or hour in Acumatica | Set the user's time zone on **User Profile (SM203010)** |
| `The Delete button is disabled` | The entry is Completed; Acumatica locks completed entries |
| Random connection failures to Acumatica | Check that every DNS record of the Acumatica host serves valid HTTPS |
| Asked to sign in again often | Increase the sliding/absolute refresh-token lifetime on SM303010 |

## License

Internal use. Add a license before publishing more widely.
