import type { IncomingMessage, ServerResponse } from "node:http";
import { APP_SURFACE_HTTP_ERRORS } from "@cairn/contract/app-surface";
import type { AccessAssertionVerifier } from "../access/index.ts";
import { replySettings } from "../settings-http.ts";
import { carriesSecret } from "./auth.ts";
export const APP_PATH = "/api/app";
export const APP_SETTINGS_PATH = "/api/settings/app-surface";
export const appHeaders = { "content-security-policy": "frame-ancestors 'none'", "cache-control": "no-store", "x-content-type-options": "nosniff" };
const protectedPath = /^\/(?:api\/(?:app|settings)(?:\/|$)|ws(?:\/|$))/iu;
const requestTargets = new WeakMap<IncomingMessage, ReturnType<typeof splitTarget>>();
export function parseRequestTarget(request: IncomingMessage) {
  const prior = requestTargets.get(request);
  if (prior !== undefined) return prior;
  const parsed = splitTarget(request.url);
  requestTargets.set(request, parsed);
  return parsed;
}
function splitTarget(target = "") {
  const mark = target.indexOf("?");
  const path = mark < 0 ? target : target.slice(0, mark);
  let decoded: string;
  try { decoded = decodeURIComponent(path); }
  catch (error) { if (error instanceof URIError) return null; throw error; }
  if (!path.startsWith("/") || /%2f|%5c/iu.test(path) || /[\\#%]|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/u.test(decoded) ||
      [...decoded].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
      (protectedPath.test(decoded) && (decoded !== path || !/^\/(?:api\/(?:app|settings)|ws)(?:\/|$)/u.test(path)))) return null;
  return { path, query: mark < 0 ? "" : target.slice(mark + 1) };
}
export function appError(response: ServerResponse, code: keyof typeof APP_SURFACE_HTTP_ERRORS) {
  for (const [name, value] of Object.entries(appHeaders)) response.setHeader(name, value);
  replySettings(response, APP_SURFACE_HTTP_ERRORS[code], { error: { code, message: code.replaceAll("_", " ") } }, carriesSecret);
}
export type AppRequestTarget = NonNullable<ReturnType<typeof parseRequestTarget>>;
export type MountAppSurface = (appAccess: AccessAssertionVerifier | undefined, operator: AccessAssertionVerifier | undefined, origins: readonly string[]) => {
  app(request: IncomingMessage, response: ServerResponse, target: AppRequestTarget): void;
  settings(request: IncomingMessage, response: ServerResponse, path: string): void;
};
