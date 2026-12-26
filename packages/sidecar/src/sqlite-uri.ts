import { resolve } from "node:path";

/**
 * `mode=rw` opens the file read-write but won't create it if missing. Built by hand because
 * pathToFileURL puts a UNC server in the URI authority, which SQLite rejects.
 */
export function existingDatabaseUri(path: string, mode: "ro" | "rw"): string {
  const absolute = resolve(path);
  const slashed = process.platform === "win32" ? absolute.replaceAll("\\", "/") : absolute;
  const encoded = slashed.split("/").map(encodeURIComponent).join("/");
  return `file://${encoded.startsWith("/") ? "" : "/"}${encoded}?mode=${mode}`;
}
