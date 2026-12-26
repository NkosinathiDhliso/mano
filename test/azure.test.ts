import assert from 'node:assert/strict';
import { test } from 'node:test';
import { azureFunction, azureStore, azureVisitorAddress } from '../src/server';

const from = (headers: Record<string, string>) => azureVisitorAddress(new Request('https://x.example', { headers }));

test('reads the address Azure adds, not ones the caller sends', () => {
  assert.equal(from({ 'x-forwarded-for': '102.65.1.2:51234' }), '102.65.1.2');
  assert.equal(from({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2:80, 102.65.1.2:51234' }), '102.65.1.2');
  assert.equal(from({ 'x-forwarded-for': '1.1.1.1, [2001:db8:1:2::1]:443' }), '2001:db8:1:2::1');
  assert.equal(from({ 'x-forwarded-for': '2001:db8:1:2::1' }), '2001:db8:1:2::1');
  assert.equal(from({ 'x-forwarded-for': '102.65.1.2:5', 'cf-connecting-ip': '9.9.9.9' }), '102.65.1.2');
  assert.equal(from({ 'x-forwarded-for': '172.68.1.1:5', 'cf-connecting-ip': '9.9.9.9' }), '9.9.9.9');
  assert.equal(from({}), 'unknown');
});

test('treats write conflicts as lost races and other storage errors as failures', async () => {
  const failing = (statusCode: number, code: string) => {
    const fail = () => Promise.reject(Object.assign(new Error(code), { statusCode, code }));
    return azureStore({ getBlockBlobClient: () => ({ download: fail, upload: fail }) });
  };
  assert.equal(await failing(404, 'BlobNotFound').get('a'), null);
  await assert.rejects(failing(404, 'ContainerNotFound').get('a'));
  await assert.rejects(failing(403, 'AuthorizationFailure').get('a'));
  assert.equal(await failing(412, 'ConditionNotMet').set('a', 1, 'tag'), false);
  assert.equal(await failing(409, 'BlobAlreadyExists').set('a', 1, null), false);
  await assert.rejects(failing(409, 'ContainerBeingDeleted').set('a', 1, null));
});

test('passes a request and its answer through', async () => {
  const run = azureFunction(async (req) =>
    Response.json({ method: req.method, body: await req.text(), origin: req.headers.get('origin') }, { status: 418 }),
  );
  const post = new Request('https://x.example/api/mano', { method: 'POST', headers: { origin: 'https://site.example' }, body: 'hello' });
  const res = await run(post);
  assert.equal(res.status, 418);
  assert.deepEqual(JSON.parse(res.body), { method: 'POST', body: 'hello', origin: 'https://site.example' });
  assert.equal(JSON.parse((await run(new Request('https://x.example/api/mano'))).body).method, 'GET');
});
