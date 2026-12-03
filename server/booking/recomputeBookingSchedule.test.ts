import assert from "node:assert/strict";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recomputeBookingSchedule } from "./recomputeBookingSchedule";

for (const inserted of [0, 3, -1]) {
  test("重算透過專用 socket 取得新增筆數 " + inserted, async () => {
    const path = process.platform === "win32"
      ? "\\\\.\\pipe\\booking-" + randomUUID()
      : join(tmpdir(), "booking-" + randomUUID() + ".sock");
    const server = createServer(client => client.once("data", data => {
      assert.equal(data.toString(), "recompute\n");
      client.end(JSON.stringify({ inserted }));
    }));
    await new Promise<void>(resolve => server.listen(path, resolve));
    try {
      if (inserted < 0) await assert.rejects(recomputeBookingSchedule(path), /新增排程筆數/);
      else assert.deepEqual(await recomputeBookingSchedule(path), { inserted });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}
