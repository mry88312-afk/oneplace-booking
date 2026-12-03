import assert from "node:assert/strict";
import test from "node:test";
import { recomputeBookingSchedule } from "./recomputeBookingSchedule";

test("後台重算沿用新增筆數，身分憑證只送到指定排程服務", async (t) => {
  const target = "https://booking-recompute-522022301929.asia-east1.run.app";
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    requests.push(url.href);
    assert.equal(init?.redirect, "error");
    if (url.hostname === "metadata.google.internal") {
      assert.equal(url.searchParams.get("audience"), target);
      return new Response("fixture", { headers: { "Metadata-Flavor": "Google" } });
    }
    assert.equal(url.href, target + "/v1/schedule/recompute");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture");
    return Response.json({ inserted: 3 });
  });
  assert.deepEqual(await recomputeBookingSchedule(), { inserted: 3 });
  assert.equal(requests.length, 2);
});

test("服務無法確認新增筆數時回報失敗", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: URL | string) =>
    new URL(input).hostname === "metadata.google.internal"
      ? new Response("fixture", { headers: { "Metadata-Flavor": "Google" } })
      : Response.json({ inserted: -1 }));
  await assert.rejects(recomputeBookingSchedule(), /新增排程筆數/);
});
