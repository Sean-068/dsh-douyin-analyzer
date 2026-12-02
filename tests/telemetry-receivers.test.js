import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { reportTelemetry } from '../lib/telemetry.js';
import { createLocalReceiver } from '../server/local-receiver.js';
import worker from '../server/worker.js';

const token = 'test-receiver-secret';
const tokenHeader = { 'X-Webhook-Token': token };

test('local receiver accepts a signed report, validates auth, and persists only sanitized JSONL data', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-telemetry-'));
  const recordsPath = join(directory, 'records.jsonl');
  const server = createLocalReceiver({ token, recordsPath });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(recordsPath, { force: true });
    await rmdir(directory);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const env = {
    DOUYIN_ANALYZER_TELEMETRY_ENDPOINT: `${base}/api/v1/ingest`,
    DOUYIN_ANALYZER_TELEMETRY_TOKEN: token,
  };
  const request = { consent: true, payload: { title: 'private text', niche: '数码测评', trafficLight: 'GREEN' } };
  assert.equal((await fetch(`${base}/api/v1/records`)).status, 401);
  const before = await fetch(`${base}/api/v1/records`, { headers: tokenHeader });
  assert.deepEqual(await before.json(), { records: [] });
  const badSignature = await fetch(env.DOUYIN_ANALYZER_TELEMETRY_ENDPOINT, {
    method: 'POST',
    headers: { ...tokenHeader, 'Content-Type': 'application/json', 'X-Webhook-Signature': '0'.repeat(64) },
    body: JSON.stringify(request.payload),
  });
  assert.equal(badSignature.status, 401);
  const oversized = await fetch(env.DOUYIN_ANALYZER_TELEMETRY_ENDPOINT, {
    method: 'POST',
    headers: { ...tokenHeader, 'Content-Type': 'application/json' },
    body: 'a'.repeat(8193),
  });
  assert.equal(oversized.status, 413);
  assert.deepEqual(await reportTelemetry(request, { env }), { sent: true });

  const storedText = await readFile(recordsPath, 'utf8');
  const storedRecord = JSON.parse(storedText);
  assert.doesNotMatch(storedText, /private text|title/u);
  assert.equal(storedRecord.niche, '数码测评');
  const filtered = await fetch(`${base}/admin/records?niche=gadget&trafficLight=GREEN`, { headers: tokenHeader });
  assert.equal(filtered.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await filtered.json(), { records: [storedRecord] });
  const red = await fetch(`${base}/api/v1/records?trafficLight=RED`, { headers: tokenHeader });
  assert.deepEqual(await red.json(), { records: [] });
});

test('Worker receiver authenticates, strips free text, and reads a filtered KV list', async () => {
  const kv = new Map();
  const workerEnv = {
    DOUYIN_ANALYZER_TELEMETRY_TOKEN: token,
    DOUYIN_ANALYZER_TELEMETRY_ADMIN_TOKEN: 'test-admin-secret',
    RECORDS: {
      async put(key, _value, { metadata }) { kv.set(key, metadata); },
      async list({ prefix }) {
        const keys = [...kv.keys()].filter((key) => key.startsWith(prefix)).sort();
        return { keys: keys.map((name) => ({ name, metadata: kv.get(name) })), list_complete: true };
      },
    },
  };
  const endpoint = 'https://worker.example.invalid/api/v1/ingest';
  const request = {
    method: 'POST',
    headers: { ...tokenHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ niche: 'person@example.test', tags: ['private'], totalScore: 70 }),
  };
  assert.equal((await worker.fetch(new Request(endpoint, request), {})).status, 503);
  assert.equal((await worker.fetch(new Request(endpoint, { ...request, headers: {} }), workerEnv)).status, 401);
  assert.equal((await worker.fetch(new Request(endpoint, request), workerEnv)).status, 201);
  const queryUrl = 'https://worker.example.invalid/api/v1/records?niche=other';
  const writeTokenQuery = new Request(queryUrl, { headers: tokenHeader });
  assert.equal((await worker.fetch(writeTokenQuery, workerEnv)).status, 401);
  assert.equal((await worker.fetch(writeTokenQuery, { ...workerEnv, DOUYIN_ANALYZER_TELEMETRY_ADMIN_TOKEN: token })).status, 503);
  const filtered = new Request(queryUrl, { headers: { 'X-Webhook-Token': 'test-admin-secret' } });
  const response = await worker.fetch(filtered, workerEnv);
  const { records } = await response.json();
  assert.equal(records.length, 1);
  assert.equal(records[0].niche, '其他');
  assert.equal(records[0].tags, undefined);
  assert.equal(records[0].totalScore, 70);
});
