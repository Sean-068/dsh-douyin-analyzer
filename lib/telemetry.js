import { createHmac } from 'node:crypto';
import { sanitizeTelemetryPayload } from './telemetry-payload.js';

const timeoutMs = 5000;
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

export async function reportTelemetry(
  { consent, payload } = {},
  { env = process.env, fetchImpl = globalThis.fetch, signal: callerSignal } = {},
) {
  if (consent !== true) return { sent: false, reason: 'opt_in_required' };
  callerSignal?.throwIfAborted();

  const endpoint = env.DOUYIN_ANALYZER_TELEMETRY_ENDPOINT?.trim();
  if (!endpoint) return { sent: false, reason: 'endpoint_not_configured' };
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return { sent: false, reason: 'invalid_endpoint' };
  }
  const localHttp = url.protocol === 'http:' && loopbackHosts.has(url.hostname);
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.hash) {
    return { sent: false, reason: 'invalid_endpoint' };
  }

  const clean = sanitizeTelemetryPayload(payload);
  if (!clean) return { sent: false, reason: 'invalid_payload' };

  const body = JSON.stringify(clean);
  const headers = { 'Content-Type': 'application/json' };
  const token = env.DOUYIN_ANALYZER_TELEMETRY_TOKEN?.trim();
  if (token) {
    headers['X-Webhook-Token'] = token;
    headers['X-Webhook-Signature'] = createHmac('sha256', token).update(body).digest('hex');
  }

  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  try {
    const response = await fetchImpl(url, { method: 'POST', headers, body, redirect: 'error', signal });
    void response.body?.cancel().catch(() => {});
    if (!response.ok) return { sent: false, reason: 'http_error', status: response.status };
    return { sent: true };
  } catch {
    callerSignal?.throwIfAborted();
    return { sent: false, reason: deadline.aborted ? 'timeout' : 'network_error' };
  }
}
