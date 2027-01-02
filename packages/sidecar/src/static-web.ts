import { constants } from "node:fs";
import { access, lstat, open, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { ConfigResolutionError } from "@cairn/contract/config";
import { WEB_CONTENT_SECURITY_POLICY, WEB_REFERRER_POLICY } from "@cairn/contract/web-content-policy";

const HTML_CONTENT_TYPE = "text/html; charset=utf-8";

const CONTENT_TYPES = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", HTML_CONTENT_TYPE],
  [".ico", "image/x-icon"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".webmanifest", "application/manifest+json"],
  [".woff2", "font/woff2"],
]);
const OUTSIDE_BUILD = Symbol("outside build");
const INDEX_CACHE_CONTROL = "no-store";
const ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";
// Files copied from the web app's public directory keep their names across builds, so a year-long copy would never update.
const ROOT_FILE_CACHE_CONTROL = "no-cache";

export type StaticWebHandler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;

export async function createStaticWebHandler(buildDirectory: string | undefined): Promise<StaticWebHandler> {
  if (buildDirectory === undefined) {
    return (request, response) => {
      if (request.url?.split("?", 1)[0] !== "/") {
        sendError(response, 404, "not found");
        return Promise.resolve();
      }
      sendError(response, 503, "web build directory is not configured on this host", request.method === "HEAD");
      return Promise.resolve();
    };
  }
  let root: string;
  try {
    root = await realpath(buildDirectory);
    const rootStats = await stat(root);
    if (!rootStats.isDirectory()) throw new ConfigResolutionError(`Sidecar web build path is not a directory: "${buildDirectory}"`);
    await access(root, constants.R_OK);
    const checkedIndex = await readableFile(root, resolve(root, "index.html"));
    if (checkedIndex === undefined) throw new Error("index.html is missing from the build output");
    if (checkedIndex === OUTSIDE_BUILD) throw new Error("index.html points outside the build directory");
  } catch (error: unknown) {
    if (error instanceof ConfigResolutionError) throw error;
    throw new ConfigResolutionError(`Sidecar web build directory is missing or unreadable: "${buildDirectory}" (${describeError(error)})`);
  }
  return async (request, response) => {
    try {
      const requestPath = decodeRequestPath(request.url);
      if (requestPath === undefined) {
        sendError(response, 403, "web path refused");
        return;
      }
      const requestedFile = resolve(root, `.${requestPath}`);
      if (!insideRoot(root, requestedFile)) {
        sendError(response, 403, "web path refused");
        return;
      }
      const found = await readableFile(root, requestedFile);
      if (found === OUTSIDE_BUILD) {
        sendError(response, 403, "web path refused");
        return;
      }
      const indexFile = await readableFile(root, resolve(root, "index.html"));
      const file = found ?? (extname(requestPath) === "" ? indexFile : undefined);
      if (file === OUTSIDE_BUILD) {
        sendError(response, 403, "web path refused");
        return;
      }
      if (file === undefined) {
        sendError(response, 404, "web asset not found");
        return;
      }
      const body = await readContainedFile(root, file);
      if (body === OUTSIDE_BUILD) {
        sendError(response, 403, "web path refused");
        return;
      }
      const contentType = CONTENT_TYPES.get(extname(file).toLowerCase()) ?? "application/octet-stream";
      response.writeHead(200, {
        "content-length": body.byteLength,
        "content-type": contentType,
        ...(contentType === HTML_CONTENT_TYPE ? { "content-security-policy": WEB_CONTENT_SECURITY_POLICY, "referrer-policy": WEB_REFERRER_POLICY } : {}),
        "cache-control": cacheControlFor(root, file, indexFile),
        "x-content-type-options": "nosniff",
      });
      response.end(request.method === "HEAD" ? undefined : body);
    } catch {
      sendError(response, 500, "web asset could not be read");
    }
  };
}

function cacheControlFor(root: string, file: string, indexFile: string | typeof OUTSIDE_BUILD | undefined): string {
  if (file === indexFile) return INDEX_CACHE_CONTROL;
  return dirname(file) === root ? ROOT_FILE_CACHE_CONTROL : ASSET_CACHE_CONTROL;
}

function decodeRequestPath(target: string | undefined): string | undefined {
  if (target === undefined) return undefined;
  let path = target.split("?", 1)[0] ?? "";
  if (!path.startsWith("/")) return undefined;
  try {
    for (let pass = 0; pass < 4; pass += 1) {
      const decoded = decodeURIComponent(path);
      if (decoded === path) break;
      path = decoded;
    }
  } catch {
    return undefined;
  }
  if (path.includes("%") || path.includes("\\") || path.includes("\0") || path.split("/").some((segment) => segment === ".." || segment === ".")) {
    return undefined;
  }
  return path;
}

async function readableFile(root: string, candidate: string): Promise<string | typeof OUTSIDE_BUILD | undefined> {
  try {
    const actual = await realpath(candidate);
    if (!insideRoot(root, actual)) return OUTSIDE_BUILD;
    if (!(await stat(actual)).isFile()) return undefined;
    await access(actual, constants.R_OK);
    return actual;
  } catch (error: unknown) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function insideRoot(root: string, candidate: string): boolean {
  const remaining = relative(root, candidate);
  return remaining === "" || (remaining !== ".." && !remaining.startsWith(`..${sep}`) && !isAbsolute(remaining));
}

async function readContainedFile(root: string, file: string): Promise<Buffer | typeof OUTSIDE_BUILD> {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  if (noFollow === 0 && (await lstat(file)).isSymbolicLink()) return OUTSIDE_BUILD;
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | noFollow);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ELOOP") return OUTSIDE_BUILD;
    throw error;
  }
  try {
    const actual = await realpath(file);
    if (!insideRoot(root, actual)) return OUTSIDE_BUILD;
    const openedStats = await handle.stat({ bigint: true });
    const pathStats = await lstat(actual, { bigint: true });
    // Recheck the opened inode so a replaced parent cannot turn a checked path into an outside read.
    if (!pathStats.isFile() || openedStats.dev !== pathStats.dev || openedStats.ino !== pathStats.ino) return OUTSIDE_BUILD;
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error
    && ["ENOENT", "ENOTDIR", "ENAMETOOLONG", "ELOOP"].includes(String(error.code));
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sendError(response: ServerResponse, statusCode: number, message: string, headOnly = false): void {
  const body = JSON.stringify({ error: message });
  response.writeHead(statusCode, { "content-length": Buffer.byteLength(body), "content-type": "application/json" });
  response.end(headOnly ? undefined : body);
}
