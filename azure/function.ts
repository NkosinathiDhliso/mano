import { app } from '@azure/functions';
import { DefaultAzureCredential } from '@azure/identity';
import { ContainerClient } from '@azure/storage-blob';
import { azureFunction, azureStore, azureVisitorAddress, createManoHandler } from '../src/server';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Mano: the ${name} setting is missing`);
  return value;
}

const origin = new URL(setting('MANO_SITE_ORIGIN')).origin;
const monthlyUsd = Number(setting('MANO_MONTHLY_USD'));
const { MANO_STORE_CONNECTION: connection, TURNSTILE_SITE_KEY: siteKey, TURNSTILE_SECRET_KEY: secret } = process.env;

const handler = createManoHandler({
  site: {
    name: setting('MANO_SITE_NAME'),
    about: process.env.MANO_SITE_ABOUT || undefined,
    contactPath: process.env.MANO_CONTACT_PATH || undefined,
  },
  model: process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
  content: { origin },
  allowedOrigins: [origin, ...(process.env.MANO_OTHER_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean)],
  documents: process.env.MANO_DOCUMENTS === 'on',
  budget: { monthlyUsd: Number.isFinite(monthlyUsd) ? monthlyUsd : 0 },
  store: azureStore(
    // Connection string for Azurite; managed identity on Azure.
    connection ? new ContainerClient(connection, 'mano') : new ContainerClient(setting('MANO_STORE_URL'), new DefaultAzureCredential()),
  ),
  visitorAddress: azureVisitorAddress,
  ...(siteKey && secret ? { botCheck: { siteKey, secret } } : {}),
});

app.http('mano', { route: 'api/mano', methods: ['GET', 'POST'], authLevel: 'anonymous', handler: azureFunction(handler) });
