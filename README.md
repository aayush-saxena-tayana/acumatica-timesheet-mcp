# Acumatica Timesheet MCP

A remote [Model Context Protocol](https://modelcontextprotocol.io) server that lets **Claude or
ChatGPT log time on Acumatica support cases as the signed-in user**. Each person connects once
with their own Acumatica sign-in, Active Directory included. After that, the assistant renews
the session automatically.

Works with any MCP client that supports remote servers over Streamable HTTP with OAuth 2.0
(authorization code + PKCE + client ID and secret): **Claude** (custom connectors) and
**ChatGPT** (custom MCP server / plugins) are covered below.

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
  - [4. Add it in ChatGPT](#4-add-it-in-chatgpt)
  - [Several accounts in one connector](#several-accounts-in-one-connector)
  - [More than one person on one Claude or ChatGPT account](#more-than-one-person-on-one-claude-or-chatgpt-account)
  - [OpenAI API (Responses) and other clients](#openai-api-responses-and-other-clients)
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
- **Stores nothing by default.** No database, no passwords, no tokens on the server. Stateless,
  so it scales to zero. The optional [extra accounts](#several-accounts-in-one-connector) keep
  only their refresh tokens, in Azure Key Vault.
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
                                   └──302──▶ this server /accounts/callback ──302──▶ Claude
            (3) code → /token ──────────▶ this server (checks PKCE, hands over the tokens)
                                          ◀── access token (1 h) + refresh token
            (4) every tool call, Bearer <your token>
 Claude ───────────────────────────────▶ this server ──▶ Acumatica REST API (as you)
```

The server publishes OAuth discovery documents and **dynamic client registration**, so Claude
and ChatGPT connect with just the URL. Nobody types a client ID or secret. Acumatica always
returns the sign-in to the server's one `/accounts/callback`. The server exchanges the code with
its Connected Application credentials, seals the tokens into its own short-lived, single-use
code, and checks the app's PKCE at `/token`. Nothing is stored. Sign-ins are only returned
to known app addresses (Claude, ChatGPT, localhost, plus `REDIRECT_URIS`).

It always requests `openid api offline_access`, so a refresh token is issued and the server
can check tokens against Acumatica's `userinfo` endpoint.

Without `OAUTH_CLIENT_ID`/`OAUTH_CLIENT_SECRET` on the server, it runs in **pass-through**
mode. It forwards `/authorize`, `/token` and `/revoke` to Acumatica unchanged, and each
person enters the client ID and secret in their connector's settings instead.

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
| `add_account` / `list_accounts` / `remove_account` | Extra named accounts in the same connector (optional, see below). All case and time tools then take `account` |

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
| Redirect URIs tab | `https://<fqdn>/accounts/callback`, the only one needed, for Claude, ChatGPT and extra accounts.<br>Pass-through mode only: `https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback` and each ChatGPT connector's callback URL |

Save, then note the **Client ID** and add `@<tenant login name>` to the end, for example
`XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX@Company`. The login name is on **Tenants (SM203520)**.

Give the Client ID (with `@<tenant>`) and the secret to the **server**:
`OAUTH_CLIENT_ID`, and `OAUTH_CLIENT_SECRET` as a Container App secret (see [DEPLOY.md](DEPLOY.md)).
Users never need them.

### 2. Deploy to Azure Container Apps

The image is built by GitHub Actions (`.github/workflows/build-image.yml`) on every push to
`main` and published (public) to **GitHub Container Registry**:
`ghcr.io/aayush-saxena-tayana/acumatica-timesheet-mcp:latest`. Azure Container Apps pulls it from there,
so no Azure Container Registry is needed.

Recommended settings: **East US 2** (or any region), **0.25 vCPU / 0.5 GiB**, **min replicas 0**
(scale to zero), **max replicas 1**, external HTTPS ingress on **target port 3000**.
That's about **$0/month** for light use within the Container Apps free grant.

👉 **Step-by-step portal and CLI instructions: [DEPLOY.md](DEPLOY.md)**

Afterwards, check:

```powershell
curl.exe https://<app-url>/healthz                               # {"ok":true}
curl.exe https://<app-url>/.well-known/oauth-protected-resource  # JSON metadata
```

### 3. Add the connector in Claude

**Team / Enterprise:** an Owner adds it once for the organization under *Admin settings →
Connectors → Add custom connector*. **Pro / Max:** *Settings → Connectors → Add custom connector*.

| Field | Value |
|---|---|
| Name | `Acumatica Timesheet` |
| Remote MCP server URL | `https://<fqdn>/mcp` |
| Advanced settings | leave empty |

Each user then clicks **Connect**, signs in on the Acumatica page (e.g. **Active Directory**) and
clicks **Yes, Allow**. Connectors set up earlier with the client ID and secret keep working.

### 4. Add it in ChatGPT

ChatGPT on the web, where custom MCP servers are enabled for your plan or workspace. Workspace
admins can add it for everyone: *Admin console → Plugins → Add → Create MCP plugin*.
Individually: <https://chatgpt.com/plugins> → **+** → **Add custom MCP server**.

| Field | Value |
|---|---|
| Name | `Acumatica Timesheet` |
| Connection → Server URL | `https://<fqdn>/mcp` |
| Authentication | **OAuth**. Leave client ID and secret empty: ChatGPT registers itself |

Accept the risk notice, **Create**, then **Connect** → Acumatica sign-in (**Active Directory**)
→ **Yes, Allow**. No callback URL needs adding in Acumatica.

ChatGPT asks for confirmation before write tools (`log_case_time`, `update_case_time`,
`complete_case_time`, `delete_case_time`). Read-only tools are marked as such.

The server adds the RFC 9207 `iss` parameter to its redirects, so ChatGPT uses its fixed
callback. In pass-through mode it can't, so each ChatGPT connector has its own
`https://chatgpt.com/connector/oauth/<id>` that must be added in Acumatica.

### Several accounts in one connector

One connector can hold more Acumatica accounts under names you choose, like several mailboxes in
one mail app:

- *"Add an Acumatica account called Team-B"*: Claude returns a sign-in link. Open it, sign in as
  that person (the sign-in page is always shown) and you're done. Links work for 15 minutes.
- *"Log 2h on case 030774 for Team-B"*: tools take `account: "Team-B"`, and answers start with
  `[account: Team-B]`. Without an account, the connector's own sign-in is used.
- *"List my Acumatica accounts"* / *"Remove account Team-B"* (this also ends its sign-in at Acumatica).

Accounts belong to whoever added them: they are stored under a hash of that person's
Acumatica user ID, so other users of the same server can't see or use them.

**Setup (once):**

1. The server needs `OAUTH_CLIENT_ID`/`OAUTH_CLIENT_SECRET` (step 1). Add-account sign-ins use
   the same `/accounts/callback`.
2. Create an Azure Key Vault (Standard, RBAC permission model). Turn on the Container App's
   system-assigned managed identity and give it **Key Vault Secrets Officer** on the vault.
3. On the Container App, add the secret `oauth-client-secret` and set
   `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET` (from secret `oauth-client-secret`) and
   `KEYVAULT_URL=https://<vault>.vault.azure.net`.

Each account is one Key Vault secret. The server reads it when it refreshes that account's
sign-in, about once an hour while it is used, so the cost is a few cents a month at most.

### More than one person on one Claude or ChatGPT account

Add the connector once per person, each time with your own label at the end of the URL:

| Connector name (anything)  | URL                               |
| -------------------------- | --------------------------------- |
| `Acumatica – Profile A`    | `https://<fqdn>/mcp/profile-a`    |
| `Acumatica – Profile B`    | `https://<fqdn>/mcp/profile-b`    |

- The label may use letters, digits, `-` and `_` (up to 32). It is only a name; the server
  stores nothing. Time is logged under **whoever signs in** on that connector.
- Each connector has its own sign-in. The sign-in page is always shown, so pick the right
  account for each one. Check with *"whoami on Acumatica – Profile B"*.
- Every answer starts with `[label]`, and the tools say which profile they act for. Name the
  connector in your request: *"Using Acumatica – Profile B, log 2h on case 030774 …"*.
- Plain `/mcp` still works as before.

### OpenAI API (Responses) and other clients

Any MCP client can call `https://<fqdn>/mcp` with `Authorization: Bearer <Acumatica access token>`.
With the OpenAI Responses API, pass it as a remote MCP tool (`server_url` = the `/mcp` URL, and
the user's Acumatica access token as the authorization). Your application then does the OAuth
flow against this server's `/authorize` and `/token` and stores and refreshes the tokens.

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
| `DEFAULT_ACTIVITY_TYPE` | | *(Acumatica default)* | Activity type **code** for logged time, e.g. `W` for a type named "Time Sheet". The API uses the code, not the name: see *Activity Types (CR102000)* |
| `OAUTH_SCOPES` | | `openid api offline_access` | Scopes requested from Acumatica |
| `OAUTH_CLIENT_ID` | recommended | | Connected Application client ID (`…@<tenant>`). With the secret, users connect with just the URL, and extra accounts work |
| `OAUTH_CLIENT_SECRET` | recommended | | Its secret. On Azure, reference a Container App secret |
| `REDIRECT_URIS` | | | More app callback addresses allowed to receive sign-ins, comma-separated; a trailing `*` matches a prefix |
| `KEYVAULT_URL` | for extra accounts | | `https://<vault>.vault.azure.net`. The app's managed identity needs *Key Vault Secrets Officer* |
| `ACCOUNT_STORE` | | | `memory` keeps extra accounts in memory: local testing only |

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

- The Connected Application's client secret is held only by the server, as a Container App
  secret. Users never see it. Sign-in codes are encrypted, expire in 5 minutes, can be used once,
  and need the app's PKCE verifier. Sign-ins only go back to Claude, ChatGPT, localhost or
  `REDIRECT_URIS`, never to another site.
- In pass-through mode the server holds no secrets: the client secret lives in each connector's
  settings.
- With extra accounts turned on, the server keeps each extra account's refresh token in Key Vault. Access goes through the
  app's managed identity only, with no keys in config. Removing an account revokes its token at
  Acumatica. Revoke Access on SM303010 cuts it off too.
- Access tokens are checked with Acumatica (`userinfo`, cached 5 minutes) before any tool
  runs. Invalid or expired tokens get `401 invalid_token`, so Claude refreshes them.
- All Acumatica permissions apply: users can only see and change what their Acumatica role allows.
- To cut off a user: **Revoke Access** on SM303010, or disable the account.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Acumatica sign-in shows an error about `redirect_uri` | Add `https://<fqdn>/accounts/callback` to the Connected Application. In pass-through mode, add the assistant's own callback URL instead |
| "Callback address not allowed" | The app isn't Claude, ChatGPT or a local tool. Add its callback to `REDIRECT_URIS` |
| "Unknown app" | Remove the connector and add it again, so it registers itself |
| `invalid_client` / "Acumatica did not accept the sign-in" | `OAUTH_CLIENT_ID` is missing `@<tenant>`, or `OAUTH_CLIENT_SECRET` is wrong |
| `'Project' cannot be empty` | Set `DEFAULT_PROJECT` to your Non-Project Code, or pass `project` |
| Logged time shows the wrong day or hour in Acumatica | Set the user's time zone on **User Profile (SM203010)** |
| `The Delete button is disabled` | The entry is Completed; Acumatica locks completed entries |
| Random connection failures to Acumatica | Check that every DNS record of the Acumatica host serves valid HTTPS |
| Asked to sign in again often | Increase the sliding/absolute refresh-token lifetime on SM303010 |

## License

Internal use. Add a license before publishing more widely.
