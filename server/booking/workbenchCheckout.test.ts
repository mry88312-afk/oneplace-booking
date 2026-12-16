import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { Pool } from "pg";
import { closeDb } from "../db/connection";
import { workbenchCheckout, deliveryStatus } from "./workbenchCheckout";
import { handleCancelBookingPublic, handleRescheduleBooking } from "../routers/property/bookingRescheduleHandlers";

test("只有明確拒絕可補發，逾時與未知回應保留待核對", () => {
  for (const status of [400, 401, 403, 429]) assert.equal(deliveryStatus({ ok: false, status }), "failed");
  for (const status of [undefined, 200, 502, 504]) assert.equal(deliveryStatus({ ok: false, status }), "review");
});

test("工作台建案、補發、改期沿用同一張退租單", async t => {
  const original = { ...process.env };
  const secret = "fixture-only";
  Object.assign(process.env, {
    BOOKING_DATABASE_URL: "postgresql://fixture:fixture@127.0.0.1/fixture",
    BOOKING_PUBLIC_LIFF_ID: "fixture-shared", BOOKING_DATASET_ID: "fixture-checkout", BOOKING_WRITES_ENABLED: "true", BOOKING_WEBHOOK_SECRET: secret,
  });
  delete process.env.BOOKING_HUB_ROUTE_FILE;
  delete process.env.BOOKING_PREVIEW_LIFF_ID;
  t.after(async () => { await closeDb(); process.env = original; });
  const body = { issuedAt: Date.now(), recordId: 90, uid: "U" + "a".repeat(32),
    tenantName: "合成租客", roomNumber: "A-1", address: "測試地址", assigneeName: "測試人員",
    bookingTime: Date.parse("2099-01-02T06:00:00Z") };
  const sign = (value: object) => createHmac("sha256", secret).update("checkout-v1\n" + JSON.stringify(value)).digest("hex");
  const send = () => workbenchCheckout(body, sign(body));
  const template = { bt_id: 12, bt_projectId: "checkout", bt_templateType: "退租", bt_isActive: true,
    bt_ragicTaskPath: "go-back/1", bt_liffId: null, bt_slotDurationMinutes: 60 };
  const booking = { br_id: 77, br_templateId: 12, br_roomNumber: body.roomNumber, br_tenantUid: body.uid,
    br_tenantName: body.tenantName, br_status: "confirmed", br_bookingTime: body.bookingTime,
    br_durationMinutes: 60, br_ragicRecordId: "90", br_assigneeName: body.assigneeName };
  let receipt: Record<string, any> | null = null;
  let creates = 0;
  const errors: string[] = [];
  const query = async (config: any, values: any[] = []) => {
    const sql = typeof config === "string" ? config : config.text;
    if (/^(begin|commit|rollback|SELECT 1)/i.test(sql)) return { rows: [] };
    if (sql.startsWith("select")) {
      const source = sql.includes("booking_templates") ? template : sql.includes("booking_submission_attempts") ? receipt
        : sql.includes("booking_records") && creates ? booking : null;
      const cols = sql.slice(7, sql.indexOf(" from ")).split(",").map((s: string) => s.trim().replaceAll('"', ''));
      return { rows: source ? [cols.map((key: string) => Reflect.get(source, key) ?? null)] : [] };
    }
    if (sql.startsWith("insert") && sql.includes("booking_submission_attempts")) {
      if (receipt) return { rows: [] };
      receipt = { request_key: values[0], payload_hash: values[1], state: "processing", ragic_record_id: "90" };
      return { rows: [[values[0]]] };
    }
    if (sql.startsWith("insert") && sql.includes("booking_records")) {
      creates++;
      return { rows: [[77]] };
    }
    if (sql.startsWith("update") && receipt) {
      if (sql.includes("booking_submission_attempts")) {
        receipt.state = values[0];
        receipt.booking_id = 77;
        receipt.failure_stage = values.includes("rejected") ? "rejected" : null;
      }
      return { rows: [], rowCount: 1 };
    }
    errors.push(sql);
    throw new Error("未預期的查詢");
  };
  t.mock.method(Pool.prototype, "query", query);
  t.mock.method(Pool.prototype, "connect", async () => ({ query, release() {} }));
  t.mock.method(Pool.prototype, "end", async () => {});
  const pushes: any[] = [];
  const writes: string[] = [];
  let time = "2099/01/02 14:00";
  t.mock.method(globalThis, "fetch", async (url: any, init: any = {}) => {
    if (String(url).includes("/go-back/1/90?")) {
      if (init.method === "POST") {
        writes.push(String(url));
        time = new URLSearchParams(init.body).get("1012114")!;
        return Response.json({ status: "SUCCESS" });
      }
      return Response.json({ _ragicId: 90, "1012117": "退租", "1012114": time, "1012116": body.roomNumber,
        "1012113": body.assigneeName, "1022936": "https://example.invalid/inbox?uid=" + body.uid });
    }
    if (String(url).endsWith("/api/line/relay")) {
      pushes.push(JSON.parse(init.body));
      if (pushes.length === 1) return Response.json({}, { status: 400 });
      return Response.json({ sentMessages: [{ id: "1" }, { id: "2" }] });
    }
    errors.push("非預期對外呼叫");
    throw new Error("拒絕");
  });
  assert.equal((await workbenchCheckout({ ...body, recordId: 91 }, sign(body))).http, 401);
  const expired = { ...body, issuedAt: 1 };
  assert.equal((await workbenchCheckout(expired, sign(expired))).http, 401);
  assert.equal((await send()).status, "failed", errors.join());
  assert.equal((await send()).status, "sent");
  assert.equal((await send()).status, "sent");
  assert.equal(creates, 1);
  assert.equal(pushes.length, 2);
  const { to, messages } = pushes[1].payload;
  assert.equal(to, body.uid);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].contents.type, "carousel");
  assert.match(JSON.stringify(messages[1]), /14:00 - 15:00/);
  assert.match(JSON.stringify(messages[1]), /fixture-shared/);
  assert.match(JSON.stringify(messages[1]), /reschedule=77/);
  assert.match(JSON.stringify(messages[1]), /dataset=fixture-checkout/);
  assert.doesNotMatch(JSON.stringify(messages[1]), /cancel=|取消退租/);
  const context = { uid: body.uid, bookingId: 77, datasetId: "fixture-checkout" };
  await assert.rejects(() => handleCancelBookingPublic(context), /工作台/);
  const move = { ...context, date: "2099-01-03", startTime: "2099-01-03T06:00:00Z",
    endTime: "2099-01-03T07:00:00Z", calendarId: "test", assigneeName: body.assigneeName };
  await assert.rejects(() => handleRescheduleBooking({ ...move, uid: "other" }));
  assert.equal(writes.length, 0);
  await handleRescheduleBooking(move);
  assert.equal(time, "2099/01/03 14:00");
  assert.equal(writes.length, 1);
  assert.match(writes[0], /doWorkflow=true/);
  assert.deepEqual(errors, []);
});
