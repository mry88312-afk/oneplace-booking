// 資料庫已先排除退租、已續約等不符合資格的合約。
// 此處可依起訖日、規則基準及天數，決定每一筆候選是否應建立提醒。
//
// 短租合約（起訖未滿 365 天）只保留到期前 15 天內的提醒，避免剛入住沒多久
// 就收到到期前 60 天／30 天的詢問卡片。未滿 365 天以 365 為界，等於 365 天
// 視為一般（長租）合約，沿用原規則；其餘觸發類型（入住問候、續約/退租前一日
// 提醒等）不受影響。
const SHORT_LEASE_MAX_DAYS = 365;
const SHORT_LEASE_MIN_OFFSET_DAYS = -15;

export function includeCandidate(candidate) {
  if (candidate.trigger_basis !== 'contract_end') return true;
  const start = new Date(candidate.start_date);
  const end = new Date(candidate.end_date);
  const durationDays = Math.round((end - start) / 86400000);
  if (durationDays >= SHORT_LEASE_MAX_DAYS) return true;
  return candidate.offset_days >= SHORT_LEASE_MIN_OFFSET_DAYS;
}
