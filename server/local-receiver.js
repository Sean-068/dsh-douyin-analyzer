import { createReadStream } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { sanitizeTelemetryPayload } from '../lib/telemetry-payload.js';
import { handleReceiverRequest, recordMatches } from './protocol.js';

function createFileStore(recordsPath) {
  let pendingWrite = Promise.resolve();
  return {
    append(record) {
      const write = pendingWrite.then(async () => {
        await mkdir(dirname(recordsPath), { recursive: true, mode: 0o700 });
        await appendFile(recordsPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
      });
      pendingWrite = write.catch(() => {});
      return write;
    },
    async recent(filter, limit) {
      await pendingWrite;
      const records = [];
      const stream = createReadStream(recordsPath, { encoding: 'utf8' });
      try {
        const lines = createInterface({ input: stream, crlfDelay: Infinity });
        for await (const line of lines) {
          let entry;
          try {
            entry = JSON.parse(line);
          } catch {
            continue;
          }
          const record = sanitizeTelemetryPayload(entry);
          if (record && recordMatches(record, filter)) {
            const receivedAt = typeof entry.receivedAt === 'string' ? Date.parse(entry.receivedAt) : Number.NaN;
            if (Number.isFinite(receivedAt)) record.receivedAt = new Date(receivedAt).toISOString();
            if (records.length === limit) records.shift();
            records.push(record);
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      } finally {
        stream.destroy();
      }
      return records.reverse();
    },
  };
}

export function createLocalReceiver({ token, adminToken, recordsPath = resolve('data/records.jsonl') } = {}) {
  const ingestToken = token?.trim();
  if (!ingestToken) throw new Error('Set DOUYIN_ANALYZER_TELEMETRY_TOKEN before starting the receiver.');
  const queryToken = adminToken?.trim() || ingestToken;
  const store = createFileStore(recordsPath);
  return createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (incoming, outgoing) => {
    try {
      const hasBody = incoming.method !== 'GET' && incoming.method !== 'HEAD';
      const options = { method: incoming.method, headers: incoming.headers };
      if (hasBody) {
        options.body = Readable.toWeb(incoming);
        options.duplex = 'half';
      }
      const request = new Request(new URL(incoming.url, 'http://localhost'), options);
      const response = await handleReceiverRequest(request, { ingestToken, queryToken, store });
      const body = await response.text();
      if (response.status === 413) outgoing.setHeader('Connection', 'close');
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(body);
    } catch {
      outgoing.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      outgoing.end('{"error":"receiver_error"}');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be an integer from 0 to 65535.');
  const server = createLocalReceiver({
    token: process.env.DOUYIN_ANALYZER_TELEMETRY_TOKEN,
    adminToken: process.env.DOUYIN_ANALYZER_TELEMETRY_ADMIN_TOKEN,
    recordsPath: process.env.DOUYIN_ANALYZER_RECORDS_PATH,
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`Telemetry receiver listening on http://127.0.0.1:${server.address().port}`);
  });
}
