import assert from "node:assert/strict";
import test from "node:test";
import { isDocumentPhone } from "./contactPhone";
import { buildPhoneCandidates } from "../db/supabaseClient";
import { extractTenantInfo } from "../routers/property/bookingHelpers";

test("一般電話照常使用，證號不當成電話", () => {
  assert.equal(isDocumentPhone("0912-345-678", "A123456789"), false);
  assert.equal(isDocumentPhone("+81 90 1234 5678", ""), false);
  assert.equal(isDocumentPhone("", ""), false);
  assert.equal(isDocumentPhone("0912345678", "0912345678"), false);
  assert.equal(isDocumentPhone("a123456789", ""), true);
  assert.equal(isDocumentPhone("987654321", "987654321"), true);
  assert.equal(isDocumentPhone("987 654 321", "987654321"), true);
});

test("租客資料不帶出證號，仍保留反查房間用的原值", () => {
  const doc = extractTenantInfo({ "1007372": "A123456789", "1007374": "A123456789" });
  assert.equal(doc.phone, "");
  assert.equal(doc.lookupKey, "A123456789");
  const numeric = extractTenantInfo({ "1007372": "987654321", "1007374": "987654321" });
  assert.equal(numeric.phone, "");
  const phone = extractTenantInfo({ "1007372": "0912345678", "1007374": "A123456789" });
  assert.equal(phone.phone, "0912345678");
});

test("含英文的證號只做完整比對，不會去掉字母後比到別人", () => {
  assert.deepEqual(buildPhoneCandidates("A123456789"), ["A123456789"]);
  assert.ok(buildPhoneCandidates("0912345678").includes("0912-345-678"));
});
