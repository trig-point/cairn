import assert from "node:assert/strict";
import { once } from "node:events";
import { parse } from "smol-toml";
import WebSocket from "ws";

export type { GatewayKind } from "../../../test-support/gateway-install-fields.mts";
export const modelReply = "Journey model reply";
export const gatewayPrompt = "Make journey model request";
export const gatewayReply = "Journey gateway model reply received";
const codexPath = "/backend-api/codex/responses";
/** The model host a Claude lane CONNECTs to; the lane proxy sends it to the gateway with the member key. */
export const claudeModelTarget = "api.anthropic.com:443";
/** The marked request a Claude stand-in sends inside its tunnel with no key of its own. */
export function claudeModelRequest(marker: string): Buffer {
  const body = JSON.stringify({ model: "journey-stub", max_tokens: 8, messages: [{ role: "user", content: marker }] });
  return Buffer.from(["POST /v1/messages HTTP/1.1", "Host: api.anthropic.com", "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(body)}`, "Connection: close", "", body].join("\r\n"));
}
export async function requestCodex(args: readonly string[], marker: string, signal: AbortSignal): Promise<void> {
  const input = args.flatMap((argument, index) => argument === "-c" ? [args[index + 1] ?? ""] : [])
    .filter((entry) => /^model_provider\s*=|^model_providers\.cairn-gateway\./u.test(entry));
  const config = parse(input.join("\n")) as { model_provider?: string; model_providers?: Record<string, {
    base_url: string; supports_websockets: boolean; auth?: unknown;
  }> };
  const provider = config.model_providers?.["cairn-gateway"];
  assert.ok(config.model_provider === "cairn-gateway" && provider?.supports_websockets, "Codex launch flags must select the WebSocket gateway");
  const endpoint = new URL(`${provider.base_url}/responses`);
  assert.ok(endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1" && endpoint.port !== "" && endpoint.pathname === codexPath,
    "Codex launch flags must name the loopback gateway");
  assert.equal(provider.auth, undefined, "Codex launch flags must not give the lane a key command");
  const socket = new WebSocket(endpoint, { perMessageDeflate: false });
  try {
    await once(socket, "open", { signal });
    const reply = once(socket, "message", { signal }) as Promise<[Buffer]>;
    socket.send(JSON.stringify({ type: "response.create", model: "journey-stub", input: [{ role: "user", content: marker }] }));
    const [message] = await reply;
    assert.ok(message.toString().includes(modelReply), "Codex model reply is missing");
    console.log(`GATEWAY client_listener=http://${endpoint.host}`);
  } finally { socket.terminate(); }
}
