import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { readPhoneAllowlist, type PhoneServerConfig } from "./config";

/** Local policy only: never reload credentials, log file contents or retain a stale grant. */
export function reloadPhoneAllowlist(config: PhoneServerConfig, envPath: string): void {
  let value: string | undefined;
  try { value = parseEnv(readFileSync(envPath, "utf8")).TWILIO_ALLOWED_NUMBERS; }
  catch { /* Missing/unreadable configuration must close permission to new calls. */ }
  const { allowedNumbers, valid } = readPhoneAllowlist(value);
  config.allowedNumbers = valid ? allowedNumbers : [];
  config.missing = config.missing.filter((field) => field !== "TWILIO_ALLOWED_NUMBERS");
  if (!valid) config.missing.push("TWILIO_ALLOWED_NUMBERS");
}
