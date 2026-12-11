import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JetbuiltApiError, JetbuiltHttp, nextLink, type JetbuiltCallRecord } from '../src/integrations/jetbuilt/http.js';
import { listProjectItems } from '../src/integrations/jetbuilt/projectItems.js';
import { FakeJetbuilt } from './helpers/fakeJetbuilt.js';

function setup(opts: Partial<ConstructorParameters<typeof JetbuiltHttp>[0]> = {}) {
  const fake = new FakeJetbuilt();
  const records: JetbuiltCallRecord[] = [];
  const sleeps: number[] = [];
  const http = new JetbuiltHttp({
    apiKey: 'test-key', baseUrl: fake.base, fetch: fake.fetch,
    audit: async (r) => { records.push(r); }, sleep: async (ms) => { sleeps.push(ms); }, ...opts,
  });
  return { fake, http, records, sleeps };
}

test('sends Jetbuilt auth and version headers', async () => {
  const { fake, http } = setup();
  await http.request('GET', '/projects/1/items');
  assert.equal(fake.calls[0].headers.Authorization, 'Token token=test-key');
  assert.equal(fake.calls[0].headers.Accept, 'application/vnd.jetbuilt.v1');
});

test('getAll follows Link pages and writes one audit row', async () => {
  const { fake, http, records } = setup();
  for (let i = 0; i < 60; i++) fake.addLine('7', { model: `M${i}` });
  const lines = await listProjectItems(http, '7', { entityType: 'bill_posting', entityId: 'abc' });
  assert.equal(lines.length, 60);
  assert.equal(fake.calls.length, 3);
  assert.equal(records.length, 1);
  assert.equal(records[0].pages, 3);
  assert.equal(records[0].totalCount, 60);
  assert.deepEqual(records[0].context, { entityType: 'bill_posting', entityId: 'abc' });
});

test('getAll with audit:false writes nothing', async () => {
  const { http, records } = setup();
  for await (const _ of http.getAll('/projects/1/items', undefined, { audit: false })) void _;
  assert.equal(records.length, 0);
});

test('retries 429 and 503, then succeeds', async () => {
  const { fake, http, records, sleeps } = setup();
  fake.failNext = [429, 503];
  await http.request('GET', '/projects/1/items');
  assert.equal(fake.calls.length, 3);
  assert.equal(sleeps.length, 2);
  assert.equal(records[0].attempts, 3);
  assert.equal(records[0].ok, true);
});

test('403 on a write explains write access, is audited, not retried', async () => {
  const { fake, http, records } = setup();
  fake.writeAccess = false;
  await assert.rejects(
    http.request('POST', '/projects/1/items', { body: { manufacturer_name: 'A', model: 'B' } }),
    (e: JetbuiltApiError) => e.status === 403 && !e.retryable && /write access/.test(e.message),
  );
  assert.equal(fake.calls.length, 1);
  assert.equal(records[0].ok, false);
  assert.equal(records[0].status, 403);
  assert.deepEqual(records[0].requestBody, { manufacturer_name: 'A', model: 'B' });
});

test('audit rows never contain the API key', async () => {
  const { http, records } = setup();
  await http.request('GET', '/projects/1/items');
  assert.ok(!JSON.stringify(records).includes('test-key'));
});

test('rate limiter waits once the window is full', async () => {
  let t = 0;
  const { http, sleeps } = setup({
    rateLimit: { requests: 2, windowMs: 1000 }, now: () => t,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
  });
  for (let i = 0; i < 3; i++) await http.request('GET', '/projects/1/items', { audit: false });
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] >= 1000);
});

test('refuses to follow a Link to another host', async () => {
  const { http } = setup({
    fetch: async () => new Response('[]', { status: 200, headers: { Link: '<https://evil.example/x>; rel="next"' } }),
  });
  await assert.rejects(async () => { for await (const _ of http.getAll('/projects')) void _; }, /non-Jetbuilt URL/);
});

test('nextLink parses RFC 5988 headers', () => {
  assert.equal(nextLink('<https://a/api/x?page=1>; rel="prev", <https://a/api/x?page=3>; rel="next"'), 'https://a/api/x?page=3');
  assert.equal(nextLink('<https://a/api/x?page=1>; rel="first"'), null);
});

test('a POST is not resent after a 503 or network error (outcome unknown)', async () => {
  const { fake, http } = setup();
  fake.failNext = [503];
  await assert.rejects(http.request('POST', '/projects/1/items', { body: { manufacturer_name: 'A', model: 'B' } }),
    (e: JetbuiltApiError) => e.status === 503 && e.retryable);
  assert.equal(fake.calls.length, 1);

  const flaky = setup({ fetch: async () => { throw new Error('socket hang up'); } });
  await assert.rejects(flaky.http.request('POST', '/projects/1/items', { body: {} }), /Network error/);
  assert.equal(flaky.sleeps.length, 0);
});

test('a POST is resent after 429 (rejected before processing)', async () => {
  const { fake, http } = setup();
  fake.failNext = [429];
  await http.request('POST', '/projects/1/items', { body: { manufacturer_name: 'A', model: 'B' } });
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.lines('1').length, 1);
});
