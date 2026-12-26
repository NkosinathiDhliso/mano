import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { createManoHandler, memoryStore, type ManoHandlerConfig, type ManoStore } from '../src/server';
import { isCloudflare, visitorAddress } from '../src/server/visitors';

/* A stand-in for Anthropic's API, so the whole handler runs except the model. */
let calls = 0;
let mode: 'ok' | 'error' | 'spend_limit' | 'drop' = 'ok';
let usage = { input_tokens: 5000, output_tokens: 400 };
const api = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url!.includes('count_tokens')) return res.end('{"input_tokens":3000}');
    calls++;
    if (mode === 'drop') return req.socket.destroy();
    if (mode !== 'ok') {
      res.statusCode = mode === 'error' ? 400 : 429;
      res.setHeader('x-should-retry', 'false');
      const details = mode === 'spend_limit' ? { error_code: 'enforced_spend_limit_reached' } : undefined;
      return res.end(JSON.stringify({ type: 'error', error: { type: 'x', message: 'x', details } }));
    }
    setTimeout(() => res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'x', stop_reason: 'end_turn', usage, content: [{ type: 'text', text: 'Yes.\nSOURCE: none' }] })), 5);
  });
});
before(async () => {
  await new Promise<void>((ok) => api.listen(0, ok));
  process.env.ANTHROPIC_API_KEY = 'test';
  process.env.ANTHROPIC_BASE_URL = `http://localhost:${(api.address() as { port: number }).port}`;
  console.error = console.warn = () => {};
});
after(() => void api.close());
beforeEach(() => {
  calls = 0;
  mode = 'ok';
  usage = { input_tokens: 5000, output_tokens: 400 };
});

const form = { fields: [{ name: 'name', label: 'Name', type: 'text', required: true }] };
const pages = [{ path: '/', title: 'Home', sections: [{ id: 'a', heading: 'A', text: 'Hello.', forms: [form] }] }];
const make = (config: Partial<ManoHandlerConfig> = {}) =>
  createManoHandler({ site: { name: 'Test' }, model: 'claude-haiku-5-5', content: { pages }, ...config });
const PDF = { document: { data: Buffer.from('%PDF-1.4 hello').toString('base64') } };
let next = 1;
const newIp = () => `10.1.${(next >> 8) & 255}.${next++ & 255}`;

async function ask(handler: ReturnType<typeof make>, { ip = newIp(), headers = {}, body = {} }: { ip?: string; headers?: Record<string, string>; body?: object } = {}) {
  const res = await handler(
    new Request('https://site.example/api/mano', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'x-nf-client-connection-ip': ip, ...headers },
      body: JSON.stringify({ question: 'Hi?', ...body }),
    }),
  );
  return { status: res.status, ...((await res.json()) as { error?: string; siteKey?: string }) };
}
const ledger = async (store: ManoStore) => (await store.get('ledger'))!.value as { spent: number; today: number };
const loose = { perMinute: 1e6, perDay: 1e6, globalPerDay: 1e6 };

test('records what a question really cost', async () => {
  const store = memoryStore();
  assert.equal((await ask(make({ store, budget: { monthlyUsd: 80 } }))).status, 200);
  assert.ok(Math.abs((await ledger(store)).spent - (5000 * 0.1 + 400 * 0.5) / 1e6) < 1e-9);
});

test('ten copies of a site under a flood never pass the budget', async () => {
  const store = memoryStore();
  const copies = Array.from({ length: 10 }, () => make({ store, limits: loose, budget: { monthlyUsd: 0.05, dailyUsd: 0.05 } }));
  usage = { input_tokens: 6000, output_tokens: 4000 };
  const each = (6000 * 0.1 + 4000 * 0.5) / 1e6;
  for (let round = 0; round < 12; round++) await Promise.all(copies.map((copy) => ask(copy)));
  assert.ok(calls > 5, `only ${calls} calls`);
  assert.ok(calls * each <= 0.05, `${calls} calls cost ${calls * each}`);
  assert.ok((await ledger(store)).spent <= 0.05);
  assert.equal((await ask(copies[0])).error, 'paused');
});

test('one day cannot use the month', async () => {
  const handler = make({ limits: loose, budget: { monthlyUsd: 0.1 } });
  let ok = 0;
  while ((await ask(handler)).status === 200) ok++;
  assert.ok(ok > 0 && calls * 0.0007 <= 0.01, `${ok}`);
});

test('refuses when the store is down, without calling the AI', async () => {
  const down = { get: () => Promise.reject(new Error('down')), set: () => Promise.reject(new Error('down')) };
  assert.equal((await ask(make({ store: down }))).error, 'paused');
  assert.equal(calls, 0);
});

test('refuses a model with no known price, unless given one', async () => {
  assert.equal((await ask(make({ model: 'claude-new-9', budget: { monthlyUsd: 80 } }))).error, 'paused');
  assert.equal(calls, 0);
  assert.equal((await ask(make({ model: 'claude-new-9', budget: { monthlyUsd: 80, price: { input: 1, output: 5 } } }))).status, 200);
});

test('an API error costs nothing; a lost connection stays counted', async () => {
  const store = memoryStore();
  const handler = make({ store, budget: { monthlyUsd: 80 } });
  mode = 'error';
  await ask(handler);
  assert.equal((await ledger(store)).spent, 0);
  mode = 'drop';
  await ask(handler);
  assert.ok((await ledger(store)).spent > 0.002);
});

test("says questions are paused when Anthropic's own limit is reached", async () => {
  mode = 'spend_limit';
  assert.equal((await ask(make())).error, 'paused');
});

test('limits each visitor, across copies', async () => {
  const store = memoryStore();
  const [a, b] = [make({ store }), make({ store })];
  const results = [];
  for (let i = 0; i < 10; i++) results.push((await ask(i % 2 ? a : b, { ip: '10.9.9.9' })).status);
  assert.deepEqual(results, [...Array(8).fill(200), 429, 429]);
  assert.equal((await ask(a)).status, 200);
});

test('visitors behind Cloudflare are told apart, and a forged header is ignored', async () => {
  const handler = make({ limits: { perMinute: 1 } });
  const via = (ip: string, visitor: string) => ask(handler, { ip, headers: { 'cf-connecting-ip': visitor } });
  assert.equal((await via('172.68.1.1', '1.1.1.1')).status, 200);
  assert.equal((await via('172.68.1.1', '1.1.1.2')).status, 200);
  assert.equal((await via('172.68.1.2', '1.1.1.1')).status, 429);
  assert.equal((await via('9.9.9.9', '5.5.5.1')).status, 200);
  assert.equal((await via('9.9.9.9', '5.5.5.2')).status, 429);
});

test('reads addresses', () => {
  assert.deepEqual(['104.16.0.1', '104.27.255.255', '104.28.0.0', '8.8.8.8', '2606:4700::1', '2a06:98c5::1', '2a06:98c8::1', '2001:db8::1'].map(isCloudflare), [true, true, false, false, true, true, false, false]);
  const at = (ip: string) => visitorAddress(new Request('https://x.example', { headers: { 'x-nf-client-connection-ip': ip } }));
  assert.equal(at('2001:db8:1:2:aaaa::1'), at('2001:db8:1:2:bbbb:1:2:3'));
  assert.notEqual(at('2001:db8:1:2::1'), at('2001:db8:1:3::1'));
});

test('takes questions only from the site itself', async () => {
  const handler = make({ allowedOrigins: ['https://app.example'] });
  const from = async (headers: Record<string, string>) => {
    const res = await handler(new Request('https://site.example/api/mano', { method: 'POST', headers: { 'x-nf-client-connection-ip': newIp(), ...headers }, body: '{"question":"Hi?"}' }));
    return res.status;
  };
  assert.equal(await from({ 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }), 403);
  assert.equal(await from({ origin: 'https://evil.example' }), 403);
  assert.equal(await from({}), 403);
  assert.equal(await from({ origin: 'https://site.example' }), 200);
  assert.equal(await from({ 'sec-fetch-site': 'cross-site', origin: 'https://app.example' }), 200);
  assert.equal((await handler(new Request('https://site.example/api/mano'))).status, 200);
});

test('asks busy visitors and document senders for a bot check, once a day', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) =>
    String(url).includes('siteverify') ? Response.json({ success: JSON.parse(String(init.body)).response === 'good' }) : real(url, init)) as typeof fetch;
  try {
    const handler = make({ documents: true, botCheck: { siteKey: 'public', secret: 'hidden', after: 2 } });
    const ip = '10.8.8.8';
    const say = async (body = {}) => { const r = await ask(handler, { ip, body }); return r.error ?? r.status; };
    assert.deepEqual([await say(), await say(), await say(), await say({ check: 'bad' })], [200, 200, 'check', 'check']);
    assert.deepEqual([await say({ check: 'good' }), await say(), await say(PDF)], [200, 200, 200]);
    const first = await ask(handler, { body: PDF });
    assert.equal(first.error, 'check');
    assert.equal(first.siteKey, 'public');
    assert.ok(!JSON.stringify(first).includes('hidden'));
  } finally {
    globalThis.fetch = real;
  }
});

test('stores no addresses, and nothing from the day before', async () => {
  const store = memoryStore();
  const written: string[] = [];
  const spy: ManoStore = { get: store.get, set: (k, v, t) => (written.push(k + JSON.stringify(v)), store.set(k, v, t)) };
  await ask(make({ store: spy }), { ip: '10.7.7.7' });
  assert.ok(written.length && !written.join().includes('10.7.7.7'));
});
