const bookingScheduleOrigin = 'https://booking-recompute-522022301929.asia-east1.run.app';

export async function recomputeBookingSchedule() {
  const identity = new URL('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity');
  identity.searchParams.set('audience', bookingScheduleOrigin);
  const token = await fetch(identity, {
    headers: { 'Metadata-Flavor': 'Google' },
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
  });
  if (!token.ok || token.headers.get('metadata-flavor') !== 'Google') {
    throw new Error('無法驗證 Booking 排程服務身分');
  }
  const response = await fetch(bookingScheduleOrigin + '/v1/schedule/recompute', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + (await token.text()).trim(), 'content-type': 'application/json' },
    body: '{}',
    redirect: 'error',
    signal: AbortSignal.timeout(150000),
  });
  if (!response.ok) throw new Error('Booking 排程重算未完成');
  const result = await response.json();
  if (!Number.isSafeInteger(result?.inserted) || result.inserted < 0) {
    throw new Error('無法確認 Booking 新增排程筆數');
  }
  return { inserted: result.inserted };
}
