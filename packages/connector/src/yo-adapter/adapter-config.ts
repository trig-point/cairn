import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";

import { YO_PORT } from "./adapter.ts";

const CONFIG_BYTES = 4_096;

/** Names the check that failed; a value from the file never goes into the message. */
export class AdapterConfigError extends Error {}

const refuse = (check: string): never => { throw new AdapterConfigError(`adapter.json ${check}`); };

function openPrivate(filename: string) {
  try { return openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return refuse(code === "ENOENT" ? "is missing" : code === "ELOOP" ? "is a link" : "cannot be opened");
  }
}

function readPrivateBytes(filename: string, uid: number) {
  const fd = openPrivate(filename);
  const bytes = Buffer.alloc(CONFIG_BYTES + 1);
  let length = 0;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) refuse("is not a regular file");
    if (stat.uid !== uid) refuse("is owned by another user");
    if ((stat.mode & 0o7777) !== 0o600 && (stat.mode & 0o7777) !== 0o400) refuse("must have mode 600 or 400");
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
  } finally {
    closeSync(fd);
  }
  if (length > CONFIG_BYTES) refuse("is too large");
  return bytes.subarray(0, length);
}

function parseSettings(bytes: Buffer): Record<string, unknown> {
  let settings: unknown;
  // The parser's own message quotes the file, so it is not passed on.
  try { settings = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { return refuse("is not valid JSON"); }
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return refuse("is not a JSON object");
  return settings as Record<string, unknown>;
}

// Older profiles repeat the program's limits. The program owns them now, so their values are never read.
const RETIRED_FIELDS: ReadonlySet<string> = new Set([
  "yoOrigin", "requestHeaderBytes", "requestHeaderFields", "requestHeaderMilliseconds", "requestBodyMilliseconds",
  "requestBodyBytes", "maxUnauthenticated", "maxActive", "responseHeaderBytes", "responseHeaderFields", "responseBytes",
  "eventBytes", "responseHeaderMilliseconds", "responseIdleMilliseconds", "absoluteMilliseconds", "secretMilliseconds",
  "stopMilliseconds",
]);

export function readAdapterConfig(filename: string, uid: number) {
  const settings = parseSettings(readPrivateBytes(filename, uid));
  const { listenPort, tokenSha256, ...rest } = settings;
  const port = listenPort as number;
  if (!(Number.isInteger(port) && port > 0 && port <= 65_535 && port !== YO_PORT)) refuse("listenPort is not a usable port");
  if (typeof tokenSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(tokenSha256)) refuse("tokenSha256 is not a SHA-256 digest");
  if (Object.keys(rest).some((key) => !RETIRED_FIELDS.has(key))) refuse("has an unknown field");
  return { listenPort: port, tokenSha256: Buffer.from(tokenSha256 as string, "hex") };
}
