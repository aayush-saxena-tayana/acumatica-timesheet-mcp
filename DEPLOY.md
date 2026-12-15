# Manual deployment: Azure Container Apps + GitHub Container Registry

Setup: **scale to zero**, **0.25 vCPU / 0.5 GiB**, public image from **GitHub Container
Registry**, no Azure Container Registry. Expected cost: about **$0/month** for light use,
which stays inside the Container Apps monthly free grant. The first request after an idle
period takes about 5–10 s while the app starts.

Image (public, rebuilt on every push to `main`):

```
ghcr.io/aayush-saxena-tayana/acumatica-timesheet-mcp:latest
```

You need:
- Owner or Contributor rights on an Azure subscription (to create a resource group)
- The Acumatica **Connected Application** Client ID and secret ([README step 1](README.md#1-connected-application-in-acumatica)).
  These go into Claude, not Azure.

---

## Step 1: Create the Container App (Azure portal)

Open <https://portal.azure.com> → search **Container Apps** → **+ Create → Container App**.

### Basics tab

| Field | Value |
|---|---|
| Subscription | your subscription |
| Resource group | **Create new** → `rg-acumatica-timesheet-mcp` |
| Container app name | `acumatica-timesheet-mcp` |
| Deployment source | **Container image** |
| Region | **East US 2** |
| Container Apps environment | **Create new** → name `cae-acumatica-timesheet`, **Workload profiles: Consumption only**, zone redundancy **Disabled** |

In the environment's **Monitoring** tab, Log Analytics is fine (tiny volume). Choose
**Don't save logs** if you want no log costs at all.

### Container tab

| Field | Value |
|---|---|
| Use quickstart image | **unticked** |
| Name | `acumatica-timesheet-mcp` |
| Image source | **Docker Hub or other registries** |
| Image type | **Public** |
| Registry login server | `ghcr.io` |
| Image and tag | `aayush-saxena-tayana/acumatica-timesheet-mcp:latest` |
| CPU and Memory | **0.25 CPU cores, 0.5 Gi memory** |

**Environment variables** (add each; *Source = Manual entry*):

| Name | Value |
|---|---|
| `ACUMATICA_URL` | your Acumatica root, e.g. `https://acumatica.example.com` (no trailing `/`) |
| `ACUMATICA_ENDPOINT` | `Default/25.200.001` |
| `DEFAULT_TIMEZONE` | `Asia/Kolkata` |
| `DEFAULT_PROJECT` | `X` |
| `PUBLIC_URL` | `https://placeholder`. You'll fix this in step 2 once Azure gives you the address |

### Ingress tab

| Field | Value |
|---|---|
| Ingress | **Enabled** |
| Ingress traffic | **Accepting traffic from anywhere** |
| Ingress type | **HTTP** |
| Client certificate mode | Ignore |
| Transport | Auto |
| Insecure connections | **unticked** (HTTPS only) |
| Target port | `3000` |

**Review + create → Create.** It takes 2–5 minutes.

## Step 2: Set PUBLIC_URL to the real address

1. Open the new Container App → **Overview** → copy **Application Url**,
   e.g. `https://acumatica-timesheet-mcp.<random>.eastus2.azurecontainerapps.io`.
2. **Application → Containers → Edit and deploy** → select the container → **Environment variables**
   → set `PUBLIC_URL` to that URL (**no** `/mcp`, **no** trailing `/`) → **Save → Create**.
   This creates a new revision.

## Step 3: Scale to zero

**Application → Scale** (or *Scale and replicas*) → **Edit and deploy**:

| Field | Value |
|---|---|
| Min replicas | **0** |
| Max replicas | **1** (raise it if many people use it at once) |

Leave the default HTTP scale rule → **Create**.

## Step 4: Check it

Open these in a browser (the first one can take a few seconds while it wakes up):

- `https://<app-url>/healthz` → `{"ok":true}`
- `https://<app-url>/.well-known/oauth-protected-resource` → JSON whose `resource` is
  `https://<app-url>/mcp`. If it still shows `https://placeholder`, step 2 hasn't taken effect yet.

## Step 5: Give the server the Connected Application, then connect

1. On Acumatica **SM303010**, add **one** redirect URI to the Connected Application:
   `https://<app-url>/accounts/callback`
2. Container App → **Security → Secrets → + Add**: key `oauth-client-secret`, value = the
   client secret.
3. **Application → Containers → Edit and deploy** → container → **Environment variables**, add:
   - `OAUTH_CLIENT_ID` = the Client ID **with** `@<tenant>`
   - `OAUTH_CLIENT_SECRET` → *Reference a secret* → `oauth-client-secret`

   Then **Save → Create**.
4. **Claude:** **Connectors → Add custom connector** → URL `https://<app-url>/mcp`, leave Advanced
   settings empty → **Connect** → sign in on Acumatica (e.g. **Active Directory**) → **Yes, Allow**.
5. **ChatGPT:** <https://chatgpt.com/plugins> → **+** → **Add custom MCP server** → Server URL
   `https://<app-url>/mcp`, Authentication **OAuth** with client fields empty → **Connect**.

Anyone in the company can now connect the same way, with just the URL.

**Several accounts in one connector (optional):** see
[README → Several accounts in one connector](README.md#several-accounts-in-one-connector) for the
Key Vault, managed identity and redirect URI setup.

**Several people on one account, as separate connectors:** add the connector again with URL `https://<app-url>/mcp/<any-label>`
(letters, digits, `-`, `_`) and sign in as the other person. See
[README → More than one person](README.md#more-than-one-person-on-one-claude-or-chatgpt-account).

---

## Updating to a new version

1. Push to `main`. **Actions → Build image** publishes a new `:latest`.
2. Portal → Container App → **Application → Revisions and replicas** → **Create new revision** → **Create**.
   A new revision pulls the latest image.

For a fixed version, use the `sha-xxxxxxx` tag from the repo's **Packages** page instead of `latest`.

## Command-line alternative

The same deployment with the Azure CLI, run in PowerShell:

```powershell
$rg = 'rg-acumatica-timesheet-mcp'; $app = 'acumatica-timesheet-mcp'; $env_ = 'cae-acumatica-timesheet'

az login
az extension add --name containerapp --upgrade
az provider register --namespace Microsoft.App
az provider register --namespace Microsoft.OperationalInsights
az group create -n $rg -l eastus2
az containerapp env create -n $env_ -g $rg -l eastus2

az containerapp create -n $app -g $rg --environment $env_ `
  --image ghcr.io/aayush-saxena-tayana/acumatica-timesheet-mcp:latest `
  --cpu 0.25 --memory 0.5Gi --min-replicas 0 --max-replicas 1 `
  --ingress external --target-port 3000 `
  --env-vars ACUMATICA_URL=https://acumatica.example.com ACUMATICA_ENDPOINT=Default/25.200.001 DEFAULT_TIMEZONE=Asia/Kolkata DEFAULT_PROJECT=X PUBLIC_URL=https://placeholder

$fqdn = az containerapp show -n $app -g $rg --query properties.configuration.ingress.fqdn -o tsv
az containerapp update -n $app -g $rg --set-env-vars PUBLIC_URL=https://$fqdn
"MCP URL: https://$fqdn/mcp"
```

## Cost notes

- Container Apps free grant per subscription per month: 180,000 vCPU-s, 360,000 GiB-s and
  2 M requests. At 0.25 vCPU / 0.5 GiB that's about **200 hours of running time**. It is shared
  with any other container apps in the same subscription.
- With min replicas = 0 you pay only while the app is running. Keeping one warm replica
  (min replicas = 1) costs roughly $4–6/month.
- The image is public on GitHub Container Registry, so storing and pulling it is free.
