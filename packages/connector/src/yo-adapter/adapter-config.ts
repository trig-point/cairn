import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";

import { LOOPBACK, YO_PORT, RESPONSE_DEADLINES, STOP_MILLISECONDS } from "./adapter.ts";
import { REQUEST_LIMITS } from "./request-policy.ts";
import { RESPONSE_LIMITS } from "./response-policy.ts";
import { YO_SECRET_MILLISECONDS } from "./yo-credential.ts";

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

export function readAdapterConfig(filename: string, uid: number) {
  const settings = parseSettings(readPrivateBytes(filename, uid));
  const { listenPort, tokenSha256, ...profile } = settings;
  const allowed = {
    yoOrigin: `http://${LOOPBACK}:${YO_PORT}`,
    requestHeaderBytes: REQUEST_LIMITS.headerBytes, requestHeaderFields: REQUEST_LIMITS.headerFields,
    requestHeaderMilliseconds: REQUEST_LIMITS.headerMilliseconds, requestBodyMilliseconds: REQUEST_LIMITS.bodyMilliseconds,
    requestBodyBytes: REQUEST_LIMITS.bodyBytes, maxUnauthenticated: REQUEST_LIMITS.unauthenticated, maxActive: REQUEST_LIMITS.active,
    responseHeaderBytes: RESPONSE_LIMITS.headerBytes, responseHeaderFields: RESPONSE_LIMITS.headerFields,
    responseBytes: RESPONSE_LIMITS.totalBytes, eventBytes: RESPONSE_LIMITS.eventBytes,
    responseHeaderMilliseconds: RESPONSE_DEADLINES.headerMilliseconds, responseIdleMilliseconds: RESPONSE_DEADLINES.idleMilliseconds,
    absoluteMilliseconds: RESPONSE_DEADLINES.absoluteMilliseconds, secretMilliseconds: YO_SECRET_MILLISECONDS, stopMilliseconds: STOP_MILLISECONDS,
  };
  const fields = Object.entries(allowed);
  const port = listenPort as number;
  if (!(Number.isInteger(port) && port > 0 && port <= 65_535 && port !== YO_PORT)) refuse("listenPort is not a usable port");
  if (typeof tokenSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(tokenSha256)) refuse("tokenSha256 is not a SHA-256 digest");
  const differs = fields.find(([key, value]) => profile[key] !== value);
  if (differs) refuse(`${differs[0]} differs from this release`);
  if (Object.keys(profile).length !== fields.length) refuse("has an unknown field");
  return { listenPort: port, tokenSha256: Buffer.from(tokenSha256 as string, "hex") };
}
