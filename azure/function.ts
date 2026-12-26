import { app } from '@azure/functions';
import { DefaultAzureCredential } from '@azure/identity';
import { ContainerClient } from '@azure/storage-blob';
import { azureFunction, azureStore, azureVisitorAddress, createManoHandler, createManoProgramme, withCors } from '../src/server';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Mano: the ${name} setting is missing`);
  return value;
}

function dollars(value: string): number {
  return Number.isFinite(Number(value)) ? Number(value) : 0;
}

const origin = new URL(setting('MANO_SITE_ORIGIN')).origin;
const origins = [origin, ...(process.env.MANO_OTHER_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean)];
const model = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const { MANO_STORE_CONNECTION: connection, TURNSTILE_SITE_KEY: siteKey, TURNSTILE_SECRET_KEY: secret } = process.env;
const store = azureStore(
  // Connection string for Azurite; managed identity on Azure.
  connection ? new ContainerClient(connection, 'mano') : new ContainerClient(setting('MANO_STORE_URL'), new DefaultAzureCredential()),
);

const own = createManoHandler({
  site: {
    name: setting('MANO_SITE_NAME'),
    about: process.env.MANO_SITE_ABOUT || undefined,
    contactPath: process.env.MANO_CONTACT_PATH || undefined,
  },
  model,
  content: { origin },
  allowedOrigins: origins,
  documents: process.env.MANO_DOCUMENTS === 'on',
  budget: { monthlyUsd: dollars(setting('MANO_MONTHLY_USD')) },
  store,
  visitorAddress: azureVisitorAddress,
  ...(siteKey && secret ? { botCheck: { siteKey, secret } } : {}),
});

app.http('mano', {
  route: 'api/mano',
  methods: ['GET', 'POST', 'OPTIONS'],
  authLevel: 'anonymous',
  handler: azureFunction(withCors(own, origins)),
});

const programmeUsd = dollars(process.env.MANO_PROGRAMME_USD || '0');
if (programmeUsd > 0) {
  app.http('programme', {
    route: 'api/mano/{site}',
    methods: ['GET', 'POST', 'OPTIONS'],
    authLevel: 'anonymous',
    handler: azureFunction(createManoProgramme({ model, monthlyUsd: programmeUsd, store, visitorAddress: azureVisitorAddress })),
  });
}
