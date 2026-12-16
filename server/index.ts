// 統一 Node.js 時區為 UTC，確保 Date 物件與 PostgreSQL timestamptz 一致
process.env.TZ = "UTC";

import "dotenv/config";
import express from "express";
import compression from "compression";
import { forwardOldBooking } from "./legacyBookingForward";
import crypto from "node:crypto";
import path from "path";
import { fileURLToPath } from "url";
import { createServer } from "http";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { appRouter } from "./routers";
import { createContext } from "./_core/context";
import { errorCode } from "../shared/bookingErrors";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const server = createServer(app);
  app.use(forwardOldBooking);

  // 壓縮 API 回應
  app.use(compression());

  // tRPC body parser：confirmBooking 把檔案以 base64 data URL 一起送進來
  // （取代原 /api/upload 中間站，避免 Zeabur 端要維護額外的存檔端點 / 不繞 MANUS）
  // 25 MB 足夠存摺照片、收據等場景；前端會先壓縮圖片才送
  app.use("/api/trpc", express.json({ limit: "25mb" }));
  app.use("/api/trpc", express.urlencoded({ limit: "25mb", extended: true }));

  // 其他路由：標準 1MB
  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ limit: "1mb", extended: true }));

  // 健康檢查（Zeabur 用）
  let jgbFallback = "unchecked";
  if (process.env.NODE_ENV === "production") {
    void import("./rentReminders/source").then(async ({ checkJgbFallback }) => {
      jgbFallback = await checkJgbFallback() ? "ready" : "unavailable";
    }).catch(() => { jgbFallback = "unavailable"; });
  }
  app.get("/healthz", (_req, res) => {
    res.set("X-JGB-Fallback", jgbFallback);
    res.json({ ok: true, service: "oneplace-booking", ts: Date.now() });
  });

  // tRPC
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
      allowMethodOverride: true,
      onError: ({ error, path }) => {
        if (error.code === "INTERNAL_SERVER_ERROR") {
          console.error(`[tRPC] Internal error on ${path}:`, errorCode(error));
        }
      },
    }),
  );

  app.post("/api/workbench/checkout", async (req, res) => {
    const { workbenchCheckout } = await import("./booking/workbenchCheckout");
    const result = await workbenchCheckout(req.body, req.get("x-checkout-signature"));
    res.status(result.http).json({ status: result.status });
  });

  // 週期詢問：Supabase pg_cron 透過 pg_net 呼叫此端點，派送「到期且已確認」的卡片。
  // 需帶共享密鑰 header（x-outreach-secret 必須等於環境變數 OUTREACH_RUN_SECRET）。
  app.post(["/api/outreach/run", "/api/outreach/rent-reminders"], async (req, res) => {
    const expected = process.env.OUTREACH_RUN_SECRET;
    if (!expected) {
      return res.status(503).json({ error: "OUTREACH_RUN_SECRET not set" });
    }
    const got = String(req.header("x-outreach-secret") || "");
    const a = Buffer.from(got);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ error: "unauthorized" });
    }
    const ids = Array.isArray(req.body?.schedule_ids) ? req.body.schedule_ids : [];
    try {
      if (req.path === "/api/outreach/rent-reminders") {
        const { runRentReminders } = await import("./rentReminders/service");
        const result = await runRentReminders();
        return res.status("error" in result ? 503 : 200).json(result);
      }
      const { runOutreach } = await import("./routers/property/outreachHandlers");
      const result = await runOutreach(ids);
      console.log(`[outreach] run for ${ids.length} ids → ${JSON.stringify(result)}`);
      return res.json({ ok: true, result });
    } catch (err: any) {
      console.error("[outreach] run error:", err?.message || err);
      return res.status(500).json({ error: err?.message || "error" });
    }
  });

  // 測試發送：把貼上的卡片推到指定 uid（從 Zeabur 發送，可預覽卡片實際樣子）。需共享密鑰。
  app.post("/api/outreach/test-send", async (req, res) => {
    const expected = process.env.OUTREACH_RUN_SECRET;
    if (!expected) return res.status(503).json({ error: "OUTREACH_RUN_SECRET not set" });
    const got = String(req.header("x-outreach-secret") || "");
    const a = Buffer.from(got);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ error: "unauthorized" });
    }
    const { uid, card, altText, vars } = req.body || {};
    if (!uid || !card) return res.status(400).json({ error: "uid and card required" });
    try {
      const { pushTestCard } = await import("./routers/property/outreachHandlers");
      const r = await pushTestCard(uid, card, altText, vars);
      console.log(`[outreach] test-send to ${String(uid).slice(0, 8)}… → ${JSON.stringify(r)}`);
      return res.status(r.success ? 200 : 400).json(r);
    } catch (err: any) {
      console.error("[outreach] test-send error:", err?.message || err);
      return res.status(500).json({ error: err?.message || "error" });
    }
  });

  // pg_cron 每日台北 17:00 呼叫，排入退租、續約前一日與退租前三日群組提醒。
  app.post("/api/outreach/scan-checkout", async (req, res) => {
    const expected = process.env.OUTREACH_RUN_SECRET;
    if (!expected) return res.status(503).json({ error: "OUTREACH_RUN_SECRET not set" });
    const got = String(req.header("x-outreach-secret") || "");
    const a = Buffer.from(got);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ error: "unauthorized" });
    }
    async function runScan<T extends { ok: boolean }>(name: string, scan: () => Promise<T>) {
      try {
        return await scan();
      } catch (error) {
        console.error(`[outreach] ${name} 掃描失敗:`, error);
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
    const checkout = await runScan("退租前一日提醒", async () =>
      (await import("./routers/property/outreachHandlers")).scanCheckoutReminders());
    const renewal = await runScan("續約前一日提醒", async () =>
      (await import("./routers/property/outreachHandlers")).scanRenewalReminders());
    const checkoutGroup = await runScan("退租前三日群組提醒", async () =>
      (await import("./routers/property/checkoutGroupReminder")).scanCheckoutGroupReminders());
    return res.status(checkout.ok && renewal.ok && checkoutGroup.ok ? 200 : 500).json({ checkout, renewal, checkoutGroup });
  });

  // 投遞 API：外部系統（Ragic/MANUS 等）把卡片排進統一發訊中樞。需共享密鑰；去重碼擋重複。
  app.post("/api/outreach/enqueue", async (req, res) => {
    const expected = process.env.OUTREACH_RUN_SECRET;
    if (!expected) return res.status(503).json({ error: "OUTREACH_RUN_SECRET not set" });
    const got = String(req.header("x-outreach-secret") || "");
    const a = Buffer.from(got);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ error: "unauthorized" });
    }
    try {
      const { enqueueMessage } = await import("./routers/property/outreachHandlers");
      const r = await enqueueMessage(req.body || {});
      return res.status(r.status).json(r.json);
    } catch (err: any) {
      console.error("[outreach] enqueue error:", err?.message || err);
      return res.status(500).json({ error: err?.message || "error" });
    }
  });

  // 合約週報儀表板讀取用：合約到期但未預約續約/退租的名單。唯讀，獨立密鑰（刻意比 OUTREACH_RUN_SECRET
  // 權限小：不能發訊息、不能改排程），避免儀表板只是要讀名單卻要拿到可以代發 LINE 的密鑰。
  // Header：x-dashboard-secret（= 環境變數 DASHBOARD_READ_SECRET）。
  app.get("/api/dashboard/renewal-due", async (req, res) => {
    const expected = process.env.DASHBOARD_READ_SECRET;
    if (!expected) return res.status(503).json({ error: "DASHBOARD_READ_SECRET not set" });
    const got = String(req.header("x-dashboard-secret") || "");
    const a = Buffer.from(got);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ error: "unauthorized" });
    }
    const thresholdDays = Number(req.query.thresholdDays ?? 30);
    if (!Number.isInteger(thresholdDays) || thresholdDays < -365 || thresholdDays > 365) {
      return res.status(400).json({ error: "thresholdDays must be an integer between -365 and 365" });
    }
    try {
      const { scanRenewalDueList } = await import("./routers/property/outreachHandlers");
      const result = await scanRenewalDueList(thresholdDays);
      return res.json({ thresholdDays, ...result });
    } catch (err: any) {
      console.error("[dashboard] renewal-due error:", err?.message || err);
      return res.status(500).json({ error: err?.message || "error" });
    }
  });

  // LINE 入站轉發接收：MANUS 收到 LINE 訊息後，把「圖文選單觸發」(▶ 開頭) 的 event 轉發到這裡。
  // Header：x-inbound-secret（= OUTREACH_RUN_SECRET）；Body：{ events: [LINE event] } 或 { event: LINE event }。
  app.post("/api/line/inbound", async (req, res) => {
    const expected = process.env.OUTREACH_RUN_SECRET;
    if (!expected) return res.status(503).json({ error: "OUTREACH_RUN_SECRET not set" });
    const got = String(req.header("x-inbound-secret") || "");
    const a = Buffer.from(got);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ error: "unauthorized" });
    }
    try {
      const body = req.body || {};
      const events = Array.isArray(body.events) ? body.events : body.event ? [body.event] : [];
      const { sbQuery, isSupabaseConfigured } = await import("./db/supabaseClient");
      if (!isSupabaseConfigured()) return res.status(503).json({ error: "SUPABASE_DB_URL not set" });
      // debug=true（或 ?debug=1）：不實際 reply，改回傳「會送出的卡片」preview，供 prod 上隨時驗查詢結果。
      const debug = body.debug === true || req.query?.debug === "1";
      let stored = 0;
      const ids: (number | null)[] = [];
      for (const ev of events) {
        const uid = ev?.source?.userId || null;
        const type = ev?.type || null;
        const text = ev?.message?.text ?? ev?.postback?.data ?? null;
        const replyToken = ev?.replyToken || null;
        try {
          const rows = await sbQuery<any>(
            `insert into messaging.inbound_event (source, line_uid, event_type, text, reply_token, raw) values ('manus_forward',$1,$2,$3,$4,$5::jsonb) returning id`,
            [uid, type, text, replyToken, JSON.stringify(ev)],
          );
          ids.push(rows[0]?.id != null ? Number(rows[0].id) : null);
          stored++;
        } catch (e: any) {
          ids.push(null);
          console.error("[line/inbound] store error:", e?.message);
        }
      }
      // 路由 postback 查詢（data 以 mh: 開頭）→ reply（debug 時不 reply）。每筆回寫稽核結果到 inbound_event。
      let handled: any[] = [];
      try {
        const { handleInboundEvents } = await import("./routers/property/lineInboundHandlers");
        const results = await handleInboundEvents(events, { debug });
        for (const r of results) {
          const id = ids[r.index];
          if (id == null) continue;
          try {
            await sbQuery(
              `update messaging.inbound_event set matched_tenant=$1, reply_status=$2, reply_error=$3, handled_at=now() where id=$4`,
              [r.matched ?? null, r.reply_status, r.reply_error ?? null, id],
            );
          } catch (e: any) {
            console.error("[line/inbound] audit update error:", e?.message);
          }
        }
        handled = results.map((r) =>
          debug
            ? { data: r.data, matched: r.matched, status: r.reply_status, preview: r.preview }
            : { data: r.data, matched: r.matched, replied: r.replied, status: r.reply_status, error: r.reply_error },
        );
      } catch (e: any) {
        console.error("[line/inbound] handle error:", e?.message || e);
      }
      return res.json({ ok: true, stored, debug, handled });
    } catch (err: any) {
      console.error("[line/inbound] error:", err?.message || err);
      return res.status(500).json({ error: err?.message || "error" });
    }
  });

  // 週期詢問互動回饋：入住卡按鈕「開啟連結」打到這裡（公開頁、不經 LINE webhook / MANUS）。
  // GET /f/:id?r=ok   → 記「住得舒服」+ 謝謝頁
  // GET /f/:id?r=help → 顯示後台可編輯的小問卷
  // POST /f/:id        → 記「需要協助」+ 通知後台名單 + 謝謝頁
  // 註：須在 SPA fallback 之前註冊，否則會被 index.html 接走。
  app.get("/f/:id", async (req, res) => {
    try {
      const fb = await import("./routers/property/outreachFeedbackHandlers");
      const row = await fb.loadFeedbackRow(String(req.params.id));
      if (!row) return res.type("html").send(fb.thankYouHtml("generic"));
      if (row.feedback_at) return res.type("html").send(fb.thankYouHtml("already")); // 已回覆過：不重複寫、不再顯示問卷
      if (String(req.query.r || "") === "ok") {
        const claimed = await fb.claimFeedback(row.id, "satisfied");
        if (!claimed) return res.type("html").send(fb.thankYouHtml("already"));
        try {
          await fb.recordFeedback({ row, type: "satisfied" });
        } catch (e) {
          await fb.unclaimFeedback(row.id); // 寫入失敗 → 解除鎖定，可重試
          throw e;
        }
        console.log(`[feedback] satisfied for schedule ${row.id}`);
        return res.type("html").send(fb.thankYouHtml("satisfied"));
      }
      const { survey } = await fb.getFeedbackSettings();
      return res.type("html").send(fb.surveyHtml(row.id, survey));
    } catch (err: any) {
      console.error("[feedback] GET error:", err?.message || err);
      return res.type("html").send("<p style='font-family:sans-serif;padding:24px'>系統忙碌，請稍後再試一次，謝謝。</p>");
    }
  });

  app.post("/f/:id", async (req, res) => {
    try {
      const fb = await import("./routers/property/outreachFeedbackHandlers");
      const row = await fb.loadFeedbackRow(String(req.params.id));
      if (!row) return res.type("html").send(fb.thankYouHtml("generic"));
      const claimed = await fb.claimFeedback(row.id, "help");
      if (!claimed) return res.type("html").send(fb.thankYouHtml("already")); // 已回覆過：不重複寫、不重複通知
      const raw = req.body?.items;
      const items: string[] = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
      const note = String(req.body?.note || "").slice(0, 2000);
      try {
        await fb.recordFeedback({ row, type: "help", items, note });
      } catch (e) {
        await fb.unclaimFeedback(row.id); // 寫入失敗 → 解除鎖定，可重試
        throw e;
      }
      await fb.notifyHelp(row, items, note); // 通知為盡力而為，失敗不回滾
      console.log(`[feedback] help for schedule ${row.id}: ${items.join("、")}`);
      return res.type("html").send(fb.thankYouHtml("help"));
    } catch (err: any) {
      console.error("[feedback] POST error:", err?.message || err);
      return res.type("html").send("<p style='font-family:sans-serif;padding:24px'>系統忙碌，請稍後再試一次，謝謝。</p>");
    }
  });

  // 靜態檔案（前端 build 後的 SPA）
  if (process.env.NODE_ENV === "production") {
    const clientDist = path.resolve(__dirname, "public");
    app.use(express.static(clientDist));
    // SPA fallback — 所有非 API 路徑都回 index.html，讓 wouter 接管路由
    app.get(/^(?!\/api).*/, (_req, res) => {
      res.sendFile(path.join(clientDist, "index.html"));
    });
  }

  const port = parseInt(process.env.PORT || "3000");
  server.listen(port, () => {
    console.log(`[oneplace-booking] Server running on http://localhost:${port}/`);
    console.log(`[oneplace-booking] Environment: ${process.env.NODE_ENV || "development"}`);
    console.log(`[oneplace-booking] BOOKING_DATABASE_URL: ${process.env.BOOKING_DATABASE_URL ? "set" : "MISSING"}`);
    console.log(`[oneplace-booking] RAGIC_API_KEY: ${process.env.RAGIC_API_KEY ? "set" : "MISSING"}`);
    console.log(`[oneplace-booking] outbound LINE route: ${process.env.BOOKING_HUB_ROUTE_FILE ? "operator route file" : "default FieldOps origin"}`);
    console.log(`[oneplace-booking] BOOKING_WEBHOOK_SECRET: ${process.env.BOOKING_WEBHOOK_SECRET ? "set" : "MISSING"}`);
    console.log(`[oneplace-booking] GOOGLE_SERVICE_ACCOUNT_JSON: ${process.env.GOOGLE_SERVICE_ACCOUNT_JSON ? "set" : "MISSING"}`);
    if (!process.env.BOOKING_DATABASE_URL) {
      console.warn("[oneplace-booking] ⚠️  BOOKING_DATABASE_URL not set");
    }

  });
}

startServer().catch(console.error);

const shutdown = async () => {
  console.log("[oneplace-booking] Closing database pool...");
  const { closeDb } = await import("./db");
  await closeDb();
  const { closeSupabasePool } = await import("./db/supabaseClient");
  await closeSupabasePool();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
