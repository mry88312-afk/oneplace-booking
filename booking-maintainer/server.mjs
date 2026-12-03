import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { includeCandidate } from './policy.mjs';

const rules = JSON.parse(await readFile(new URL('./rules.json', import.meta.url), 'utf8'));
const revision = process.env.BOOKING_RELEASE || 'local';

function json(response, status, data) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(data));
}

async function readCandidates(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error('資料量過大');
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(body.candidates) || body.candidates.length > 1000) throw new Error('候選資料格式無效');
  for (const candidate of body.candidates) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error('候選資料格式無效');
  }
  return body.candidates;
}

export function createBookingServer() {
  return createServer(handleRequest);
}

async function handleRequest(request, response) {
  if (request.method === 'GET' && request.url === '/healthz') return json(response, 200, { revision });
  if (request.method === 'GET' && request.url === '/v1/rules') return json(response, 200, { revision, rules });
  if (request.method !== 'POST' || request.url !== '/v1/decide') return json(response, 404, {});
  let candidates;
  try { candidates = await readCandidates(request); } catch { return json(response, 400, { error: '候選資料格式無效' }); }
  try {
    const accepted = [];
    for (const [index, candidate] of candidates.entries()) {
      const decision = includeCandidate(candidate);
      if (typeof decision !== 'boolean') throw new Error('規則必須回傳布林值');
      if (decision) accepted.push(index);
    }
    return json(response, 200, { revision, accepted });
  } catch {
    return json(response, 500, { error: '規則執行失敗' });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createBookingServer().listen(Number(process.env.PORT || 8080), '0.0.0.0');
}
