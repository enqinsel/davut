/** Only app-authored messages may pass through to the interface unchanged. */
export class UserFacingError extends Error {}

function diagnosticCode(value: unknown): string | null {
  // Keep short protocol identifiers, never arbitrary upstream text or payloads.
  return typeof value === "string" && /^[a-z][a-z_]{1,63}$/i.test(value) ? value : null;
}

export function localErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof UserFacingError) return error.message;
  const name = error instanceof Error ? diagnosticCode(error.name) : null;
  if (name === "AbortError") return "İşlem iptal edildi.";
  if (name === "NotSupportedError") return "Tarayıcı bu ses bağlantısı özelliğini desteklemiyor. Güncel Chrome, Edge veya Safari ile yeniden deneyin.";
  if (name === "InvalidStateError") return "Ses bağlantısı bu işlem için hazır değil. Görüşmeyi yeniden başlatın.";
  if (name === "NetworkError" || name === "TypeError") return "Ses bağlantısı kurulamadı. Ağ bağlantısını, yerel sunucuyu ve tarayıcının ses desteğini kontrol edin.";
  return `${fallback}${name && name !== "Error" ? ` (Hata türü: ${name})` : ""}`;
}

const LIVE_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  invalid_api_key: "OpenAI, API anahtarını kabul etmedi. Yerel sunucudaki API anahtarı ayarını kontrol edin.",
  authentication_error: "OpenAI kimlik doğrulaması başarısız oldu. Yerel sunucudaki API anahtarı ayarını kontrol edin.",
  permission_denied: "OpenAI projesinin bu işlem için yetkisi yok. Proje ve model erişim izinlerini kontrol edin.",
  model_not_found: "GPT-Live modeline erişilemedi. OpenAI projenizin gpt-live-1 erişimini kontrol edin.",
  rate_limit_exceeded: "OpenAI istek sınırına ulaşıldı. Bir süre bekleyip yeniden deneyin.",
  insufficient_quota: "OpenAI kullanım kotası yetersiz. Projenin kullanım ve faturalandırma ayarlarını kontrol edin.",
  context_length_exceeded: "Görüşme bağlamı hizmet sınırını aşıyor. Talimatı kısaltın veya yeni bir görüşme başlatın.",
  invalid_request_error: "GPT-Live isteği kabul etmedi. Gönderdiğiniz talimatı ve görüşme durumunu kontrol edin.",
  invalid_value: "Gönderilen değer GPT-Live tarafından kabul edilmedi. Talimatı ve görüşme ayarlarını kontrol edin.",
  session_not_ready: "Canlı görüşme henüz hazır değil. Başlangıç onayını bekleyin.",
  session_closed: "Canlı görüşme sona erdi. Devam etmek için yeni bir görüşme başlatın.",
  server_error: "GPT-Live hizmetinde bir sorun oluştu. Bağlantı durumunu kontrol edin.",
};

/** Translate service errors by stable code; raw messages can contain private context. */
export function liveServiceErrorMessage(error: Record<string, unknown>): string {
  const code = diagnosticCode(error.code) ?? diagnosticCode(error.type);
  const message = (code ? LIVE_ERROR_MESSAGES[code] : null) ?? "GPT-Live hizmeti bir hata bildirdi. Bağlantı durumunu ve gönderdiğiniz talimatı kontrol edin.";
  return `${message}${code ? ` (Hata kodu: ${code})` : ""}`;
}
