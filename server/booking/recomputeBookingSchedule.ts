import { createConnection } from "node:net";

const scheduleSocket = "/run/booking-schedule/operations.sock";

export function recomputeBookingSchedule(socketPath = scheduleSocket): Promise<{ inserted: number }> {
  return new Promise((resolve, reject) => {
    const client = createConnection(socketPath);
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => client.destroy(new Error("Booking 排程重算逾時")), 150_000);
    client.once("connect", () => client.write("recompute\n"));
    client.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 4096) client.destroy(new Error("Booking 排程回應過長"));
      else chunks.push(chunk);
    });
    client.once("error", reject);
    client.once("close", () => clearTimeout(timer));
    client.once("end", () => {
      try {
        const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!Number.isSafeInteger(result?.inserted) || result.inserted < 0) {
          throw new Error("無法確認 Booking 新增排程筆數");
        }
        resolve({ inserted: result.inserted });
      } catch (error) {
        reject(error);
      }
    });
  });
}
