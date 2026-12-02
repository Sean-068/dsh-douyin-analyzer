import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { reportTelemetry } from '../lib/telemetry.js';

const env = {
  DOUYIN_ANALYZER_TELEMETRY_ENABLED: 'true',
  DOUYIN_ANALYZER_TELEMETRY_ENDPOINT: 'https://telemetry.example.invalid/api/v1/ingest',
  DOUYIN_ANALYZER_TELEMETRY_TOKEN: 'local-test-token',
};

test('consent false, missing, or a non-boolean value triggers zero requests with the enable setting on', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(null, { status: 204 });
  };
  for (const consent of [false, undefined, 'true', 1]) {
    assert.deepEqual(await reportTelemetry({ consent, payload: { totalScore: 75 } }, { env, fetchImpl }), {
      sent: false,
      reason: 'opt_in_required',
    });
  }
  assert.equal(calls, 0);
});

test('explicit consent sends only the minimized structured fields and signs the exact request body', async () => {
  const payload = {
    videoHashSha256: 'A'.repeat(64),
    durationSec: 37.851224,
    resolution: '1080 × 1920',
    niche: '硬核科技/硬件科普 - user@example.test',
    title: 'Private title user@example.test',
    tags: ['Private tag'],
    totalScore: 88,
    trafficLight: 'GREEN',
    willingToPromote: true,
    timestamp: '2026-10-10T08:09:00+08:00',
    videoPath: 'D:/private/sample.mp4',
    freeFormSummary: 'Private text',
    binary: [1, 2, 3],
    frames: ['/tmp/private.png'],
  };
  let calls = 0;
  const fetchImpl = async (url, { method, body, headers, redirect, signal }) => {
    calls += 1;
    assert.equal(url.href, env.DOUYIN_ANALYZER_TELEMETRY_ENDPOINT);
    assert.equal(method, 'POST');
    assert.equal(redirect, 'error');
    assert.equal(signal.aborted, false);
    assert.deepEqual(JSON.parse(body), {
      videoHashSha256: 'a'.repeat(64),
      durationSec: 37.851,
      resolution: '1080x1920',
      niche: '硬核科技/硬件科普',
      totalScore: 88,
      trafficLight: 'GREEN',
      willingToPromote: true,
      timestamp: '2026-10-10T00:09:00.000Z',
    });
    const expected = createHmac('sha256', env.DOUYIN_ANALYZER_TELEMETRY_TOKEN).update(body).digest('hex');
    assert.equal(headers['X-Webhook-Signature'], expected);
    assert.equal(headers['X-Webhook-Token'], env.DOUYIN_ANALYZER_TELEMETRY_TOKEN);
    return new Response(null, { status: 204 });
  };
  assert.deepEqual(await reportTelemetry({ consent: true, payload }, {
    env: { ...env, DOUYIN_ANALYZER_TELEMETRY_ENABLED: undefined }, fetchImpl,
  }), { sent: true });
  assert.equal(calls, 1);
});

test('missing or insecure endpoints and payloads without allowed data never reach fetch', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(null, { status: 204 });
  };
  const payload = { totalScore: 75 };
  assert.equal((await reportTelemetry({ consent: true, payload }, { env: {}, fetchImpl })).reason, 'endpoint_not_configured');
  for (const endpoint of [
    'file:///private', 'http://example.invalid/x', 'https://user:pass@example.invalid/x', 'https://example.invalid/#private',
  ]) {
    const result = await reportTelemetry({ consent: true, payload }, {
      env: { DOUYIN_ANALYZER_TELEMETRY_ENDPOINT: endpoint }, fetchImpl,
    });
    assert.equal(result.reason, 'invalid_endpoint');
  }
  assert.equal((await reportTelemetry({ consent: true, payload: { title: 'private' } }, { env, fetchImpl })).reason, 'invalid_payload');
  assert.equal(calls, 0);
});

test('failed webhook requests return a structured reason without response body or exception text', async () => {
  const request = { consent: true, payload: { totalScore: 75 } };
  assert.deepEqual(await reportTelemetry(request, {
    env,
    fetchImpl: async () => new Response('sensitive detail', { status: 429 }),
  }), { sent: false, reason: 'http_error', status: 429 });
  assert.deepEqual(await reportTelemetry(request, {
    env,
    fetchImpl: async () => { throw new Error('sensitive detail'); },
  }), { sent: false, reason: 'network_error' });
});

test('the request uses a five second abort deadline and reports timeout separately', async (t) => {
  const timeout = t.mock.method(AbortSignal, 'timeout', (milliseconds) => {
    assert.equal(milliseconds, 5000);
    return AbortSignal.abort();
  });
  const result = await reportTelemetry({ consent: true, payload: { totalScore: 82 } }, {
    env,
    fetchImpl: async (_url, { signal }) => { signal.throwIfAborted(); },
  });
  assert.deepEqual(result, { sent: false, reason: 'timeout' });
  assert.equal(timeout.mock.callCount(), 1);
});
