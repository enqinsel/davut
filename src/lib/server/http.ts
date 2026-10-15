export class RequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function jsonResponse(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export function errorResponse(error: RequestError): Response {
  return jsonResponse({ error: error.message, code: error.code }, error.status);
}

/** Local-only protection against cross-origin requests and DNS rebinding. */
export function assertLocalRequest(request: Request, requireOrigin = true): void {
  const host = request.headers.get("host") ?? "";
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)) {
    throw new RequestError(403, "LOCAL_ONLY", "Davut yalnızca bu bilgisayarda kullanılabilir. http://127.0.0.1:3000 adresini açın.");
  }
  let expectedOrigin: string;
  try {
    const target = new URL(request.url);
    const headerUrl = new URL(`${target.protocol}//${host}`);
    if (
      !["http:", "https:"].includes(target.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)
    ) throw new Error("invalid host");
    // Next can normalize request.url to its listening hostname. The allowlisted
    // Host header retains the browser's actual authority, including its port.
    // Never trust Forwarded or X-Forwarded-Host for this local-only application.
    expectedOrigin = headerUrl.origin;
  } catch {
    throw new RequestError(403, "LOCAL_ONLY", "Bu paneli localhost adresinden açın.");
  }

  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && !["same-origin", "none"].includes(fetchSite)) {
    throw new RequestError(403, "ORIGIN_REJECTED", "Görüşmeye başlamadan önce Davut’u doğrudan localhost adresinden açın.");
  }
  const origin = request.headers.get("origin");
  if (origin !== null || requireOrigin) {
    if (origin !== expectedOrigin) {
      throw new RequestError(403, "ORIGIN_REJECTED", "Bu istek aynı localhost panelinden gönderilmelidir.");
    }
  }
}

/** Read a bounded stream even when Content-Length is absent or misleading. */
export async function readJsonBody(request: Request, limit = 65_536): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new RequestError(415, "JSON_REQUIRED", "Görüşme isteği application/json biçiminde gönderilmelidir.");
  }
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > limit)) {
    throw new RequestError(413, "REQUEST_TOO_LARGE", "Görüşme isteğinin boyutu izin verilen sınırı aşıyor.");
  }
  if (!request.body) throw new RequestError(400, "INVALID_JSON", "İstek gövdesi JSON biçiminde olmalıdır.");

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new RequestError(408, "REQUEST_TIMEOUT", "Görüşme isteği zaman aşımına uğradı. Lütfen yeniden deneyin."));
      void reader.cancel().catch(() => undefined);
    }, 10_000);
  });
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), timeout]);
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => undefined);
        throw new RequestError(413, "REQUEST_TOO_LARGE", "Görüşme isteğinin boyutu izin verilen sınırı aşıyor.");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, "INVALID_JSON", "Görüşme isteğinin JSON biçimi geçersiz.");
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}
