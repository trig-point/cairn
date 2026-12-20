/**
 * A WebSocket close frame is a control frame, so its whole payload is at most 125 bytes and the
 * status code takes two of them. ws refuses a longer reason by throwing out of `close`, which is
 * why every reason this fleet composes passes through here before it reaches a socket.
 */
export const WEBSOCKET_CLOSE_REASON_LIMIT_BYTES = 123;

/**
 * The wire-safe form of a close reason. The full text belongs in a diagnostic: a caller that needs
 * it must read it before calling this, because what comes back may be shorter.
 */
export function boundCloseReason(reason: string): string {
  const encoded = new TextEncoder().encode(reason);
  if (encoded.byteLength <= WEBSOCKET_CLOSE_REASON_LIMIT_BYTES) {
    return reason;
  }
  // Streaming decode holds back a trailing partial sequence rather than emitting a replacement
  // character for it, so the cut lands on a character boundary without touching a real U+FFFD.
  return new TextDecoder().decode(encoded.subarray(0, WEBSOCKET_CLOSE_REASON_LIMIT_BYTES), {
    stream: true,
  });
}

/**
 * The revocation vocabulary both ends of a fleet leg read. A machine removed from the registry has
 * to be told apart from every other close and every other refusal, because it is the one outcome
 * where the connector must stop dialling instead of backing off and trying again.
 */
export const CONNECTOR_CLOSE_REVOKED_CODE = 4403;

const VERSION_MISMATCH_CLOSE_REASON = /^connector protocol version (\d+) is not (\d+)$/;

/** The close reason for a hello on a protocol version the sidecar does not speak. */
export function versionMismatchCloseReason(connectorVersion: number, planeVersion: number): string {
  return `connector protocol version ${String(connectorVersion)} is not ${String(planeVersion)}`;
}

/**
 * The sidecar's version, read back from its close reason, so the connector can name both sides.
 * Undefined for every other close, including a mismatch close from a sidecar that words it otherwise.
 */
export function planeVersionFromCloseReason(reason: string): number | undefined {
  const match = VERSION_MISMATCH_CLOSE_REASON.exec(reason);
  return match?.[2] === undefined ? undefined : Number(match[2]);
}
export const CONNECTOR_CLOSE_REVOKED_REASON = "revoked";

/**
 * A revoked dial is refused before the WebSocket upgrade, so the answer is an HTTP response rather
 * than a close frame and needs a header of its own. Denial and temporary unavailability let an
 * installer distinguish a credential refusal from an admission gate that cannot check it.
 */
export const FLEET_REFUSAL_HEADER = "x-cairn-refusal";
export const FLEET_REFUSAL_REVOKED = "revoked";
export const FLEET_REFUSAL_DENIED = "denied";
export const FLEET_REFUSAL_UNAVAILABLE = "unavailable";

/**
 * What a revoked connector process exits with. The sidecar's smoke and any supervisor read it to
 * tell "this machine was removed" apart from a crash (1) and an ordinary shutdown (0).
 */
export const CONNECTOR_REVOKED_EXIT_CODE = 3;
