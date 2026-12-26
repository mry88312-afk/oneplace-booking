/** 沒有手機的租客，Ragic 連絡電話欄存的是證件號碼（ONE-442）。 */
const key = (value: unknown) => String(value ?? "").toUpperCase().replace(/[\s()-]/g, "");

/** 含英文字母，或和同一筆的證號欄相同，就不是電話。
 *  台灣手機格式一律是電話：有人把手機誤填進證號欄。 */
export function isDocumentPhone(phone: unknown, documentNumber?: unknown): boolean {
  const value = key(phone);
  if (/^09\d{8}$/.test(value)) return false;
  return !!value && (/[A-Z]/.test(value) || value === key(documentNumber));
}
