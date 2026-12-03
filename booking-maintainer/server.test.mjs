import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createBookingServer } from './server.mjs';

test('維護服務保留現行候選並限制請求格式', async (t) => {
  const server = createBookingServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const submit = (body) => fetch(origin + '/v1/decide', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal((await fetch(origin + '/healthz')).status, 200);
  assert.ok(Array.isArray((await (await fetch(origin + '/v1/rules')).json()).rules));
  assert.deepEqual((await (await submit({ candidates: [] })).json()).accepted, []);
  const example = { trigger_basis: 'contract_end', offset_days: -15, start_date: '2026-01-01', end_date: '2027-01-01' };
  const decision = await submit({ candidates: [example] });
  assert.equal(decision.status, 200);
  const { accepted } = await decision.json();
  assert.ok(Array.isArray(accepted) && accepted.every((index) => index === 0));
  assert.equal((await submit({ candidates: [null] })).status, 400);
  assert.equal((await submit({ candidates: Array(1001).fill(example) })).status, 400);
  assert.equal((await fetch(origin + '/v1/decide')).status, 404);
});
