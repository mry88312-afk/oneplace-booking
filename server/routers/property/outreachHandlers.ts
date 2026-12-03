/**
 * 週期詢問（periodic outreach）— Zeabur「嘴巴」端。
 *
 * 大腦（Supabase）每日用 pg_cron 算出 outreach.schedule、並用 pg_net 把
 * 「已確認且到期」的 schedule_ids POST 到 /api/outreach/run。本檔負責：
 *   1) runOutreach()：發送前再用本地 booking_records 即時防重（stale-value race），
 *      渲染卡片變數、經服務中台單次發送、回寫 status。
 *   2) tRPC adminProcedure：後台看板（列出/編輯/立即送）與規則編輯器、設定。
 *
 * 所有 Supabase 讀寫都在後端（SUPABASE_DB_URL），瀏覽器只打本服務 tRPC。
 */
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, gte, lt } from "drizzle-orm";
import { router, adminProcedure } from "../../_core/trpc";
import { sbQuery, isSupabaseConfigured } from "../../db/supabaseClient";
import { getDb } from "../../db";
import * as schema from "../../../drizzle/schema";
import { claimOutreach } from "../../booking/claimOutreach";
import { reminderTaskExists } from "../../booking/reminderTask";
import { postToHub, roommateGroupNotifyPath } from "../../booking/hubRouting";
import { relayPush } from "./bookingConfirmHandler";
import { CHECKOUT_GROUP_RULE_KEY, checkoutGroupHubOutcome, taipeiYmd, taipeiHm } from "./checkoutGroupReminder";
import { projectIdsForBookingActions } from "../../config/bookingActions";
import { rentHistory, previewRentReminders, setRentEnabled } from "../../rentReminders/service";
import { recomputeBookingSchedule } from "../../booking/recomputeBookingSchedule";

type ScheduleRow = {
  id: string;
  tenant_uid: string;
  tenant_name: string | null;
  room: string | null;
  property_name: string | null;
  contract_no: string | null;
  contract_end_date: string | null; // 'YYYY-MM-DD'
  rule_key: string;
  scheduled_date: string;
  status: string;
  manually_edited: boolean;
  suppressed_reason: string | null;
  sent_at: string | null;
  source?: string;
  recipient_phone?: string | null;
  alt_text?: string | null;
  vars?: Record<string, any> | null;
  card_override?: any;
  dedupe_key?: string;
  due?: boolean;
};

/** 把卡片範本內的 {{變數}} 換成實際值（JSON-safe）。 */
export function renderTemplate(template: any, vars: Record<string, string>): any {
  let json = JSON.stringify(template);
  for (const [k, v] of Object.entries(vars)) {
    // 用 JSON.stringify 取得跳脫後的字串，去掉外層引號後嵌入既有 JSON 字串中
    const safe = JSON.stringify(String(v ?? "")).slice(1, -1);
    json = json.split(`{{${k}}}`).join(safe);
  }
  // 清掉未對應到的佔位符，避免殘留 {{xxx}}
  json = json.replace(/\{\{[^}]+\}\}/g, "");
  return JSON.parse(json);
}

/** 由 schedule 列計算卡片變數。days_until_expiry 於發送當下重算（即使延後送也準確）。 */
function computeVars(row: ScheduleRow): Record<string, string> {
  const vars: Record<string, string> = {
    schedule_id: row.id ?? "",
    tenant_name: row.tenant_name ?? "",
    room: row.room ?? "",
    property_name: row.property_name ?? "",
    contract_end_date: row.contract_end_date ?? "",
    days_until_expiry: "",
  };
  if (row.contract_end_date) {
    const end = new Date(row.contract_end_date + "T00:00:00Z").getTime();
    const tp = new Date(Date.now() + 8 * 3600_000); // 「今天」以台北日期計，避免凌晨時段差一天
    const todayMs = Date.UTC(tp.getUTCFullYear(), tp.getUTCMonth(), tp.getUTCDate());
    const days = Math.round((end - todayMs) / 86_400_000);
    vars.days_until_expiry = String(days);
  }
  // 列自帶變數（booking 提醒帶 booking_date/booking_time 等）後蓋前
  if (row.vars && typeof row.vars === "object") {
    for (const [k, v] of Object.entries(row.vars)) vars[k] = String(v ?? "");
  }
  return vars;
}

/**
 * 即時防重：該 line_uid 是否已有 confirmed 的續約/退租預約（本地 TiDB booking_records）。
 * 補抓「剛在 Zeabur 預約、Supabase 鏡像尚未同步」的空窗。
 */
async function hasActiveBookingSuppress(tenantUid: string): Promise<boolean> {
  const db = await getDb();
  if (!db) throw new Error("TiDB unavailable for suppression check");
  const rows = await db
    .select({ id: schema.bookingRecords.id })
    .from(schema.bookingRecords)
    .innerJoin(
      schema.bookingTemplates,
      eq(schema.bookingRecords.templateId, schema.bookingTemplates.id),
    )
    .where(
      and(
        eq(schema.bookingRecords.tenantUid, tenantUid),
        eq(schema.bookingRecords.status, "confirmed"),
        inArray(schema.bookingTemplates.projectId, projectIdsForBookingActions(["續約", "退租"])),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** 每個 rule 的通知列文字（altText）；bare bubble 包成 flex message 時用 */
const RULE_ALT_TEXT: Record<string, string> = {
  onboarding_d15: "一方生活｜入住問候 🏠",
  expiry_d60: "一方生活｜租約續約提醒 📄",
  expiry_d30: "一方生活｜租約即將到期 📄",
  expiry_d15: "一方生活｜租約到期提醒 ⏰",
};

/**
 * 把 bare bubble / carousel 包成合法的 LINE flex message（已經是完整 message 物件就原樣回傳）。
 * LINE push 的 message 必須是 flex/text/image…，不能直接送 {type:'bubble'}。
 */
export function toFlexMessage(card: any, altText?: string): any {
  if (card && (card.type === "bubble" || card.type === "carousel")) {
    return { type: "flex", altText: altText || "一方生活通知", contents: card };
  }
  return card;
}

export type RunResult = { sent: number; suppressed: number; failed: number; skipped: number; errors: { id: string; error: string }[] };

/** 發送失敗時回寫追蹤欄位（last_error / last_attempt_at / attempt_count）。僅用於真實發送路徑；測試模式不回寫，保持可重複測、不污染計數。 */
async function markSendFailure(id: string, errMsg: string, query = sbQuery): Promise<void> {
  await query(
    `update outreach.schedule
        set last_error=$2, last_attempt_at=now(), attempt_count=coalesce(attempt_count,0)+1, updated_at=now()
      where id=$1`,
    [id, String(errMsg || "send failed").slice(0, 1000)],
  );
}

/** 退租群組提醒累計失敗幾次後停止自動重試（每 5 分鐘一輪，約 30 分鐘）。 */
const CHECKOUT_GROUP_MAX_ATTEMPTS = 6;

async function markOutreachSent(id: string, query: typeof sbQuery): Promise<void> {
  await query(
    `update outreach.schedule set status='sent', sent_at=now(), suppressed_reason=null, last_error=null, updated_at=now() where id=$1`,
    [id],
  );
}

async function markOutreachSkipped(id: string, reason: string, query: typeof sbQuery): Promise<void> {
  await query(
    `update outreach.schedule set status='skipped', suppressed_reason=$2, updated_at=now()
      where id=$1 and status in ('pending','confirmed')`,
    [id, reason],
  );
}

function checkoutGroupTextMessage(card: unknown, vars: Record<string, string>) {
  if (!card || typeof card !== "object" || !("type" in card) || card.type !== "text"
    || !("text" in card) || typeof card.text !== "string") {
    throw new Error("退租群組提醒缺少 LINE 純文字範本");
  }
  const { text } = renderTemplate(card, vars);
  if (typeof text !== "string" || !text.trim()) throw new Error("退租群組提醒文字為空");
  return { type: "text", text };
}

async function readOutreachBooking(id: number) {
  if (!Number.isSafeInteger(id) || id <= 0) return undefined;
  const db = await getDb();
  if (!db) return null;
  const [booking] = await db.select({
    status: schema.bookingRecords.status,
    bookingTime: schema.bookingRecords.bookingTime,
    ragicRecordId: schema.bookingRecords.ragicRecordId,
    ragicTaskPath: schema.bookingTemplates.ragicTaskPath,
  }).from(schema.bookingRecords)
    .innerJoin(schema.bookingTemplates, eq(schema.bookingRecords.templateId, schema.bookingTemplates.id))
    .where(eq(schema.bookingRecords.id, id)).limit(1);
  return booking;
}

const outreachDependencies = {
  query: sbQuery,
  isConfigured: isSupabaseConfigured,
  readBooking: readOutreachBooking,
  taskExists: reminderTaskExists,
  relay: relayPush,
  notifyGroup: (payload: { siteNo: string; text: string; dedupeKey: string }) =>
    postToHub(roommateGroupNotifyPath, payload),
};

async function guardRentSchedule(id: string) {
  const rows = await sbQuery(`select id from outreach.schedule where id=$1 and dedupe_key like 'jgb-rent:%'`, [id]);
  if (rows.length) throw new TRPCError({ code: "BAD_REQUEST", message: "租金提醒由每日核對流程管理，請至「租金提醒」查看或暫停；不能改期或重送。" });
}

/** 確認單筆（僅 pending/skipped 可確認）；回報是否成功與原因，供批次重用。 */
async function confirmOne(id: string): Promise<{ id: string; ok: boolean; error?: string }> {
  await guardRentSchedule(id);
  const r = await sbQuery<{ id: string }>(
    `update outreach.schedule set status='confirmed', updated_at=now()
      where id=$1 and sent_at is null and not (coalesce(vars,'{}'::jsonb) ? '_hub_dispatch_started') and status in ('pending','skipped') returning id`,
    [id],
  );
  if (r.length) return { id, ok: true };
  const cur = await sbQuery<{ status: string }>(`select status from outreach.schedule where id=$1`, [id]);
  if (!cur.length) return { id, ok: false, error: "查無此排程" };
  return { id, ok: false, error: `目前狀態為 ${cur[0].status}，僅 pending/skipped 可確認` };
}

/** 跳過單筆（已發送/取消者不可跳過）；回報是否成功與原因，供批次重用。 */
async function skipOne(id: string): Promise<{ id: string; ok: boolean; error?: string }> {
  await guardRentSchedule(id);
  const r = await sbQuery<{ id: string }>(
    `update outreach.schedule set status='skipped', updated_at=now()
      where id=$1 and sent_at is null and not (coalesce(vars,'{}'::jsonb) ? '_hub_dispatch_started') and status in ('pending','confirmed','skipped') returning id`,
    [id],
  );
  if (r.length) return { id, ok: true };
  const cur = await sbQuery<{ status: string }>(`select status from outreach.schedule where id=$1`, [id]);
  if (!cur.length) return { id, ok: false, error: "查無此排程" };
  return { id, ok: false, error: `目前狀態為 ${cur[0].status}，無法跳過` };
}

/**
 * 對指定的 schedule_ids 執行發送 gate。
 * - 非 pending/confirmed 的列 → skipped（避免重送已 sent/cancelled/skipped）
 * - 命中 booking_records → status=suppressed（非錯誤，不發）
 * - 發送成功 → status=sent + sent_at；派送已開始但回應不明 → 保留鎖定，勿重送
 */
export async function runOutreach(
  scheduleIds: string[],
  { query, isConfigured, readBooking, taskExists, relay, notifyGroup } = outreachDependencies,
): Promise<RunResult> {
  const result: RunResult = { sent: 0, suppressed: 0, failed: 0, skipped: 0, errors: [] };
  if (!isConfigured()) throw new Error("SUPABASE_DB_URL not set");
  if (!Array.isArray(scheduleIds) || scheduleIds.length === 0) return result;

  const rows = await query<ScheduleRow & { card_template: any; rule_label: string | null }>(
    `select s.id, s.tenant_uid, s.tenant_name, s.room, s.property_name, s.contract_no,
            to_char(s.contract_end_date, 'YYYY-MM-DD') as contract_end_date,
            s.rule_key, to_char(s.scheduled_date, 'YYYY-MM-DD') as scheduled_date,
            s.status, s.manually_edited, s.suppressed_reason, s.sent_at, s.send_at <= now() as due,
            s.source, s.recipient_phone, s.alt_text, s.vars, s.card_override, s.dedupe_key,
            r.card_template, r.label as rule_label
       from outreach.schedule s
       left join outreach.rule r on r.key = s.rule_key
      where s.id = any($1::uuid[])`,
    [scheduleIds],
  );

  // 測試模式：設定了 test_redirect_uid 時，所有發送一律改寄到它（永不送真實室友）
  const redirect =
    (
      await query<{ u: string | null }>(
        `select nullif(trim(test_redirect_uid),'') as u from outreach.settings where id=1`,
      )
    )[0]?.u || null;

  for (const row of rows) {
    let dispatchStarted = false;
    try {
      if (row.dedupe_key?.startsWith("jgb-rent:")) {
        result.skipped++;
        continue; // Financial reminders can only run through their fresh-source, once-per-day gate.
      }
      if (row.status !== "pending" && row.status !== "confirmed") {
        result.skipped++;
        continue;
      }
      const groupNotice = row.rule_key === CHECKOUT_GROUP_RULE_KEY;
      // 卡片：api 來源帶 card_override，其餘用規則卡
      const card = groupNotice ? row.card_template : row.card_override ?? row.card_template;
      const altText =
        row.alt_text ||
        RULE_ALT_TEXT[row.rule_key] ||
        (row.rule_label ? "一方生活｜" + row.rule_label : "一方生活通知");
      if (!card && !groupNotice) {
        if (!redirect) await markSendFailure(row.id, "無卡片內容（card_override 與規則卡皆空）", query);
        result.failed++;
        result.errors.push({ id: row.id, error: "no card" });
        continue;
      }
      if (redirect) {
        // 測試模式：改寄到測試 LINE、跳過防重、不改原排程狀態（可重複測、永不送真人）
        const vars = computeVars(row);
        const tmsg = groupNotice
          ? checkoutGroupTextMessage(card, vars)
          : toFlexMessage(renderTemplate(card, vars), "【測試】" + altText);
        const tpush = await relay(redirect, tmsg, { record: false });
        if (tpush.success) result.sent++;
        else {
          result.failed++;
          result.errors.push({ id: row.id, error: tpush.error || "push failed" });
        }
        continue;
      }
      if (groupNotice) {
        if (row.due !== true) { result.skipped++; continue; }
        if (row.source !== "booking") throw new Error("退租群組提醒缺少預約來源");
      }
      // 退租提醒：發送前再驗（解掃描後取消/改期）
      if (row.source === "booking") {
        const booking = await readBooking(Number(row.vars?.booking_id));
        if (groupNotice && booking === null) throw new Error("預約資料庫無法連線");
        const bookingDate = taipeiYmd(booking?.bookingTime);
        if (booking?.status !== "confirmed" || !bookingDate || bookingDate !== row.vars?.booking_date) {
          await markOutreachSkipped(row.id, "退租預約已取消或已改期（發送前再驗）", query);
          result.skipped++;
          continue;
        }
        if (!await taskExists(booking.ragicTaskPath, booking.ragicRecordId || '')) {
          await markOutreachSkipped(row.id, "Ragic 預約任務已不存在（發送前查核）", query);
          result.skipped++;
          continue;
        }
      }
      if (groupNotice) {
        const vars = computeVars(row);
        const siteNo = typeof row.vars?.site_no === "string" ? row.vars.site_no.trim() : "";
        if (!siteNo) {
          await markOutreachSkipped(row.id, `no_site_no:${vars.context_error || ""}`, query);
          result.skipped++;
          continue;
        }
        if (!row.dedupe_key) throw new Error("退租群組提醒缺少去重碼");
        if (String(row.vars?.booking_date || "") < taipeiYmd(Date.now())) {
          await markOutreachSkipped(row.id, "退租日已過，不再發送", query);
          result.skipped++;
          continue;
        }
        const { text } = checkoutGroupTextMessage(card, vars);
        if (!await claimOutreach(row.id, query)) { result.skipped++; continue; }
        dispatchStarted = true;
        const outcome = checkoutGroupHubOutcome(await notifyGroup({ siteNo, text, dedupeKey: row.dedupe_key }));
        if (outcome.status === "sent") {
          await markOutreachSent(row.id, query);
          result.sent++;
        } else if (outcome.status === "skipped") {
          await query(
            `update outreach.schedule set status='skipped', suppressed_reason=$2, last_error=null, updated_at=now() where id=$1`,
            [row.id, outcome.reason],
          );
          result.skipped++;
        } else {
          // claim 已記一次 attempt；外勤站按同一去重碼處理後續重試。
          // 重試上限：累計 CHECKOUT_GROUP_MAX_ATTEMPTS 次仍失敗就停在 suppressed（保留派送標記），交人工核對，避免每 5 分鐘無限重送。
          await query(
            `update outreach.schedule
                set status=case when coalesce(attempt_count,0) >= $3 then 'suppressed' else 'confirmed' end,
                    vars=case when coalesce(attempt_count,0) >= $3 then vars else vars - '_hub_dispatch_started' end,
                    suppressed_reason=case when coalesce(attempt_count,0) >= $3 then '退租群組提醒重試已達上限，請人工核對' else null end,
                    last_error=$2, updated_at=now()
              where id=$1 and status='suppressed' and sent_at is null and vars ? '_hub_dispatch_started'`,
            [row.id, outcome.error.slice(0, 1000), String(CHECKOUT_GROUP_MAX_ATTEMPTS)],
          );
          result.failed++;
          result.errors.push({ id: row.id, error: outcome.error });
        }
        continue;
      }
      // 發送前即時防呆（rule 卡）：合約已退租(move_out_date)、或同房已有「更晚開始的新合約」
      // （本人續約 or 別人接手）→ 一律不發。涵蓋 recompute 與發送之間才退租/續約的同日空窗，
      // 也擋「沒走線上預約、直接在 Ragic 處理」者。註：Ragic「取消」是公式（過期或退租都觸發），
      // 不可靠；退租日＋房間後續合約才是可靠訊號。房間鍵：unit_id→房號→合約自成一房（續約單常漏填房號）。
      // 同一人（tenant_id 或 LINE UID）在別房/別案場有更晚的合約＝換房續約，也算 superseded。
      // 作廢合約（退租日 ≤ 開始日）不算後續合約。
      if ((row.source ?? "rule") === "rule" && row.contract_no) {
        const chk = await query<{ moved_out: boolean; superseded: boolean }>(
          `select tc.move_out_date is not null as moved_out,
                  exists (
                    select 1 from contract.tenant_contracts c2
                     where c2.deleted_at is null
                       and not (c2.move_out_date is not null and c2.move_out_date <= c2.start_date)
                       and c2.id <> tc.id
                       and (c2.start_date > tc.start_date
                            or (c2.start_date = tc.start_date and c2.end_date > tc.end_date))
                       and (
                         (c2.property_id is not distinct from tc.property_id
                          and coalesce(c2.unit_id::text, nullif(c2.legacy_snapshot->>'1014736',''), 'c:'||c2.contract_no)
                            = coalesce(tc.unit_id::text, nullif(tc.legacy_snapshot->>'1014736',''), 'c:'||tc.contract_no))
                         or exists (
                           select 1
                             from contract.tenant_contract_parties pa
                             join contract.tenants t on t.id = pa.tenant_id
                             join contract.tenant_contract_parties pa2 on pa2.tenant_contract_id = c2.id
                             join contract.tenants t2 on t2.id = pa2.tenant_id
                            where pa.tenant_contract_id = tc.id
                              and (t2.id = t.id or (t.line_uid not in ('', '.') and t2.line_uid = t.line_uid))
                         )
                       )
                  ) as superseded
             from contract.tenant_contracts tc
            where tc.contract_no=$1
            limit 1`,
          [row.contract_no],
        );
        const hit = chk[0];
        if (hit && (hit.moved_out || hit.superseded)) {
          await query(
            `update outreach.schedule set status='suppressed', suppressed_reason=$2, updated_at=now() where id=$1 and status in ('pending','confirmed')`,
            [row.id, hit.moved_out ? "合約已退租（move_out_date 已填，發送前查核）" : "房間已有更新合約（續約/接手，發送前查核）"],
          );
          result.suppressed++;
          continue;
        }
      }
      // 收件人：只有電話的（api 來源）發送前換 UID；查無留失敗可重試
      let targetUid = row.tenant_uid;
      if (!targetUid && row.recipient_phone) {
        const normalized = row.recipient_phone.replace(/[\s\-()]/g, "");
        const t = await query<{ line_uid: string }>(
          `select line_uid from contract.tenants where primary_phone=$1 and line_uid is not null and line_uid<>'' limit 1`,
          [normalized],
        );
        if (t.length) {
          targetUid = t[0].line_uid;
          await query(`update outreach.schedule set tenant_uid=$2, updated_at=now() where id=$1`, [row.id, targetUid]);
        } else {
          await markSendFailure(row.id, `查無 LINE UID（電話 ${normalized}），綁定後可重送`, query);
          result.failed++;
          result.errors.push({ id: row.id, error: `no LINE UID for phone ${normalized}` });
          continue;
        }
      }
      if (!targetUid) {
        await markSendFailure(row.id, "無收件人（uid 與電話皆空）", query);
        result.failed++;
        result.errors.push({ id: row.id, error: "no recipient" });
        continue;
      }
      // 防重打擾只適用合約規則卡（booking 提醒本來就該有退租預約；api 內容由來源系統決定）
      if ((row.source ?? "rule") === "rule" && (await hasActiveBookingSuppress(targetUid))) {
        await query(
          `update outreach.schedule set status='suppressed', suppressed_reason=$2, updated_at=now() where id=$1 and status in ('pending','confirmed')`,
          [row.id, "已有續約/退租預約（booking_records 即時查核）"],
        );
        result.suppressed++;
        continue;
      }
      const message = toFlexMessage(renderTemplate(card, computeVars(row)), altText);
      // Claim in the shared database before any network send. Even a crash or lost
      // receipt leaves this row out of the cron queue across both deployments.
      if (!await claimOutreach(row.id, query)) { result.skipped++; continue; }
      dispatchStarted = true;
      const push = await relay(targetUid, message);
      if (push.success) {
        await markOutreachSent(row.id, query);
        result.sent++;
      } else {
        const error = push.error || "中台派送未確認，請核對，勿重送";
        await query(`update outreach.schedule set last_error=$2, updated_at=now() where id=$1`, [row.id, error]);
        result.failed++;
        result.errors.push({ id: row.id, error });
      }
    } catch (err: any) {
      console.error(`[outreach] error on ${row.id}: ${err?.message || err}`);
      if (!redirect && !dispatchStarted) {
        try { await markSendFailure(row.id, String(err?.message || err), query); } catch {}
      }
      result.failed++;
      result.errors.push({ id: row.id, error: String(err?.message || err) });
    }
  }
  return result;
}

/**
 * 預約前一日提醒掃描（每日台北 17:00 由 pg_cron 經 pg_net 呼叫）：
 * 掃預約庫「台北明天」某動作（以模板代號辨識，見 config/bookingActions）的 confirmed 預約 → 排入今天 18:00（台北）的提醒；dedupe_key 擋重複。
 * 退租、續約共用此邏輯，只差動作與規則卡（ruleKey）。
 */
async function scanBookingDayBeforeReminders(
  action: "退租" | "續約",
  ruleKey: string,
): Promise<{ ok: boolean; scanned: number; inserted: number }> {
  if (!isSupabaseConfigured()) throw new Error("SUPABASE_DB_URL not set");
  const db = await getDb();
  if (!db) throw new Error("TiDB unavailable");
  // 台北「明天」的 [00:00, 24:00) 換成 UTC 毫秒區間
  const nowTp = new Date(Date.now() + 8 * 3600_000);
  const tomorrowTpMidnightUtcMs =
    Date.UTC(nowTp.getUTCFullYear(), nowTp.getUTCMonth(), nowTp.getUTCDate() + 1) - 8 * 3600_000;
  const endMs = tomorrowTpMidnightUtcMs + 86_400_000;
  const todayYmd = taipeiYmd(Date.now());
  const sendAtIso = new Date(tomorrowTpMidnightUtcMs - 86_400_000 + 18 * 3600_000).toISOString(); // 今天 18:00 台北

  const rows = await db
    .select({
      id: schema.bookingRecords.id,
      tenantUid: schema.bookingRecords.tenantUid,
      tenantName: schema.bookingRecords.tenantName,
      roomNumber: schema.bookingRecords.roomNumber,
      address: schema.bookingRecords.address,
      bookingTime: schema.bookingRecords.bookingTime,
    })
    .from(schema.bookingRecords)
    .innerJoin(schema.bookingTemplates, eq(schema.bookingRecords.templateId, schema.bookingTemplates.id))
    .where(
      and(
        inArray(schema.bookingTemplates.projectId, projectIdsForBookingActions([action])),
        eq(schema.bookingRecords.status, "confirmed"),
        gte(schema.bookingRecords.bookingTime, tomorrowTpMidnightUtcMs),
        lt(schema.bookingRecords.bookingTime, endMs),
      ),
    );

  let inserted = 0;
  for (const b of rows) {
    const bookingDate = taipeiYmd(b.bookingTime);
    const vars = {
      booking_id: b.id,
      booking_date: bookingDate,
      booking_time: taipeiHm(b.bookingTime),
      tenant_name: b.tenantName || "",
      room: b.roomNumber || "",
    };
    const r = await sbQuery<{ id: string }>(
      `insert into outreach.schedule
         (tenant_uid, tenant_name, room, property_name, rule_key, scheduled_date, status, send_at, source, vars, dedupe_key)
       values ($1,$2,$3,$4,$5,$6::date,'confirmed',$7::timestamptz,'booking',$8::jsonb,$9)
       on conflict (dedupe_key) where dedupe_key is not null do nothing
       returning id`,
      [
        b.tenantUid, b.tenantName || null, b.roomNumber || null, b.address || null,
        ruleKey, todayYmd, sendAtIso, JSON.stringify(vars), `${ruleKey}:${b.id}:${bookingDate}`,
      ],
    );
    inserted += r.length;
  }
  console.log(`[outreach] scan-${ruleKey}: scanned ${rows.length}, inserted ${inserted}`);
  return { ok: true, scanned: rows.length, inserted };
}

/** 退租前一日提醒（明天有退租點交預約）。 */
export async function scanCheckoutReminders() {
  return scanBookingDayBeforeReminders("退租", "checkout_d1");
}

/** 續約前一日提醒（明天有續約專員預約）。 */
export async function scanRenewalReminders() {
  return scanBookingDayBeforeReminders("續約", "renewal_d1");
}

/** 投遞 API 核心：驗欄位 → 寫排程（source='api'、自動確認、去重碼擋重複）。 */
export async function enqueueMessage(body: any): Promise<{ status: number; json: any }> {
  if (!isSupabaseConfigured()) return { status: 503, json: { error: "SUPABASE_DB_URL not set" } };
  const dedupeKey = String(body?.dedupeKey || "").trim();
  if (!dedupeKey) return { status: 400, json: { error: "missing: dedupeKey" } };
  let card = body?.card;
  // 純文字捷徑：帶 text（字串）就自動包成 LINE 文字訊息，不用自己組卡片 JSON
  if (!card && typeof body?.text === "string" && body.text.trim()) {
    card = { type: "text", text: String(body.text) };
  }
  if (!card || typeof card !== "object") return { status: 400, json: { error: "至少要給 text（純文字）或 card（卡片 JSON）其中一個" } };
  const uid = String(body?.to?.uid || "").trim();
  const phone = String(body?.to?.phone || "").trim();
  if ((!uid && !phone) || (uid && phone)) return { status: 400, json: { error: "to.uid 或 to.phone 擇一必填" } };
  const immediate = body?.immediate === true;
  let sendAtMs: number;
  if (immediate) {
    sendAtMs = Date.now(); // 立即發送：當下時間
  } else {
    sendAtMs = Date.parse(String(body?.sendAt || ""));
    if (Number.isNaN(sendAtMs)) return { status: 400, json: { error: "missing/invalid: sendAt（ISO 時間，例 2026-06-15T10:00:00+08:00）；或帶 immediate:true 立即發送" } };
  }
  const tag = String(body?.tag || "").trim();
  if (!tag) return { status: 400, json: { error: "missing: tag" } };
  const altText = body?.altText ? String(body.altText) : null;

  const r = await sbQuery<{ id: string }>(
    `insert into outreach.schedule
       (tenant_uid, recipient_phone, scheduled_date, status, send_at, source, tag, card_override, alt_text, dedupe_key)
     values ($1,$2,$3::date,'confirmed',$4::timestamptz,'api',$5,$6::jsonb,$7,$8)
     on conflict (dedupe_key) where dedupe_key is not null do nothing
     returning id`,
    [
      uid || null, phone || null, taipeiYmd(sendAtMs), new Date(sendAtMs).toISOString(),
      tag, JSON.stringify(card), altText, dedupeKey,
    ],
  );
  if (r.length) {
    if (immediate) {
      // 立即發送：寫入後當下直接走發送流程，同步回報結果（仍受測試模式重導保護）
      const result = await runOutreach([r[0].id]);
      return {
        status: 200,
        json: { ok: true, id: r[0].id, deduped: false, immediate: true, sent: result.sent, suppressed: result.suppressed, failed: result.failed, error: result.errors[0]?.error ?? null },
      };
    }
    return { status: 200, json: { ok: true, id: r[0].id, deduped: false } };
  }
  const existing = await sbQuery<{ id: string }>(`select id from outreach.schedule where dedupe_key=$1`, [dedupeKey]);
  return { status: 200, json: { ok: true, id: existing[0]?.id ?? null, deduped: true } };
}

/**
 * 測試發送：把任意卡片（LINE message 物件、或 bubble/carousel）推到指定 uid，供後台預覽。
 * 從 Zeabur 發送（可穩定連到 LINE）。可帶 vars 做 {{變數}} 替換。
 */
export async function pushTestCard(
  uid: string,
  card: any,
  altText?: string,
  vars?: Record<string, string>,
): Promise<{ success: boolean; error?: string }> {
  const rendered = vars && Object.keys(vars).length ? renderTemplate(card, vars) : card;
  const msg = toFlexMessage(rendered, altText || "測試卡片");
  return await relayPush(uid, msg, { record: false });
}

// ──────────────────────────────────────────────────────────────────────────
// tRPC 後台 API（皆需 x-admin-password）
// ──────────────────────────────────────────────────────────────────────────

const SCHEDULE_COLS =
  `id, tenant_uid, tenant_name, room, property_name, contract_no,
   to_char(contract_end_date,'YYYY-MM-DD') as contract_end_date,
   rule_key, to_char(scheduled_date,'YYYY-MM-DD') as scheduled_date,
   status, manually_edited, suppressed_reason,
   to_char(sent_at at time zone 'Asia/Taipei','YYYY-MM-DD HH24:MI') as sent_at,
   last_error, to_char(last_attempt_at at time zone 'Asia/Taipei','YYYY-MM-DD HH24:MI') as last_attempt_at, attempt_count,
   source, tag, dedupe_key, to_char(send_at at time zone 'Asia/Taipei','YYYY-MM-DD HH24:MI') as send_at`;

/** 合約到期(≤thresholdDays 天或已過期)＋沒預約續約/退租 的名單（跨 Supabase 合約 × TiDB 預約）。
 *
 * 以「房間」為單位（案場+房號），不是以「人」——因為業務在乎的是「這間房是否沒有有效合約」。
 * 續約會另開一份「新 tenant_id、新合約」（renewal_parent_id 也是 null），所以用「人的最新合約」
 * 會抓到舊的過期合約、看不到本人已在新約下續住（誤報）。改取「每間房最新開始日的合約」：
 *   · 房內最新合約仍有效/未到期（本人續約 or 別人接手）→ 不抓（房有合約）。
 *   · 房內最新合約已到期 + 退租日(move_out_date)為空 + 無更新合約 → 這人還沒續約也沒退租 → 抓。
 *   · 退租日有值 → 已退租（退租時一定回寫退租日，可靠）→ 不抓。
 *   · 同一人（tenant_id 或 LINE UID）另有更晚開始的合約 → 已換房/換案場續約 → 不抓。
 * 之後再用預約表排除「已線上預約續約/退租」者（如游佩恩/林芬郃）。
 * 房間鍵：unit_id → 無 unit_id 用房號(1014736) → 再無則以合約自成一房（整租/無房號 fallback）。
 *   unit_id 優先：同房的續約單常漏填房號，以房號為先會把同一間房拆成兩組而誤報。
 * 作廢合約（退租日 ≤ 開始日＝入住前就取消）不算數，否則會蓋掉房內真正的現行合約。
 * 回溯下限 90 天：避免撈到早已離開、只是沒補退租日的陳年合約。
 */
const RENEWAL_DUE_LOOKBACK_DAYS = 90;
export async function scanRenewalDueList(thresholdDays: number) {
  const pool = await sbQuery<any>(
    `with room_latest as (
       select distinct on (tc.property_id, coalesce(tc.unit_id::text, nullif(tc.legacy_snapshot->>'1014736',''), 'c:'||tc.contract_no))
              tc.id, tc.contract_no, tc.start_date, tc.end_date, tc.move_out_date, tc.status,
              tc.property_id, tc.unit_id, tc.legacy_snapshot->>'1014736' as room_label
         from contract.tenant_contracts tc
        where tc.deleted_at is null
          and not (tc.move_out_date is not null and tc.move_out_date <= tc.start_date)
        order by tc.property_id,
                 coalesce(tc.unit_id::text, nullif(tc.legacy_snapshot->>'1014736',''), 'c:'||tc.contract_no),
                 tc.start_date desc nulls last, tc.end_date desc nulls last
     )
     select t.line_uid, t.primary_name, t.primary_phone,
            rl.contract_no, to_char(rl.end_date,'YYYY-MM-DD') as end_date,
            (rl.end_date - current_date) as days_left,
            p.short_name as property, coalesce(u.unit_no, rl.room_label) as room,
            p.ownership_region as region, p.hq_internal_category as internal_cat,
            rl.status as contract_status
       from room_latest rl
       join contract.tenant_contract_parties pa on pa.tenant_contract_id = rl.id
       join contract.tenants t on t.id = pa.tenant_id
       left join property.properties p on p.id = rl.property_id
       left join property.units u on u.id = rl.unit_id
      where t.line_uid is not null
        and rl.move_out_date is null
        and rl.end_date is not null
        and rl.end_date <= current_date + $1::int
        and rl.end_date >= current_date - $2::int
        and not exists (
          select 1
            from contract.tenant_contract_parties pa2
            join contract.tenants t2 on t2.id = pa2.tenant_id
            join contract.tenant_contracts c2 on c2.id = pa2.tenant_contract_id
           where c2.deleted_at is null
             and not (c2.move_out_date is not null and c2.move_out_date <= c2.start_date)
             and c2.id <> rl.id
             and c2.start_date > rl.start_date
             and (t2.id = t.id or (t.line_uid not in ('', '.') and t2.line_uid = t.line_uid))
        )
      order by p.ownership_region nulls last, rl.end_date`,
    [thresholdDays, RENEWAL_DUE_LOOKBACK_DAYS],
  );
  // TiDB：已 confirmed 續約/退租 的 uid（沿用 hasActiveBookingSuppress 邏輯，一次撈全部）
  let booked = new Set<string>();
  try {
    const db = await getDb();
    if (db) {
      const rows = await db
        .select({ uid: schema.bookingRecords.tenantUid })
        .from(schema.bookingRecords)
        .innerJoin(schema.bookingTemplates, eq(schema.bookingRecords.templateId, schema.bookingTemplates.id))
        .where(and(eq(schema.bookingRecords.status, "confirmed"), inArray(schema.bookingTemplates.projectId, projectIdsForBookingActions(["續約", "退租"]))));
      booked = new Set(rows.map((r: any) => r.uid).filter(Boolean));
    }
  } catch (e: any) {
    console.error("[renewalDue] TiDB 預約查核失敗:", e?.message);
  }
  const list = pool.filter((r: any) => !booked.has(r.line_uid));
  return { total: pool.length, bookedCount: pool.length - list.length, list };
}

export const outreachRouter = router({
  rentHistory: adminProcedure.query(rentHistory),
  previewRentReminders: adminProcedure.mutation(previewRentReminders),
  setRentEnabled: adminProcedure.input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => setRentEnabled(input.enabled)),
  /** 後台是否已接上 Supabase（給前端顯示提示用） */
  health: adminProcedure.query(() => ({ supabaseConfigured: isSupabaseConfigured() })),

  /** 測試發送：把貼上的卡片 JSON 推到指定 uid（從 Zeabur 發送），供預覽卡片實際樣子 */
  sendTestCard: adminProcedure
    .input(
      z.object({
        uid: z.string().min(1),
        card: z.any(),
        altText: z.string().optional(),
        vars: z.record(z.string(), z.string()).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const r = await pushTestCard(input.uid, input.card, input.altText, input.vars);
      if (!r.success) throw new TRPCError({ code: "BAD_REQUEST", message: r.error || "LINE push 失敗" });
      return { ok: true };
    }),

  /** 列出排程（可帶 status / ruleKey / search(姓名/房號/案場/合約號) / from / to 過濾） */
  listSchedule: adminProcedure
    .input(
      z
        .object({
          status: z
            .enum(["pending", "confirmed", "sent", "skipped", "cancelled", "suppressed"])
            .optional(),
          statuses: z
            .array(z.enum(["pending", "confirmed", "sent", "skipped", "cancelled", "suppressed"]))
            .optional(),
          ruleKey: z.string().optional(),
          source: z.enum(["rule", "booking", "api"]).optional(),
          tag: z.string().optional(),
          search: z.string().optional(),
          from: z.string().optional(),
          to: z.string().optional(),
          onlyFailed: z.boolean().optional(),
          limit: z.number().int().min(1).max(2000).optional(),
        })
        .optional(),
    )
    .query(async ({ input }) => {
      if (!isSupabaseConfigured()) return [];
      const clauses: string[] = [];
      const params: any[] = [];
      if (input?.statuses && input.statuses.length) {
        params.push(input.statuses);
        clauses.push(`status = any($${params.length})`);
      } else if (input?.status) {
        params.push(input.status);
        clauses.push(`status = $${params.length}`);
      }
      if (input?.ruleKey) {
        params.push(input.ruleKey);
        clauses.push(`rule_key = $${params.length}`);
      }
      if (input?.source) {
        params.push(input.source);
        clauses.push(`source = $${params.length}`);
      }
      if (input?.tag) {
        params.push(input.tag);
        clauses.push(`tag = $${params.length}`);
      }
      if (input?.search && input.search.trim()) {
        params.push(`%${input.search.trim()}%`);
        clauses.push(
          `(tenant_name ilike $${params.length} or room ilike $${params.length} or property_name ilike $${params.length} or contract_no ilike $${params.length})`,
        );
      }
      if (input?.onlyFailed) {
        clauses.push(`status <> 'sent' and attempt_count > 0 and last_error is not null`);
      }
      if (input?.from) {
        params.push(input.from);
        clauses.push(`scheduled_date >= $${params.length}`);
      } else if (!input?.status && !input?.statuses && !input?.onlyFailed) {
        clauses.push(`scheduled_date >= current_date`); // 預設只看未來
      }
      if (input?.to) {
        params.push(input.to);
        clauses.push(`scheduled_date <= $${params.length}`);
      }
      params.push(input?.limit ?? 1000);
      const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
      // 歷史（已發送/抑制/跳過）依事件時間倒序；未來排程依排定日正序
      const orderBy = input?.onlyFailed
        ? "last_attempt_at desc nulls last"
        : input?.status === "sent" || input?.status === "suppressed" || input?.status === "skipped"
          ? "updated_at desc nulls last"
          : "scheduled_date asc, tenant_name asc nulls last";
      return await sbQuery(
        `select ${SCHEDULE_COLS}, to_char(updated_at,'YYYY-MM-DD HH24:MI') as updated_at
         from outreach.schedule ${where} order by ${orderBy} limit $${params.length}`,
        params,
      );
    }),

  /** 統計：在 from/to 區間內，各 rule × status 的數量（看板上方一目瞭然用） */
  scheduleSummary: adminProcedure
    .input(z.object({ from: z.string().optional(), to: z.string().optional() }).optional())
    .query(async ({ input }) => {
      if (!isSupabaseConfigured()) return [];
      const clauses: string[] = [];
      const params: any[] = [];
      if (input?.from) {
        params.push(input.from);
        clauses.push(`scheduled_date >= $${params.length}`);
      }
      if (input?.to) {
        params.push(input.to);
        clauses.push(`scheduled_date <= $${params.length}`);
      }
      const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
      return await sbQuery(
        `select rule_key, status, count(*)::int as n from outreach.schedule ${where} group by rule_key, status`,
        params,
      );
    }),

  /** 編輯單筆：改日期 / 跳過 / 確認 / 取消確認 / 取消 */
  updateScheduleItem: adminProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        action: z.enum(["reschedule", "skip", "confirm", "unconfirm", "cancel"]),
        scheduledDate: z.string().optional(),
        scheduledTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      await guardRentSchedule(input.id);
      switch (input.action) {
        case "reschedule": {
          if (!input.scheduledDate)
            throw new TRPCError({ code: "BAD_REQUEST", message: "缺少 scheduledDate" });
          // 日期＋時刻一起更新 send_at（以台北時間解讀）；未給時刻沿用原 send_at 的時刻
          const t = input.scheduledTime
            ? `$3::time`
            : `coalesce((send_at at time zone 'Asia/Taipei')::time, '09:00'::time)`;
          const params = input.scheduledTime
            ? [input.id, input.scheduledDate, input.scheduledTime]
            : [input.id, input.scheduledDate];
          await sbQuery(
            `update outreach.schedule
                set scheduled_date=$2::date,
                    send_at=(($2::date + ${t})::timestamp at time zone 'Asia/Taipei'),
                    manually_edited=true, updated_at=now()
              where id=$1`,
            params,
          );
          break;
        }
        case "skip":
          await sbQuery(
            `update outreach.schedule set status='skipped', updated_at=now() where id=$1 and status in ('pending','confirmed','skipped')`,
            [input.id],
          );
          break;
        case "confirm":
          await sbQuery(
            `update outreach.schedule set status='confirmed', updated_at=now() where id=$1 and sent_at is null and not (coalesce(vars,'{}'::jsonb) ? '_hub_dispatch_started') and status in ('pending','skipped')`,
            [input.id],
          );
          break;
        case "unconfirm":
          await sbQuery(
            `update outreach.schedule set status='pending', updated_at=now() where id=$1 and status='confirmed'`,
            [input.id],
          );
          break;
        case "cancel":
          await sbQuery(
            `update outreach.schedule set status='cancelled', updated_at=now() where id=$1 and sent_at is null and not (coalesce(vars,'{}'::jsonb) ? '_hub_dispatch_started')`,
            [input.id],
          );
          break;
      }
      return { ok: true };
    }),

  /** 立即送（提早送）：走與 run 端點完全相同的發送 gate */
  sendNow: adminProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ input }) => {
      await guardRentSchedule(input.id);
      return await runOutreach([input.id]);
    }),

  /** 批次：對多筆一次確認 / 跳過（逐筆回報，個別失敗不中斷其餘） */
  updateScheduleItemsBatch: adminProcedure
    .input(
      z.object({
        ids: z.array(z.string().uuid()).min(1).max(500),
        action: z.enum(["confirm", "skip"]),
      }),
    )
    .mutation(async ({ input }) => {
      const results: { id: string; ok: boolean; error?: string }[] = [];
      for (const id of input.ids) {
        try {
          results.push(input.action === "confirm" ? await confirmOne(id) : await skipOne(id));
        } catch (e: any) {
          results.push({ id, ok: false, error: String(e?.message || e) });
        }
      }
      return { results };
    }),

  /** 批次：對多筆一次立即送（逐筆走完整 gate＋測試重導；序列化並小幅節流，避免 LINE rate limit） */
  sendNowBatch: adminProcedure
    .input(z.object({ ids: z.array(z.string().uuid()).min(1).max(200) }))
    .mutation(async ({ input }) => {
      const results: { id: string; ok: boolean; outcome?: string; error?: string }[] = [];
      for (const id of input.ids) {
        try {
          const r = await runOutreach([id]);
          if (r.sent) results.push({ id, ok: true, outcome: "sent" });
          else if (r.suppressed) results.push({ id, ok: true, outcome: "suppressed" });
          else if (r.skipped) results.push({ id, ok: false, outcome: "skipped", error: "狀態非 pending/confirmed，未送" });
          else if (r.failed) results.push({ id, ok: false, outcome: "failed", error: r.errors[0]?.error || "發送失敗" });
          else results.push({ id, ok: false, error: "查無此排程" });
        } catch (e: any) {
          results.push({ id, ok: false, error: String(e?.message || e) });
        }
        await new Promise((res) => setTimeout(res, 120)); // 節流
      }
      return { results };
    }),

  /** 單筆預覽：用實際變數渲染後只送到測試對象（test_redirect_uid）；永不送室友、不改狀態、不經派送 */
  previewScheduleItem: adminProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ input }) => {
      if (!isSupabaseConfigured())
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "SUPABASE_DB_URL 未設定" });
      const redirect =
        (
          await sbQuery<{ u: string | null }>(
            `select nullif(trim(test_redirect_uid),'') as u from outreach.settings where id=1`,
          )
        )[0]?.u || null;
      if (!redirect)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "請先到『篩選設定』填入測試 LINE 對象後再預覽；預覽只會送到測試對象、不會送給室友。",
        });
      const rows = await sbQuery<ScheduleRow & { card_template: any }>(
        `select s.id, s.tenant_uid, s.tenant_name, s.room, s.property_name, s.contract_no,
                to_char(s.contract_end_date,'YYYY-MM-DD') as contract_end_date,
                s.rule_key, to_char(s.scheduled_date,'YYYY-MM-DD') as scheduled_date,
                s.status, s.manually_edited, s.suppressed_reason, s.sent_at, r.card_template, r.label as rule_label
           from outreach.schedule s join outreach.rule r on r.key = s.rule_key
          where s.id = $1`,
        [input.id],
      );
      if (!rows.length) throw new TRPCError({ code: "NOT_FOUND", message: "查無此排程" });
      const row = rows[0];
      const msg = toFlexMessage(
        renderTemplate(row.card_template, computeVars(row)),
        "【預覽】" + (RULE_ALT_TEXT[row.rule_key] || (row as any).rule_label || "一方生活通知"),
      );
      const push = await relayPush(redirect, msg, { record: false });
      if (!push.success)
        throw new TRPCError({ code: "BAD_REQUEST", message: push.error || "預覽發送失敗" });
      return { ok: true, redirectedTo: redirect };
    }),

  /** 發送成效統計：每月各狀態數量 + 失敗比例與示警（以既有欄位彙總，不另建表） */
  getOutreachStats: adminProcedure
    .input(z.object({ months: z.number().int().min(1).max(24).optional() }).optional())
    .query(async ({ input }) => {
      if (!isSupabaseConfigured()) return { buckets: [], threshold: 0.2 };
      const months = input?.months ?? 6;
      const rows = await sbQuery<{
        month: string;
        sent: number;
        suppressed: number;
        skipped: number;
        pending: number;
        confirmed: number;
        failed: number;
      }>(
        `select to_char(date_trunc('month', coalesce(sent_at, last_attempt_at, updated_at)),'YYYY-MM') as month,
                count(*) filter (where status='sent')::int as sent,
                count(*) filter (where status='suppressed')::int as suppressed,
                count(*) filter (where status='skipped')::int as skipped,
                count(*) filter (where status='pending')::int as pending,
                count(*) filter (where status='confirmed')::int as confirmed,
                count(*) filter (where status<>'sent' and attempt_count>0 and last_error is not null)::int as failed
           from outreach.schedule
          where (status in ('sent','suppressed','skipped') or attempt_count > 0)
            and coalesce(sent_at, last_attempt_at, updated_at) >= (date_trunc('month', current_date) - make_interval(months => $1))
          group by 1
          order by 1`,
        [months - 1],
      );
      const threshold = 0.2;
      const buckets = rows.map((r) => {
        const denom = r.sent + r.failed;
        const ratio = denom > 0 ? r.failed / denom : 0;
        return { ...r, ratio: Math.round(ratio * 1000) / 1000, warn: ratio > threshold };
      });
      return { buckets, threshold };
    }),

  /** 手動重算排程（改了規則/篩選後用） */
  recomputeNow: adminProcedure.mutation(async () => {
    if (process.env.BOOKING_RULES_SERVICE_ENABLED === "true") return recomputeBookingSchedule();
    if (!isSupabaseConfigured()) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "SUPABASE_DB_URL 未設定" });
    const rows = await sbQuery<{ n: number }>(
      `select outreach.recompute_schedule() as n`,
    );
    return { inserted: rows[0]?.n ?? 0 };
  }),

  /** 規則清單（含 card_template） */
  listRules: adminProcedure.query(async () => {
    if (!isSupabaseConfigured()) return [];
    return await sbQuery(
      `select key, label, trigger_basis, offset_days, enabled, card_template, sort_order, auto_confirm,
              to_char(send_time,'HH24:MI') as send_time
         from outreach.rule order by sort_order, key`,
    );
  }),

  /** 編輯規則：天數 / 啟用停用 / 卡片 JSON / 標籤 */
  updateRule: adminProcedure
    .input(
      z.object({
        key: z.string(),
        label: z.string().optional(),
        offsetDays: z.number().int().optional(),
        enabled: z.boolean().optional(),
        autoConfirm: z.boolean().optional(),
        sendTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
        cardTemplate: z.any().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const sets: string[] = [];
      const params: any[] = [input.key];
      if (input.label !== undefined) {
        params.push(input.label);
        sets.push(`label=$${params.length}`);
      }
      if (input.offsetDays !== undefined) {
        params.push(input.offsetDays);
        sets.push(`offset_days=$${params.length}`);
      }
      if (input.enabled !== undefined) {
        params.push(input.enabled);
        sets.push(`enabled=$${params.length}`);
      }
      if (input.autoConfirm !== undefined) {
        params.push(input.autoConfirm);
        sets.push(`auto_confirm=$${params.length}`);
      }
      if (input.sendTime !== undefined) {
        params.push(input.sendTime);
        sets.push(`send_time=$${params.length}::time`);
      }
      if (input.cardTemplate !== undefined) {
        if (typeof input.cardTemplate !== "object" || input.cardTemplate === null)
          throw new TRPCError({ code: "BAD_REQUEST", message: "card_template 必須是 JSON 物件" });
        params.push(JSON.stringify(input.cardTemplate));
        sets.push(`card_template=$${params.length}::jsonb`);
      }
      if (!sets.length) return { ok: true, confirmedNow: 0 };
      sets.push(`updated_at=now()`);
      await sbQuery(`update outreach.rule set ${sets.join(", ")} where key=$1`, params);
      // 開啟自動確認：把該規則現有「未來、待確認」排程一併轉已確認（已逾期者不動，避免突然補發舊卡）
      let confirmedNow = 0;
      if (input.autoConfirm === true) {
        const conf = await sbQuery<{ id: string }>(
          `update outreach.schedule set status='confirmed', updated_at=now()
            where rule_key=$1 and status='pending' and send_at > now() returning id`,
          [input.key],
        );
        confirmedNow = conf.length;
      }
      return { ok: true, confirmedNow };
    }),

  /** 未綁 UID 主客清單：有效合約但鏡像無 line_uid（可篩 N 天內到期，供人工聯繫到期詢問對象） */
  listUnboundTenants: adminProcedure
    .input(z.object({ expiringWithinDays: z.number().int().min(1).max(365).optional() }).optional())
    .query(async ({ input }) => {
      if (!isSupabaseConfigured()) return [];
      // 套用與排程相同的篩選：只留 include set（預設 總公司），排除 exclude set（預設 靠行）
      const setRows = await sbQuery<{ inc: string[] | null; exc: string[] | null }>(
        `select include_ownership_regions as inc, exclude_hq_categories as exc from outreach.settings where id=1`,
      );
      const inc = setRows[0]?.inc?.length ? setRows[0].inc : ["總公司"];
      const exc = setRows[0]?.exc?.length ? setRows[0].exc : ["靠行"];
      const params: any[] = [inc, exc];
      let having = "";
      if (input?.expiringWithinDays) {
        params.push(input.expiringWithinDays);
        having = `having max(tc.end_date) between current_date and current_date + make_interval(days => $${params.length})`;
      }
      return await sbQuery(
        `select t.primary_name as tenant_name, t.primary_phone as phone,
                p.short_name as property_name, coalesce(u.unit_no, u.room_code) as room,
                to_char(max(tc.end_date),'YYYY-MM-DD') as contract_end_date
           from contract.tenants t
           join contract.tenant_contract_parties tcp on tcp.tenant_id = t.id
           join contract.tenant_contracts tc on tc.id = tcp.tenant_contract_id
                and tc.status = 'active' and tc.deleted_at is null
           join property.properties p on p.id = tc.property_id
           left join property.units u on u.id = tc.unit_id
          where (t.line_uid is null or t.line_uid = '')
            and p.ownership_region = any($1)
            and (p.hq_internal_category is null or not (p.hq_internal_category = any($2)))
          group by t.id, t.primary_name, t.primary_phone, p.short_name, coalesce(u.unit_no, u.room_code)
          ${having}
          order by max(tc.end_date) asc nulls last
          limit 2000`,
        params,
      );
    }),

  /** 取得設定（篩選集合 + 派送設定；run_secret 不回傳明文，只回是否已設定） */
  getSettings: adminProcedure.query(async () => {
    if (!isSupabaseConfigured()) return null;
    const rows = await sbQuery(
      `select include_ownership_regions, exclude_hq_categories, run_endpoint_url,
              (run_secret is not null and run_secret <> '') as run_secret_set,
              test_redirect_uid, feedback_survey, notify_uids
         from outreach.settings where id=1`,
    );
    return rows[0] ?? null;
  }),

  /** 更新設定（篩選集合 + Zeabur run 端點 URL / 共享密鑰） */
  updateSettings: adminProcedure
    .input(
      z.object({
        includeOwnershipRegions: z.array(z.string()).optional(),
        excludeHqCategories: z.array(z.string()).optional(),
        runEndpointUrl: z.string().optional(),
        runSecret: z.string().optional(),
        testRedirectUid: z.string().optional(),
        notifyUids: z.string().optional(),
        feedbackSurvey: z.any().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const sets: string[] = [];
      const params: any[] = [];
      // 測試模式重導：空字串 = 清除（關閉測試模式）；有值 = 開啟並重導到該 uid
      if (input.testRedirectUid !== undefined) {
        params.push(input.testRedirectUid.trim() === "" ? null : input.testRedirectUid.trim());
        sets.push(`test_redirect_uid=$${params.length}`);
      }
      // 防呆：空陣列視為「不變更」，避免表單在未載入時誤把篩選集合清空（清空 include 會導致 recompute 算不出任何排程）
      if (input.includeOwnershipRegions !== undefined && input.includeOwnershipRegions.length > 0) {
        params.push(input.includeOwnershipRegions);
        sets.push(`include_ownership_regions=$${params.length}`);
      }
      if (input.excludeHqCategories !== undefined && input.excludeHqCategories.length > 0) {
        params.push(input.excludeHqCategories);
        sets.push(`exclude_hq_categories=$${params.length}`);
      }
      // 防呆：空字串視為「不變更」，避免表單在未載入時誤把 URL 清空
      if (input.runEndpointUrl !== undefined && input.runEndpointUrl.trim() !== "") {
        params.push(input.runEndpointUrl.trim());
        sets.push(`run_endpoint_url=$${params.length}`);
      }
      if (input.runSecret !== undefined && input.runSecret !== "") {
        params.push(input.runSecret);
        sets.push(`run_secret=$${params.length}`);
      }
      // 通知名單：允許空字串（＝清空名單，不通知任何人）
      if (input.notifyUids !== undefined) {
        params.push(input.notifyUids.trim());
        sets.push(`notify_uids=$${params.length}`);
      }
      // 問卷內容：必須是 JSON 物件
      if (input.feedbackSurvey !== undefined) {
        if (typeof input.feedbackSurvey !== "object" || input.feedbackSurvey === null)
          throw new TRPCError({ code: "BAD_REQUEST", message: "feedback_survey 必須是 JSON 物件" });
        params.push(JSON.stringify(input.feedbackSurvey));
        sets.push(`feedback_survey=$${params.length}::jsonb`);
      }
      if (!sets.length) return { ok: true };
      sets.push(`updated_at=now()`);
      await sbQuery(`update outreach.settings set ${sets.join(", ")} where id=1`, params);
      return { ok: true };
    }),

  // 合約到期但沒預約續約/退租 → 篩名單 + 一鍵發提醒給主管
  scanRenewalDue: adminProcedure
    .input(z.object({ thresholdDays: z.number().int().min(-365).max(365).default(30) }))
    .query(async ({ input }) => ({ thresholdDays: input.thresholdDays, ...(await scanRenewalDueList(input.thresholdDays)) })),

  sendRenewalDueReminder: adminProcedure
    .input(z.object({ supervisorUid: z.string().min(1), thresholdDays: z.number().int().min(-365).max(365).default(30) }))
    .mutation(async ({ input }) => {
      const { list } = await scanRenewalDueList(input.thresholdDays);
      if (!list.length) return { ok: true, count: 0, sent: false };
      const shown = list.slice(0, 50);
      const lines = shown.map((r: any) =>
        `• ${r.end_date}(剩${r.days_left}天) ${r.primary_name || "?"}｜${[r.property, r.room].filter(Boolean).join(" ")}｜${r.primary_phone || "無電話"}｜${r.region || "?"}${r.internal_cat ? "/" + r.internal_cat : ""}`,
      );
      const more = list.length > shown.length ? `\n…還有 ${list.length - shown.length} 位，請看後台。` : "";
      const text = `⏰ 合約到期未預約提醒（${input.thresholdDays} 天內、未預約續約/退租，共 ${list.length} 位）\n\n${lines.join("\n")}${more}\n\n請盡快聯繫安排續約/退租。`;
      const r = await relayPush(input.supervisorUid.trim(), { type: "text", text }, { record: false });
      return { ok: r.success, count: list.length, sent: r.success, error: r.error };
    }),
});
