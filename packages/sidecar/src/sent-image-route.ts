import type { IncomingMessage, ServerResponse } from "node:http";
import { SENT_IMAGE_PATH_PREFIX } from "@cairn/contract";
import { canonicalBrowserOrigin, type CairnConfig } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "./access/index.ts";
import type { SentImageStore } from "./sent-images.ts";
import { replySettings, verifySettingsOperator } from "./settings-http.ts";

export type SentImageRoute = Readonly<{ read: SentImageStore["read"]; diagnostics: (error: unknown) => void }>;

export function createSentImageHandler(
  config: CairnConfig["sidecar"], route: SentImageRoute, verifier: AccessAssertionVerifier | undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    const path = request.url?.split("?")[0];
    if (path?.startsWith(SENT_IMAGE_PATH_PREFIX) !== true) return false;
    void serve(request, response, config, path.slice(SENT_IMAGE_PATH_PREFIX.length), route, verifier).catch((error: unknown) => {
      route.diagnostics(error);
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: "Image unavailable" });
    });
    return true;
  };
}

/** A browser sends no Origin with a same-origin GET, so Sec-Fetch-Site is what shows an image another site embeds. */
function fromSameOrigin(request: IncomingMessage, config: CairnConfig["sidecar"]): boolean {
  const { origin, "sec-fetch-site": site } = request.headers;
  return (site === undefined || site === "same-origin")
    && (origin === undefined || config.allowedOrigins.some(allowed => canonicalBrowserOrigin(allowed) === origin));
}

/** Every refused reader gets one reply, sent before any lookup, so it cannot tell a kept image from an unknown one. */
async function serve(
  request: IncomingMessage, response: ServerResponse, config: CairnConfig["sidecar"], imageId: string,
  route: SentImageRoute, verifier: AccessAssertionVerifier | undefined,
): Promise<void> {
  const live = await verifySettingsOperator(request, config, verifier);
  const refuse = () => replySettings(response, 403, { error: "Image request refused" });
  if (!live() || !fromSameOrigin(request, config)) return refuse();
  if (request.method !== "GET") return replySettings(response, 405, { error: "Method not allowed" });
  const image = await route.read(imageId);
  if (!live()) return refuse();
  if (image === undefined) return replySettings(response, 404, { error: "Image not available" });
  response.writeHead(200, {
    "cache-control": "no-store", "content-type": `image/${image.type}`, "content-length": image.bytes.byteLength, "x-content-type-options": "nosniff",
  });
  response.end(image.bytes);
}
