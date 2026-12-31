import type { IncomingMessage, ServerResponse } from "node:http";
import { posix } from "node:path";
import { APP_SURFACE_CONTRACT_VERSION, APP_SURFACE_HTTP_ERRORS } from "@cairn/contract/app-surface";
import type { AccessAssertionVerifier } from "../access/index.ts";
import { replySettings } from "../settings-http.ts";
import { carriesSecret } from "./auth.ts";
export const APP_PATH = "/api/app";
export const conversationPath = `${APP_PATH}/v${APP_SURFACE_CONTRACT_VERSION}/conversations`;
export const isConversationPath = (path: string) => path === conversationPath || path.startsWith(conversationPath + "/");
export const APP_SETTINGS_PATH = "/api/settings/app-surface";
export const appHeaders = { "content-security-policy": "frame-ancestors 'none'", "cache-control": "no-store", "x-content-type-options": "nosniff" };
const protectedPath = /^\/(?:api\/(?:app|settings)(?:\/|$)|ws(?:\/|$))/iu;
const requestTargets = new WeakMap<IncomingMessage, ReturnType<typeof splitTarget>>();
export function parseRequestTarget(request: IncomingMessage) {
  if (!requestTargets.has(request)) requestTargets.set(request, splitTarget(request.url));
  return requestTargets.get(request) ?? null;
}
function splitTarget(target = "") {
  const [path = "", ...query] = target.split("?");
  for (let decoded = path, pass = 0; pass <= 4; pass++) {
    const segments = [...decoded].filter(char => char > " " && char.charCodeAt(0) !== 127).join("")
      .replaceAll("\\", "/").replace(/[#?].*$/u, "").replace(/\/{2,}/gu, "/");
    if ((protectedPath.test(segments) || protectedPath.test(posix.normalize(segments))) &&
        (decoded !== path || !protectedPath.test(path) || /[^a-z0-9/_\-.]|\/\/|\/$|\/\.{1,2}(?:\/|$)/u.test(path))) return null;
    const next = decoded.replace(/%([\da-f]{2})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    if (next === decoded) break;
    decoded = next;
  }
  return { path, query: query.join("?") };
}
export function appReply(response: ServerResponse, status: number, body: object) {
  for (const [name, value] of Object.entries(appHeaders)) response.setHeader(name, value);
  replySettings(response, status, body, carriesSecret);
}
export const appError = (response: ServerResponse, code: keyof typeof APP_SURFACE_HTTP_ERRORS) =>
  appReply(response, APP_SURFACE_HTTP_ERRORS[code], { error: { code, message: code.replaceAll("_", " ") } });
export type AppRequestTarget = NonNullable<ReturnType<typeof parseRequestTarget>>;
export type AppRequestHandler = (request: IncomingMessage, response: ServerResponse, target: AppRequestTarget) => void;
export type MountAppSurface = (appAccess: AccessAssertionVerifier | undefined, operator: AccessAssertionVerifier | undefined, origins: readonly string[]) => {
  app: AppRequestHandler;
  appTls: AppRequestHandler;
  settings(request: IncomingMessage, response: ServerResponse, path: string): void;
};
