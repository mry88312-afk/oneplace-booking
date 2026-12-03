// 資料庫已先排除退租、已續約等不符合資格的合約。
// 此處可依起訖日、規則基準及天數，決定每一筆候選是否應建立提醒。
export function includeCandidate(candidate) {
  return true;
}
