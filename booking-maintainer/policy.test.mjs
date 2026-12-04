import test from 'node:test';
import assert from 'node:assert/strict';
import { includeCandidate } from './policy.mjs';

const base = { trigger_basis: 'contract_end', start_date: '2026-01-01' };
const withEnd = (days) => new Date(new Date(base.start_date).getTime() + days * 86400000).toISOString().slice(0, 10);

test('短租合約（未滿365天）只保留到期前15天內的提醒', () => {
  const shortLease = { ...base, end_date: withEnd(364) }; // 364 天，未滿一年
  assert.equal(includeCandidate({ ...shortLease, offset_days: -60 }), false);
  assert.equal(includeCandidate({ ...shortLease, offset_days: -30 }), false);
  assert.equal(includeCandidate({ ...shortLease, offset_days: -16 }), false, '提前16天應被排除');
  assert.equal(includeCandidate({ ...shortLease, offset_days: -15 }), true, '提前15天應保留（邊界）');
  assert.equal(includeCandidate({ ...shortLease, offset_days: -1 }), true);
});

test('剛好365天（含）以上視為一般合約，沿用原規則', () => {
  const exactlyOneYear = { ...base, end_date: withEnd(365) }; // 邊界：剛好365天
  assert.equal(includeCandidate({ ...exactlyOneYear, offset_days: -60 }), true);
  assert.equal(includeCandidate({ ...exactlyOneYear, offset_days: -30 }), true);
  assert.equal(includeCandidate({ ...exactlyOneYear, offset_days: -15 }), true);

  const longLease = { ...base, end_date: withEnd(730) };
  assert.equal(includeCandidate({ ...longLease, offset_days: -60 }), true);
});

test('非 contract_end 觸發類型不受此規則影響', () => {
  const shortLease = { ...base, end_date: withEnd(364) };
  assert.equal(
    includeCandidate({ ...shortLease, trigger_basis: 'contract_start', offset_days: 30 }),
    true,
  );
  assert.equal(
    includeCandidate({ trigger_basis: 'booking_renewal', offset_days: -1, start_date: base.start_date, end_date: withEnd(364) }),
    true,
  );
  assert.equal(
    includeCandidate({ trigger_basis: 'booking_checkout', offset_days: -3, start_date: base.start_date, end_date: withEnd(364) }),
    true,
  );
});
