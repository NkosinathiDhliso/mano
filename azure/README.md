# Mano on Azure

One small Azure Functions app for one site, plus public storage for `mano.js`. It gets its own
resource group and cannot reach anything outside it.

| Resource | Purpose |
| --- | --- |
| Function app (Flex Consumption) | The endpoint, `/api/mano` |
| Storage account, private | Spending and visitor counts, and the app's own code |
| Storage account, public | `mano.js`, one folder per version |
| Key Vault | The Anthropic API key |
| Application Insights | Errors and budget warnings |

The app signs in to storage and Key Vault as itself, so no Azure passwords are stored.

## Deploy

You need the Azure CLI, and permission to create resources and role assignments.

```bash
az group create --name mano-prod --location southafricanorth
```

```bash
az deployment group create --resource-group mano-prod --template-file azure/main.bicep \
  --parameters siteOrigin=https://www.example.org siteName="Example" monthlyUsd=10 \
  --query properties.outputs
```

The outputs give `appName`, `vaultName`, `publicAccount`, `endpoint` and `scriptBase`, used below.

**The API key.** Add it in the Azure portal: open the Key Vault, then Secrets, and create
`anthropic-api-key`. You need the Key Vault Secrets Officer role on that vault. Restart the
function app afterwards. Until the key is there, questions are refused and nothing is spent.

**The app:**

```bash
npm ci && npm run build:azure && (cd .azure-build && zip -qr ../mano-azure.zip .)
```

```bash
az functionapp deployment source config-zip --resource-group mano-prod --name <appName> --src mano-azure.zip
```

**The script.** You need the Storage Blob Data Contributor role on the public account.

```bash
npm run build:element && az storage blob upload --auth-mode login --account-name <publicAccount> \
  --container-name mano --name 0.3.0/mano.js --file dist/mano.js --overwrite false \
  --content-type "text/javascript; charset=utf-8" \
  --content-cache-control "public, max-age=31536000, immutable"
```

Use the version in `package.json`. A published version is never replaced, so an update cannot
change a site that already uses it.

## Add it to the site

```html
<script src="<scriptBase>/0.3.0/mano.js" defer></script>
<mano-toggle></mano-toggle>
<mano-mode endpoint="<endpoint>"></mano-mode>
```

The site has to allow Mano in its security headers:

| Header | Needs |
| --- | --- |
| `script-src` | the public storage address |
| `connect-src` | the function app's address |
| `style-src` | `'unsafe-inline'` |
| `frame-src`, `frame-ancestors` | `'self'`, for section previews |
| `X-Frame-Options` | `SAMEORIGIN` |
| `Permissions-Policy` | `microphone=(self)`, for voice |

## Settings

| Bicep parameter | Default |
| --- | --- |
| `siteOrigin`, `siteName` | required |
| `otherOrigins` | none. Add the address without `www`, if both are used |
| `siteAbout`, `contactPath` | none, `/contact` |
| `monthlyUsd` | 10. A tenth of it is the most in one day |
| `model` | `claude-haiku-5-5` |
| `documents` | off |

For the bot check, add `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` to the function app.
Settings added by hand are removed by the next Bicep deployment, so add them to `main.bicep` to
keep them.

## Before you rely on it

- Azure adds the visitor's address to the end of `X-Forwarded-For`. If another proxy sits in front
  of the app, such as Front Door or a linked Static Web App, that is the proxy's address and all
  visitors share one limit. Pass your own `visitorAddress` in that case. Cloudflare is handled.
- Set a spend limit in the Anthropic Console as well. The budget covers Anthropic only, not Azure's
  own charges. Add an Azure budget alert for those.
