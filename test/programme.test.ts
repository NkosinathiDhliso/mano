import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { usagePage } from '../azure/usagePage';
import { createManoProgramme, memoryStore, type ManoStore, type SponsoredSite } from '../src/server';
import { readUsage, saveSite } from '../src/server/programme';

let calls = 0;
let failing = false;
let prompts: string[] = [];
const COST = (5000 * 0.1 + 400 * 0.5) / 1e6;
const month = new Date().toISOString().slice(0, 7);

const api = http.createServer((req, res) => {
  if (req.method === 'GET') return res.end('<main><h1>Internal secret</h1></main>');
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    calls++;
    prompts.push(JSON.stringify(JSON.parse(body).system));
    res.setHeader('content-type', 'application/json');
    if (failing) {
      res.statusCode = 400;
      return res.end('{"type":"error","error":{"type":"x","message":"x"}}');
    }
    const content = [{ type: 'text', text: 'Yes.\nSOURCE: none' }];
    res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'x', stop_reason: 'end_turn', usage: { input_tokens: 5000, output_tokens: 400 }, content }));
  });
});
const pages = http.createServer((req, res) => {
  if (req.url === '/away') return res.writeHead(302, { location: `http://127.0.0.1:${port(api)}/secret` }).end();
  if (req.url === '/sitemap.xml') return res.end('<loc>http://x/</loc><loc>http://x/away</loc>');
  res.end(`<title>Home</title><main><h1>Site on ${req.headers.host}</h1><form><label>Name <input name="name"></label></form></main>`);
});
const port = (server: http.Server) => (server.address() as { port: number }).port;
let origin = '';

before(async () => {
  await Promise.all([api, pages].map((server) => new Promise<void>((ok) => server.listen(0, ok))));
  origin = `http://localhost:${port(pages)}`;
  process.env.ANTHROPIC_API_KEY = 'test';
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port(api)}`;
  console.error = console.warn = () => {};
});
after(() => [api, pages].forEach((server) => server.close()));
beforeEach(() => {
  calls = 0;
  failing = false;
  prompts = [];
});

const site = (id: string, more: Partial<SponsoredSite> = {}): SponsoredSite => ({
  id,
  name: `Name of ${id}`,
  origins: [origin],
  questionsPerMonth: 1000,
  monthlyUsd: 2,
  endsOn: '2999-01-01',
  ...more,
});
async function setup(sites: SponsoredSite[], monthlyUsd = 50) {
  const store = memoryStore();
  for (const s of sites) await saveSite(store, s.id, () => s);
  const copy = () => createManoProgramme({ model: 'claude-haiku-5-5', monthlyUsd, store });
  return { store, copy, handle: copy() };
}
let next = 0;
async function ask(handle: (req: Request) => Promise<Response>, id: string, { from = origin, ip = `10.3.${(++next >> 8) & 255}.${next & 255}`, body = {} } = {}) {
  const res = await handle(
    new Request(`https://api.example/api/mano/${id}`, {
      method: 'POST',
      headers: { origin: from, 'sec-fetch-site': 'cross-site', 'x-nf-client-connection-ip': ip },
      body: JSON.stringify({ question: 'Hi?', ...body }),
    }),
  );
  return { status: res.status, cors: res.headers.get('access-control-allow-origin'), ...((await res.json()) as { error?: string }) };
}

test('a site stops at its own allowance and others carry on', async () => {
  const { store, copy } = await setup([site('small', { questionsPerMonth: 5 }), site('other')]);
  // Five a month allows one a day, so the monthly limit is reached through the record itself.
  const handle = copy();
  assert.equal((await ask(handle, 'small')).status, 200);
  assert.equal((await ask(handle, 'small')).error, 'paused');
  assert.equal((await ask(handle, 'other')).status, 200);
  assert.deepEqual([(await readUsage(store, month, 'small')).asked, (await readUsage(store, month, 'other')).asked, (await readUsage(store, month)).asked], [1, 1, 2]);
});

test('the monthly number of questions holds on later days', async () => {
  const { store, handle } = await setup([site('aa', { questionsPerMonth: 20 })]);
  await store.set(`programme/site/aa/${month}`, { month, spent: 0.01, asked: 19, day: `${month}-00`, today: 0, questions: 0, documents: 0 }, null);
  assert.equal((await ask(handle, 'aa')).status, 200);
  assert.equal((await ask(handle, 'aa')).error, 'paused');
});

test('many sites at once stay within the total', async () => {
  const ids = ['aa', 'bb', 'c', 'd', 'e', 'f'].map((x) => `site-${x}`);
  const { store, copy } = await setup(ids.map((id) => site(id)), 0.1);
  const copies = [copy(), copy(), copy()];
  for (let round = 0; round < 12; round++) await Promise.all(ids.map((id, i) => ask(copies[(i + round) % 3], id)));
  const total = await readUsage(store, month);
  assert.ok(calls > 3 && calls * COST <= 0.02 + 1e-9, `${calls} calls`);
  assert.ok(Math.abs(total.spent - calls * COST) < 1e-9 && total.asked === calls);
  const each = await Promise.all(ids.map((id) => readUsage(store, month, id)));
  assert.equal(each.reduce((n, u) => n + u.asked, 0), calls);
});

test('a failed answer is given back to the site', async () => {
  const { store, handle } = await setup([site('aa')]);
  failing = true;
  await ask(handle, 'aa');
  assert.deepEqual(await readUsage(store, month, 'aa'), { asked: 0, spent: 0 });
  assert.deepEqual(await readUsage(store, month), { asked: 0, spent: 0 });
});

test('unknown, paused and ended sites never reach the AI', async () => {
  const { handle } = await setup([site('off', { paused: true }), site('done', { endsOn: '2020-01-01' })]);
  for (const id of ['nobody', 'constructor', '__proto__', 'toString', '']) assert.equal((await ask(handle, id)).status, 404, id);
  assert.equal((await ask(handle, 'off')).error, 'paused');
  assert.equal((await ask(handle, 'done')).error, 'paused');
  assert.equal(calls, 0);
  const forms = await handle(new Request('https://api.example/api/mano/off', { headers: { origin } }));
  assert.equal(forms.status, 200);
  assert.equal(forms.headers.get('access-control-allow-origin'), origin);
});

test("one site cannot use another site's allowance or content", async () => {
  const second = `http://127.0.0.1:${port(pages)}`;
  const { handle } = await setup([site('aa'), site('bb', { origins: [second] })]);
  const wrong = await ask(handle, 'bb', { from: origin });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.cors, null);
  assert.equal((await ask(handle, 'aa')).cors, origin);
  assert.equal((await ask(handle, 'bb', { from: second })).cors, second);
  assert.ok(prompts[0].includes('Name of aa') && !prompts[0].includes('127.0.0.1'));
  assert.ok(prompts[1].includes('Name of bb') && !prompts[1].includes('Name of aa'));
});

test('answers preflight only for the site itself', async () => {
  const { handle } = await setup([site('aa')]);
  const preflight = async (from: string) =>
    (await handle(new Request('https://api.example/api/mano/aa', { method: 'OPTIONS', headers: { origin: from } }))).headers.get('access-control-allow-origin');
  assert.equal(await preflight(origin), origin);
  assert.equal(await preflight('https://evil.example'), null);
});

test('documents are refused and redirects to other hosts are not read', async () => {
  const { handle } = await setup([site('aa')]);
  assert.equal((await ask(handle, 'aa', { body: { document: { data: Buffer.from('%PDF-1.4').toString('base64') } } })).error, 'bad_document');
  await ask(handle, 'aa');
  assert.equal(calls, 1);
  assert.ok(prompts[0].includes('Site on') && !prompts[0].includes('Internal secret'));
});

test('a visitor to two sites cannot be matched between them, and no question is stored', async () => {
  const { store } = await setup([site('aa'), site('bb')]);
  const written: string[] = [];
  const spy: ManoStore = { get: store.get, set: (k, v, t) => (written.push(k + JSON.stringify(v)), store.set(k, v, t)) };
  const handle = createManoProgramme({ model: 'claude-haiku-5-5', monthlyUsd: 50, store: spy });
  await ask(handle, 'aa', { ip: '10.7.7.7', body: { question: 'a private matter' } });
  await ask(handle, 'bb', { ip: '10.7.7.7', body: { question: 'a private matter' } });
  const text = written.join();
  assert.ok(!text.includes('10.7.7.7') && !text.includes('private matter'));
  const codes = [...text.matchAll(/"([0-9a-f]{24})":/g)].map((m) => m[1]);
  assert.equal(new Set(codes).size, 2);
});

test('refuses when the store is down', async () => {
  const down = { get: () => Promise.reject(new Error('down')), set: () => Promise.reject(new Error('down')) };
  assert.equal((await ask(createManoProgramme({ model: 'claude-haiku-5-5', monthlyUsd: 50, store: down }), 'aa')).status, 503);
  assert.equal(calls, 0);
});

test('the usage page shows names as text', () => {
  const html = usagePage([{ site: site('aa', { name: '<script>alert(1)</script>' }), ended: false, asked: 850, spent: 0.6 }], { asked: 850, spent: 0.6 }, '2027-01');
  assert.ok(!html.includes('<script>') && html.includes('Nearly used up') && html.includes('January 2027'));
});
