import { readPhoneConfig } from "../src/lib/phone/config";
import { startPhoneServers } from "../src/lib/phone/http-server";
import { resolve } from "node:path";
import { reloadPhoneAllowlist } from "../src/lib/phone/allowlist-reload";

async function main() {
  // Node loads .env.local; never print its values or pass them to browser code.
  const config = readPhoneConfig(process.env);
  const envPath = resolve(".env.local");
  const refreshAllowlist = () => reloadPhoneAllowlist(config, envPath);
  refreshAllowlist();
  const diagnostics = process.env.DAVUT_PHONE_DIAGNOSTICS === "1";
  const servers = await startPhoneServers(config, { diagnostics, refreshAllowlist });
  console.log("Davut telefon sunucusu: http://127.0.0.1:8787 (yalnızca Twilio bildirimleri ve ses akışı).");
  console.log(config.missing.length ? `Telefon araması kapalı. Eksik/geçersiz ayarlar: ${config.missing.join(", ")}.` : "Telefon yapılandırması hazır. Gerçek arama yalnızca panelde açık onayla başlar.");
  if (diagnostics) console.log("İçeriksiz telefon tanılaması açık. Sayısal özeti okumak için: npm run phone:diagnostics");
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await servers.manager.shutdown();
    await servers.recordings?.shutdown?.();
    servers.websocket.clients.forEach((socket) => socket.terminate());
    servers.websocket.close();
    servers.media.closeAllConnections();
    servers.control.closeAllConnections();
    servers.media.close();
    servers.control.close();
  };
  process.once("SIGINT", () => { void shutdown(); });
  process.once("SIGTERM", () => { void shutdown(); });
}
main().catch(() => {
  console.error("Telefon sunucusu başlatılamadı. 8787 portunu, çalışan başka telefon sunucusunu ve yerel soket izinlerini kontrol edin. Gizli ayarlar yazdırılmadı.");
  process.exitCode = 1;
});
