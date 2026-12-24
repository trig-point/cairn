import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";

import { LOOPBACK, YO_PORT, RESPONSE_DEADLINES, STOP_MILLISECONDS } from "./adapter.ts";
import { REQUEST_LIMITS } from "./request-policy.ts";
import { RESPONSE_LIMITS } from "./response-policy.ts";
import { YO_SECRET_MILLISECONDS } from "./yo-credential.ts";

const CONFIG_BYTES = 4_096;

export function readAdapterConfig(filename: string, uid: number) {
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const bytes = Buffer.alloc(CONFIG_BYTES + 1);
  let length = 0;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600 && (stat.mode & 0o7777) !== 0o400) {
      throw new Error("invalid adapter config");
    }
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
  } finally {
    closeSync(fd);
  }
  if (length > CONFIG_BYTES) throw new Error("invalid adapter config");
  const settings = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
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
  if (!(Number.isInteger(listenPort) && listenPort > 0 && listenPort <= 65_535 && listenPort !== YO_PORT) ||
      typeof tokenSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(tokenSha256) ||
      Object.keys(profile).length !== fields.length || fields.some(([key, value]) => profile[key] !== value)) {
    throw new Error("invalid adapter config");
  }
  return { listenPort: listenPort as number, tokenSha256: Buffer.from(tokenSha256, "hex") };
}
