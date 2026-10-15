import { request } from "node:http";
import { lstat } from "node:fs/promises";
import { phoneSocketDirectory, phoneSocketPath } from "../src/lib/phone/socket-path";
import { DIAGNOSTIC_POINTS, DIAGNOSTIC_METRICS, DIAGNOSTIC_COUNTERS } from "../src/lib/phone/diagnostics";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function numbers(value: unknown, keys: readonly string[]): Record<string, number> {
  if (!record(value)) return {};
  return Object.fromEntries(keys.flatMap((key) => typeof value[key] === "number" && Number.isFinite(value[key]) ? [[key, value[key]]] : []));
}

async function main() {
  // This command does not load .env.local or access any provider. It cannot dial.
  const directory = await lstat(phoneSocketDirectory());
  const socket = await lstat(phoneSocketPath());
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0 || !socket.isSocket() || socket.uid !== process.getuid?.() || (socket.mode & 0o077) !== 0) throw new Error("Unsafe socket");
  const value = await new Promise<unknown>((resolve, reject) => {
    const req = request({ socketPath: phoneSocketPath(), path: "/diagnostics", method: "GET" }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error("Diagnostics unavailable")); return; }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 32_768) { req.destroy(new Error("Oversized response")); return; }
        chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { reject(new Error("Invalid response")); }
      });
    });
    req.setTimeout(3_000, () => req.destroy(new Error("Timeout")));
    req.on("error", reject);
    req.end();
  });
  if (!record(value) || typeof value.enabled !== "boolean") throw new Error("Invalid diagnostics");
  // Never echo arbitrary response fields, strings, provider IDs or error bodies.
  if (!value.enabled) { console.log("Telefon tanılaması kapalı. Açmak için README'deki geçici tanılama adımlarını izleyin."); return; }
  if (!record(value.report)) { console.log("Tanılama açık; henüz ölçülmüş bir görüşme yok."); return; }
  const report = value.report;
  const metrics: Record<string, Record<string, number>> = {};
  if (record(report.metrics)) {
    for (const key of DIAGNOSTIC_METRICS) {
      if (record(report.metrics[key])) metrics[key] = numbers(report.metrics[key], ["count", "min", "max", "mean", "p95", "sampleCount"]);
    }
  }
  console.log(JSON.stringify({
    ...numbers(report, ["version", "finished", "elapsedMs", "pendingMarks"]),
    points: numbers(report.points, DIAGNOSTIC_POINTS), metrics,
    counters: numbers(report.counters, DIAGNOSTIC_COUNTERS),
  }, null, 2));
}

void main().catch(() => {
  console.error("Tanılama okunamadı. Güncel telefon sunucusunun çalıştığını ve yerel soket izinlerini kontrol edin. Sunucuyu yalnızca görüşme yokken yeniden başlatın.");
  process.exitCode = 1;
});
