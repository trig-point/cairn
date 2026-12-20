import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { decodeMachineSubprotocol } from "@cairn/contract/fleet";
import { SIDECAR_AUTH_SUBPROTOCOL } from "@cairn/contract/protocol";
import type { CredentialAuthority, FollowerAdmission } from "./follower.ts";
import { refusalResponse, type ModelRelayRefusal } from "./protocol.ts";

export function writeRefusal(socket: Duplex, reason: ModelRelayRefusal, readsRegistryV2 = false): void {
  if (socket.destroyed) return;
  socket.end(refusalResponse(reason, readsRegistryV2), () => socket.destroy());
}

export function isWebSocketUpgrade(request: IncomingMessage): boolean {
  const key = request.headers["sec-websocket-key"];
  return request.method === "GET"
    && request.headers.upgrade?.toLowerCase() === "websocket"
    && typeof key === "string" && /^[+/0-9A-Za-z]{22}==$/u.test(key)
    && request.headers["sec-websocket-version"] === "13";
}

/** Anything after a second question mark is dropped. */
export function upgradeTarget(request: IncomingMessage): Readonly<{ pathname: string; searchParams: URLSearchParams }> {
  const [pathname = "", query = ""] = (request.url ?? "").split("?", 2);
  return { pathname, searchParams: new URLSearchParams(query) };
}

/** The one value of a query parameter that is present once and is the only parameter. */
export function soleParameter(searchParams: URLSearchParams, name: string): string | undefined {
  const values = searchParams.getAll(name);
  return values.length === 1 && [...searchParams.keys()].length === 1 ? values[0] : undefined;
}

/** Same scheme as the machine uplink: the secret rides a subprotocol, never a header a proxy logs. */
export function authenticateUpgrade(request: IncomingMessage, authority: CredentialAuthority): FollowerAdmission {
  if (request.headers.authorization !== undefined) return { kind: "unknown" };
  const header = request.headers["sec-websocket-protocol"];
  if (typeof header !== "string") return { kind: "unknown" };
  const protocols = header.split(",").map((protocol) => protocol.trim());
  if (protocols.filter((protocol) => protocol === SIDECAR_AUTH_SUBPROTOCOL).length !== 1) return { kind: "unknown" };
  const secrets = protocols.map(decodeMachineSubprotocol).filter((secret): secret is string => secret !== undefined);
  const [secret] = secrets;
  if (secrets.length !== 1 || secret === undefined) return { kind: "unknown" };
  return authority.admit(secret);
}
