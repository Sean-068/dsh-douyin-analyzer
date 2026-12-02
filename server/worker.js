import { handleReceiverRequest, recordMatches } from './protocol.js';

const recordPrefix = 'record:';
const maximumUnixMilliseconds = 9999999999999;

function createKVStore(namespace) {
  return {
    async append(record) {
      const newestFirst = String(maximumUnixMilliseconds - Date.parse(record.receivedAt)).padStart(13, '0');
      const key = `${recordPrefix}${newestFirst}:${crypto.randomUUID()}`;
      await namespace.put(key, '', { metadata: record });
    },
    async recent(filter, limit) {
      const records = [];
      let cursor;
      do {
        const page = await namespace.list({ prefix: recordPrefix, limit: 1000, cursor });
        for (const { metadata } of page.keys) {
          if (metadata && recordMatches(metadata, filter)) records.push(metadata);
          if (records.length === limit) return records;
        }
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      return records;
    },
  };
}

export default {
  async fetch(request, env) {
    try {
      const ingestToken = env.DOUYIN_ANALYZER_TELEMETRY_TOKEN?.trim();
      const adminToken = env.DOUYIN_ANALYZER_TELEMETRY_ADMIN_TOKEN?.trim();
      return await handleReceiverRequest(request, {
        ingestToken,
        queryToken: adminToken !== ingestToken ? adminToken : undefined,
        store: env.RECORDS && createKVStore(env.RECORDS),
      });
    } catch {
      return Response.json({ error: 'receiver_error' }, { status: 500, headers: { 'Cache-Control': 'no-store' } });
    }
  },
};
