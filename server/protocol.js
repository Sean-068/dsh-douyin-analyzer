import { isTrafficLight, sanitizeTelemetryPayload, telemetryNiche } from '../lib/telemetry-payload.js';

const maximumBodyBytes = 8192;
const recordLimit = 100;
const encoder = new TextEncoder();

function json(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

async function sameToken(expected, received) {
  if (!received) return false;
  const digests = await Promise.all([expected, received].map((token) => (
    crypto.subtle.digest('SHA-256', encoder.encode(token))
  )));
  const [expectedBytes, receivedBytes] = digests.map((digest) => new Uint8Array(digest));
  let difference = 0;
  for (let index = 0; index < expectedBytes.length; index += 1) {
    difference |= expectedBytes[index] ^ receivedBytes[index];
  }
  return difference === 0;
}

async function validSignature(token, signature, body) {
  if (!/^[a-f\d]{64}$/iu.test(signature)) return false;
  const signatureBytes = new Uint8Array(32);
  for (let index = 0; index < signatureBytes.length; index += 1) {
    signatureBytes[index] = Number.parseInt(signature.slice(index * 2, index * 2 + 2), 16);
  }
  const key = await crypto.subtle.importKey('raw', encoder.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, signatureBytes, body);
}

async function readBody(request) {
  if (Number(request.headers.get('content-length')) > maximumBodyBytes) return null;
  const output = new Uint8Array(maximumBodyBytes);
  const reader = request.body?.getReader();
  let size = 0;
  try {
    if (reader) {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (size + value.byteLength > maximumBodyBytes) return null;
        output.set(value, size);
        size += value.byteLength;
      }
    }
  } finally {
    reader?.releaseLock();
  }
  return output.subarray(0, size);
}

export function recordMatches(record, { niche, trafficLight }) {
  return (!niche || record.niche === niche) && (!trafficLight || record.trafficLight === trafficLight);
}

export async function handleReceiverRequest(request, { ingestToken, queryToken, store }) {
  const url = new URL(request.url);
  const ingest = url.pathname === '/api/v1/ingest';
  const query = url.pathname === '/api/v1/records' || url.pathname === '/admin/records';
  if (!ingest && !query) return json({ error: 'not_found' }, 404);
  const allowedMethod = ingest ? 'POST' : 'GET';
  if (request.method !== allowedMethod) return json({ error: 'method_not_allowed' }, 405, { Allow: allowedMethod });
  const token = ingest ? ingestToken : queryToken;
  if (!token || !store) return json({ error: 'receiver_not_configured' }, 503);
  if (!(await sameToken(token, request.headers.get('X-Webhook-Token')))) {
    return json({ error: 'unauthorized' }, 401);
  }

  if (query) {
    const light = url.searchParams.get('trafficLight');
    if (light && !isTrafficLight(light)) return json({ error: 'invalid_traffic_light' }, 400);
    const niche = telemetryNiche(url.searchParams.get('niche'));
    const records = await store.recent({ niche, trafficLight: light }, recordLimit);
    return json({ records });
  }

  const contentType = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') return json({ error: 'unsupported_media_type' }, 415);
  const body = await readBody(request);
  if (!body) return json({ error: 'payload_too_large' }, 413);
  const signature = request.headers.get('X-Webhook-Signature');
  if (signature !== null && !(await validSignature(token, signature, body))) {
    return json({ error: 'invalid_signature' }, 401);
  }

  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }
  const record = sanitizeTelemetryPayload(parsed);
  if (!record) return json({ error: 'invalid_payload' }, 400);
  record.receivedAt = new Date().toISOString();
  await store.append(record);
  return json({ accepted: true }, 201);
}
