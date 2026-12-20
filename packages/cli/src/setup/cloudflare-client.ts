import { getSystemErrorMap } from "node:util";
import { ConfigPublicationError } from "@cairn/contract/config-writer";
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";
import { inspectNativeFile, isPrivateNativeReading, nativeHandleIdentity } from "@cairn/host-service";
import { SYSTEM_TOOL_CLOCK, type ToolClock } from "../herdr-signing/mac-tools.ts";
import { SETUP_CLOUDFLARE_API } from "@cairn/contract/config";
import { OutsideCommandFailure, runOutsideCommand, withOutsideCommands } from "../outside-command.ts";

export type CloudflareFailure = "authentication" | "missing" | "conflict" | "plan-required" | "unknown";
export class CloudflareError extends Error {
  readonly kind: CloudflareFailure;
  readonly status: number;
  readonly codes: readonly number[];
  readonly rejected: boolean;
  constructor(kind: CloudflareFailure, status = 0, codes: readonly number[] = [], rejected = false, options?: ErrorOptions) {
    super(`Cloudflare: ${kind} (HTTP ${status}).`, options);
    this.name = "CloudflareError";
    this.kind = kind;
    this.status = status;
    this.codes = codes;
    this.rejected = rejected;
  }
}
export class UnreadableCloudflareReply extends CloudflareError {
  constructor(status = 0, options?: ErrorOptions) { super("unknown", status, [], false, options); }
}
export function cloudflareFailureDetails(error: unknown): string {
  const fields: string[] = [];
  if (error instanceof CloudflareError) {
    if (Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) fields.push(`HTTP ${error.status}`);
    const codes = error.codes.filter((code) => Number.isSafeInteger(code) && code >= 0);
    if (codes.length > 0) fields.push(`code ${codes.join(", ")}`);
  } else if (record(error) && typeof error.code === "string" && [...getSystemErrorMap().values()].some(([name]) => name === error.code)) {
    fields.push(error.code);
  }
  return fields.length === 0 ? "" : `: ${fields.join(", ")}`;
}
export type CloudflareClient = ReturnType<typeof createCloudflareClient>;
type Envelope = { result: unknown; result_info?: unknown };
/** Shows control, format and line-separator characters as \uXXXX per UTF-16 unit, so the text is also valid inside a JSON string. */
export function escapeUnprintable(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    Array.from({ length: character.length }, (_, index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`).join(""));
}
export class CloudflareTokenFileError extends CloudflareError {
  constructor(file: string, reason: string) {
    super("authentication");
    this.message = `${escapeUnprintable(file)} ${reason}.`;
  }
}
export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readCloudflareToken(file: string, options: { platform?: NodeJS.Platform; inspectFile?: typeof inspectNativeFile } = {}): Promise<Buffer> {
  try {
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) throw new CloudflareTokenFileError(file, "must be a regular file");
      if (stats.size > 4096) throw new CloudflareTokenFileError(file, "does not contain a Cloudflare token");
      if ((options.platform ?? process.platform) === "win32") {
        const nativeStats = await handle.stat({ bigint: true });
        if (nativeStats.nlink !== 1n) throw new CloudflareTokenFileError(file, "must not have hard links");
        const path = resolve(file);
        const reading = await (options.inspectFile ?? inspectNativeFile)(path, "file");
        // Bind the private ACL observation to the handle that will supply the token.
        if (!isPrivateNativeReading(reading, path, nativeHandleIdentity(nativeStats))) throw new CloudflareTokenFileError(file, "must be a private file owned by you");
      } else if ((stats.mode & 0o077) !== 0 || stats.uid !== process.getuid?.()) throw new CloudflareTokenFileError(file, "must be a private file owned by you");
      const buffer = await handle.readFile();
      const token = Buffer.from(buffer.toString("utf8").trim());
      buffer.fill(0);
      if (!/^[A-Za-z0-9._~+/-]{20,4096}=*$/.test(token.toString())) { token.fill(0); throw new CloudflareTokenFileError(file, "does not contain a Cloudflare token"); }
      return token;
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof CloudflareTokenFileError) throw error;
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    throw new CloudflareTokenFileError(file, code === "ENOENT" ? "was not found" : code === "ELOOP" ? "must not be a symbolic link" : "cannot be read");
  }
}

export function createCloudflareClient(secret: Buffer, fetcher: typeof fetch = fetch, clock: ToolClock = SYSTEM_TOOL_CLOCK,
  context?: Readonly<{ platform: NodeJS.Platform; environment: NodeJS.ProcessEnv }>, beforeWrite?: () => Promise<unknown>) {
  const token = Buffer.from(secret);
  if (!/^[A-Za-z0-9._~+/-]{20,4096}=*$/.test(token.toString())) {
    token.fill(0);
    throw new CloudflareError("authentication");
  }
  let disposed = false;
  async function request(path: string, options: { method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown; signal?: AbortSignal | undefined; beforeDispatch?: () => Promise<void> } = {}): Promise<Envelope> {
    if (disposed || !/^\/(accounts|zones|user\/tokens)(\/|\?|$)/.test(path) || path.includes("\\")) throw new CloudflareError("unknown");
    if (options.method !== undefined && options.method !== "GET") await beforeWrite?.();
    try {
      options.signal?.throwIfAborted();
      const url = new URL(`${SETUP_CLOUDFLARE_API}${path}`);
      if (!url.pathname.startsWith("/client/v4/")) throw new CloudflareError("unknown");
      const method = options.method ?? "GET";
      const local = context ?? { platform: process.platform, environment: process.env };
      const run = () => runOutsideCommand({ ...local,
        signal: options.signal ?? new AbortController().signal },
      { tool: "Cloudflare HTTP", arguments: [method, path, `token=${token.toString()}`], identity: [method, path], kind: "network", clock },
      async (signal, record) => {
        signal.throwIfAborted();
        await options.beforeDispatch?.();
        const response = await fetcher(url, {
          method, redirect: "error",
          headers: { Authorization: `Bearer ${token.toString()}`, "Content-Type": "application/json" }, signal,
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        });
        try {
          const decoded = await decodeResponse(response);
          record({ exitCode: 0, stderr: "" });
          return decoded;
        } catch (error) {
          record({ exitCode: response.status, stderr: error instanceof CloudflareError
            ? `${error.message} Codes: ${error.codes.join(", ")}` : `Cloudflare response could not be decoded (HTTP ${response.status}).` });
          throw error instanceof SyntaxError ? new UnreadableCloudflareReply(response.status) : error;
        }
      });
      const result = await (context === undefined ? run() : withOutsideCommands(context, run));
      return result.value;
    } catch (error) {
      if (error instanceof CloudflareError) throw error;
      // Keep typed write certainty while the wrapper retains the private failure evidence.
      const cause = error instanceof OutsideCommandFailure ? error.cause : error;
      const safeCause = new Error(error instanceof OutsideCommandFailure ? error.message : "Cloudflare request failed.");
      if (cause instanceof ConfigPublicationError) throw cause;
      if (cause instanceof UnreadableCloudflareReply) throw new UnreadableCloudflareReply(cause.status, { cause: safeCause });
      if (cause instanceof CloudflareError) throw new CloudflareError(cause.kind, cause.status, cause.codes, cause.rejected, { cause: safeCause });
      throw new CloudflareError("unknown", 0, [], false, { cause: safeCause });
    }
  }
  async function list(path: string, signal?: AbortSignal): Promise<unknown[]> {
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try { return await listOnce(path, signal); }
      catch (error) {
        if (!(error instanceof InconsistentListError) || attempt === 4) throw error;
        // A write can leave Cloudflare's counts behind its items; discard the entire read.
        await waitForListRetry(clock, 1_000 * 2 ** (attempt - 1), signal);
      }
    }
    throw new CloudflareError("unknown");
  }
  async function listOnce(path: string, signal?: AbortSignal): Promise<unknown[]> {
    const results: unknown[] = [];
    for (let page = 1; page <= 100; page += 1) {
      const response = await request(`${path}${path.includes("?") ? "&" : "?"}per_page=50&page=${page}`, signal ? { signal } : {});
      if (!Array.isArray(response.result)) throw new UnreadableCloudflareReply();
      const pageResults: unknown[] = response.result;
      results.push(...pageResults);
      if (pageComplete(response.result_info, page, results.length, pageResults.length)) return results;
    }
    throw new CloudflareError("unknown");
  }
  return { request, list, dispose: (): void => { token.fill(0); disposed = true; } };
}

class InconsistentListError extends UnreadableCloudflareReply {}
function waitForListRetry(clock: ToolClock, milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new CloudflareError("unknown")); return; }
    const cancel = (): void => { clock.clear(timer); signal?.removeEventListener("abort", cancel); reject(new CloudflareError("unknown")); };
    const timer = clock.set(() => { signal?.removeEventListener("abort", cancel); resolve(); }, milliseconds);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

async function decodeResponse(response: Response): Promise<Envelope> {
  const body: unknown = await response.json();
  if (!record(body) || !Array.isArray(body.errors) || typeof body.success !== "boolean") throw new UnreadableCloudflareReply(response.status);
  if (!response.ok || !body.success || body.errors.length > 0) {
    const errors = body.errors.filter(record);
    if (errors.length !== body.errors.length || errors.some((error) => typeof error.message !== "string" || typeof error.code !== "number")) throw new UnreadableCloudflareReply(response.status);
    const messages = errors.map((error) => String(error.message));
    const codes = errors.flatMap((error) => typeof error.code === "number" && Number.isSafeInteger(error.code) ? [error.code] : []);
    // HTTP status alone cannot distinguish a rejected write from an uncertain response.
    const rejected = response.status >= 400 && response.status < 500 && body.success === false && errors.length > 0 && codes.length === errors.length;
    throw new CloudflareError(failureKind(response.status, messages), response.status, codes, rejected);
  }
  if (!("result" in body)) throw new UnreadableCloudflareReply(response.status);
  return { result: body.result, ...(body.result_info === undefined ? {} : { result_info: body.result_info }) };
}
function failureKind(status: number, messages: readonly string[]): CloudflareFailure {
  const text = messages.join(" ");
  if (/(?:plan|subscription|billing).*(?:required|select|choose|enable|upgrade)|(?:required|select|choose|enable|upgrade).*(?:plan|subscription|billing)/i.test(text)) return "plan-required";
  if (status === 409) return "conflict";
  if (status === 404 && messages.length > 0 && messages.every((message) => /^(?:organization (?:not found|does not exist)|access\.api\.error\.organization_not_found)$/i.test(message))) return "missing";
  return status === 401 || status === 403 ? "authentication" : "unknown";
}
type PageInfo = { page?: number; per_page?: number; total_count?: number; total_pages?: number };
function pageInfo(value: unknown, page: number): PageInfo | undefined {
  if (value === undefined) return undefined;
  if (!record(value) || (value.page !== undefined && value.page !== page)) throw new UnreadableCloudflareReply();
  for (const key of ["page", "per_page", "total_count", "total_pages"]) {
    const count = value[key];
    if (count !== undefined && (typeof count !== "number" || !Number.isInteger(count) || count < 0)) throw new UnreadableCloudflareReply();
  }
  return value;
}
function pageComplete(value: unknown, page: number, totalRead: number, pageRead: number): boolean {
  const info = pageInfo(value, page);
  if (info === undefined) return pageRead < 50;
  if (info.total_count !== undefined) {
    const complete = totalRead === info.total_count;
    if (info.total_pages !== undefined && (complete ? info.total_pages > page : info.total_pages <= page)) throw new InconsistentListError();
    if (complete) return true;
    if (totalRead > info.total_count || pageRead === 0) throw new InconsistentListError();
    return false;
  }
  if (info.total_pages !== undefined) {
    if (page === 1 && info.total_pages === 0 && totalRead === 0) return true;
    if (info.total_pages < page || pageRead === 0) throw new InconsistentListError();
    return page === info.total_pages;
  }
  return pageRead < (info.per_page !== undefined && info.per_page > 0 ? info.per_page : 50);
}
