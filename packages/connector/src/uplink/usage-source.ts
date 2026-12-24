import { timingSafeEqual } from "node:crypto";
import { request, type IncomingHttpHeaders } from "node:http";
import type { readPrivateClientKey } from "../model-gateway/client-key.ts";

const USAGE_REQUEST_DEADLINE_MS = 10_000;

const idPattern = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|[\da-f]{32}|[0-7][0-9a-hjkmnp-tv-z]{25}|(?:^|[^a-z\d])(?:(?:acct|account|org|user|wrkspc)_[a-z\d]+|sk[-][a-z\d_-]+)/i;

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function usageDisplayLabel(
  label: unknown, identities: readonly unknown[], secrets: readonly (string | undefined)[],
): string | null {
  if (typeof label !== "string" || label.length === 0 || label.length > 160 || [...label].length > 80
    || label !== label.trim() || /[@\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(label)
    || /^\d+$/u.test(label) || idPattern.test(label)
    || secrets.some((secret) => secret !== undefined && label.includes(secret))) return null;
  const lower = label.toLowerCase();
  return identities.some((identity) => typeof identity === "string" && identity.trim() !== ""
    && lower.includes(identity.trim().toLowerCase())) ? null : label;
}

export function sortByDisplayLabel(accounts: { displayLabel: string | null }[]): void {
  accounts.sort((left, right) => {
    if (left.displayLabel === right.displayLabel) return 0;
    if (left.displayLabel === null) return 1;
    if (right.displayLabel === null) return -1;
    return left.displayLabel < right.displayLabel ? -1 : 1;
  });
}

export async function openUsageFile(path: string, signal: AbortSignal, readKey: typeof readPrivateClientKey) {
  const opened = await readKey(path, signal);
  if (signal.aborted || opened.kind !== "read") return undefined;
  const textBytes = Buffer.from(opened.key);
  let refused = false;
  const isCurrent = async (checkSignal: AbortSignal): Promise<boolean> => {
    if (refused || checkSignal.aborted) return false;
    try {
      const current = await readKey(path, checkSignal);
      if (!checkSignal.aborted && current.kind === "read" && current.identity === opened.identity) {
        const currentBytes = Buffer.from(current.key);
        if (textBytes.length === currentBytes.length && timingSafeEqual(textBytes, currentBytes)) return true;
      }
    } catch {
      // The publisher also calls this after read(), so a recovered file must still refuse this poll.
    }
    refused = true;
    return false;
  };
  return {
    text: opened.key,
    identity: opened.identity,
    isCurrent,
    /** Like isCurrent, and an aborted check refuses the file for the rest of the poll too. */
    async requireCurrent(checkSignal: AbortSignal): Promise<boolean> {
      if (await isCurrent(checkSignal)) return true;
      refused = true;
      return false;
    },
  };
}

export async function withUsageDeadline<Result>(
  signal: AbortSignal, work: (limit: AbortSignal) => Promise<Result>,
): Promise<Result> {
  const deadline = new AbortController();
  const timeout = setTimeout(() => deadline.abort(), USAGE_REQUEST_DEADLINE_MS);
  try {
    return await work(AbortSignal.any([deadline.signal, signal]));
  } finally {
    clearTimeout(timeout);
  }
}

type UsageReply = Readonly<{ status: number | undefined; headers: IncomingHttpHeaders }> & (
  | Readonly<{ ok: true; body: unknown }>
  | Readonly<{ ok: false; reason: "read-failed" | "too-large" | "invalid-inventory"; code?: string | undefined }>
);

type UsageRequest = Readonly<{
  port: number; path: string; headers: Record<string, string>; body?: string; maxBytes: number; signal: AbortSignal;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  /** The `error.code` values to keep from a refusal; nothing else of its body is kept. */
  errorCodes?: readonly string[];
}>;

const MAX_ERROR_BYTES = 4096;

function errorCode(body: Buffer, codes: readonly string[]): string | undefined {
  try {
    const code = record(record(JSON.parse(body.toString("utf8")) as unknown)?.error)?.code;
    return typeof code === "string" && codes.includes(code) ? code : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** One loopback request. Only a complete 200 reply holding UTF-8 JSON is `ok`; redirects are not followed. */
export async function requestUsageJson({ port, path, headers, body, maxBytes, signal, method, errorCodes }: UsageRequest): Promise<UsageReply> {
  return await new Promise<UsageReply>((resolve) => {
    const outgoing = request({
      host: "127.0.0.1", port, path, method: method ?? (body === undefined ? "GET" : "POST"), agent: false, signal,
      headers: { "accept-encoding": "identity", ...headers },
    }, (response) => {
      const head = { status: response.statusCode, headers: response.headers };
      const fail = (reason: "read-failed" | "too-large" | "invalid-inventory") => {
        resolve({ ...head, ok: false, reason });
        response.destroy();
      };
      response.on("error", () => fail("read-failed"));
      if (response.statusCode !== 200 && errorCodes !== undefined) {
        const parts: Buffer[] = [];
        let length = 0;
        response.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > MAX_ERROR_BYTES) fail("read-failed");
          else parts.push(chunk);
        });
        response.once("end", () => resolve({ ...head, ok: false, reason: "read-failed", code: errorCode(Buffer.concat(parts), errorCodes) }));
        return;
      }
      if (response.statusCode !== 200 || (response.headers["content-encoding"] ?? "identity") !== "identity") {
        return fail("read-failed");
      }
      if (Number(response.headers["content-length"]) > maxBytes) return fail("too-large");
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) fail("too-large");
        else chunks.push(chunk);
      });
      response.once("end", () => {
        try {
          const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size));
          resolve({ ...head, ok: true, body: JSON.parse(raw) as unknown });
        } catch {
          resolve({ ...head, ok: false, reason: "invalid-inventory" });
        }
      });
    });
    outgoing.on("error", () => resolve({ status: undefined, headers: {}, ok: false, reason: "read-failed" }));
    outgoing.end(body);
  });
}
