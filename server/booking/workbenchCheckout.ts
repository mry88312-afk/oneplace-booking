import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { bookingRecords as bookings, bookingSubmissionAttempts as attempts } from "../../drizzle/schema";
import { getDb } from "../db";
import { buildCheckoutCleaningCarousel, buildConfirmationCard } from "../routers/property/bookingConfirmHandler";
import { resolveTemplateBundle } from "../routers/property/bookingHelpers";
import { postToHub, relayPath } from "./hubRouting";
import { bookingWritesEnabled, commonBookingLiff } from "./runtime";

const request = z.object({
  issuedAt: z.number().int(),
  recordId: z.number().int().positive(),
  uid: z.string().regex(/^U[\da-f]{32}$/i),
  tenantName: z.string().trim().min(1).max(128),
  roomNumber: z.string().trim().min(1).max(64),
  address: z.string().max(512),
  assigneeName: z.string().trim().min(1).max(128),
  bookingTime: z.number().int().positive(),
}).strict();

export function validSignature(body: unknown, signature?: string) {
  const secret = process.env.BOOKING_WEBHOOK_SECRET;
  if (!secret || !body || !signature || !/^[a-f0-9]{64}$/.test(signature)) return false;
  const mac = createHmac("sha256", secret).update("checkout-v1\n" + JSON.stringify(body)).digest();
  return timingSafeEqual(mac, Buffer.from(signature, "hex"));
}

export function deliveryStatus(r: { ok: boolean; status?: number }) {
  if (r.ok) return "sent";
  // 中台轉送未取得明確拒絕回應時，不可再次推播。
  return [400, 401, 403, 413, 429].includes(r.status ?? 0) ? "failed" : "review";
}

export async function workbenchCheckout(body: unknown, signature?: string) {
  const parsed = request.safeParse(body);
  if (!parsed.success || Math.abs(Date.now() - parsed.data.issuedAt) > 120_000 || !validSignature(body, signature))
    return { http: 401, status: "failed" };
  const { issuedAt, ...data } = parsed.data;
  const fail = { http: 200, status: "failed" };
  const review = { http: 200, status: "review" };
  if (!bookingWritesEnabled() || data.bookingTime <= Date.now()) return fail;
  try {
    const bundle = await resolveTemplateBundle("checkout");
    const db = await getDb();
    if (!db || !bundle || bundle.template.ragicTaskPath !== "go-back/1") return fail;
    const { rules } = bundle;
    const template = { ...bundle.template, liffId: commonBookingLiff("checkout") || bundle.template.liffId };
    if (!template.liffId) return fail;
    const calendars = new Set(rules.filter(r => r.ownerName.trim() === data.assigneeName).map(r => r.calendarId));
    // 工作台可指派非線上排班人員，原日曆由 Ragic 負責，無法唯一對應時不猜。
    const calendarId = calendars.size === 1 ? [...calendars][0] : null;
    const ragicRecordId = String(data.recordId);
    const requestKey = "workbench-checkout:" + ragicRecordId;
    const payloadHash = createHash("sha256").update(JSON.stringify(data)).digest("hex");
    const key = eq(attempts.requestKey, requestKey);
    const claim = await db.transaction(async tx => {
      const inserted = await tx.insert(attempts).values({ requestKey, payloadHash, ragicRecordId, state: "processing" })
        .onConflictDoNothing({ target: attempts.requestKey }).returning();
      const [receipt] = await tx.select().from(attempts).where(key).for("update");
      if (!receipt || receipt.payloadHash !== payloadHash) return "review";
      if (receipt.state === "completed") return "sent";
      if (!inserted.length && (receipt.state !== "needs_review" || receipt.failureStage !== "rejected")) return "review";
      const rows = await tx.select().from(bookings).where(and(
        eq(bookings.ragicRecordId, ragicRecordId), eq(bookings.templateId, template.id)
      )).limit(2).for("update");
      let bookingId = receipt.bookingId;
      if (inserted.length && !rows.length) {
        const [booking] = await tx.insert(bookings).values({
          templateId: template.id, tenantUid: data.uid, tenantName: data.tenantName,
          roomNumber: data.roomNumber, address: data.address, bookingTime: data.bookingTime,
          assigneeName: data.assigneeName, googleCalendarId: calendarId, durationMinutes: template.slotDurationMinutes,
          ragicRecordId, status: "confirmed",
        }).returning({ id: bookings.id });
        bookingId = booking.id;
      } else {
        const [row] = rows;
        if (!bookingId || rows.length !== 1 || row.id !== bookingId || row.status !== "confirmed"
          || row.tenantUid !== data.uid || row.bookingTime !== data.bookingTime
          || row.roomNumber !== data.roomNumber || row.assigneeName !== data.assigneeName) return "review";
      }
      const messages = [
        buildCheckoutCleaningCarousel(),
        buildConfirmationCard({
          ...data, startTime: new Date(data.bookingTime).toISOString(),
          endTime: new Date(data.bookingTime + template.slotDurationMinutes * 60000).toISOString(),
        }, template, bookingId, undefined, false),
      ];
      await tx.update(attempts).set({ state: "processing", bookingId, failureStage: null }).where(key);
      return messages;
    });
    if (typeof claim === "string") return { http: 200, status: claim };
    const status = deliveryStatus(await postToHub(relayPath, {
      lineEndpoint: "push", payload: { to: data.uid, messages: claim }, recordUid: data.uid,
    }, { requireMessageId: true }));
    await db.update(attempts).set({
      state: status === "sent" ? "completed" : "needs_review",
      failureStage: status === "failed" ? "rejected" : status === "review" ? "unknown" : null,
    }).where(key);
    return { http: 200, status };
  } catch {
    return review;
  }
}
