import { createHash } from "node:crypto";
import { join } from "node:path";

/** A private OS socket, never reachable through the public media listener. */
export function phoneSocketDirectory(projectRoot = process.cwd()): string {
  const project = createHash("sha256").update(projectRoot).digest("hex").slice(0, 12);
  return `/tmp/davut-${process.getuid?.() ?? "local"}-${project}`;
}
export function phoneSocketPath(projectRoot = process.cwd()): string {
  return join(phoneSocketDirectory(projectRoot), "control.sock");
}
