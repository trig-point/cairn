export const GATEWAY_PREPARE_COMMAND = "gateway-move-prepare";
export const GATEWAY_PREPARE_CANCEL = "cancel";
export const GATEWAY_IMAGE_CLEANUP = "--cleanup-image-trial";

export const SIDECAR_AUTH_SUBPROTOCOL = "cairn-auth-v1";
export const SIDECAR_TOKEN_SUBPROTOCOL_PREFIX = "cairn-token.";
export const SIDECAR_WEBSOCKET_PATH = "/ws";
export const SIDECAR_HEALTHZ_PATH = "/healthz";
export const SIDECAR_OPERATOR_EMAIL_MISSING = "Missing sidecar.access.operatorEmail";

export async function isMissingOperatorEmailHealth(response: Pick<Response, "status" | "json">): Promise<boolean> {
  if (response.status !== 503) return false;
  const body: unknown = await response.json().catch(() => undefined);
  return typeof body === "object" && body !== null
    && "status" in body && body.status === "error"
    && "accessVerification" in body && body.accessVerification === "on"
    && "error" in body && body.error === SIDECAR_OPERATOR_EMAIL_MISSING;
}

export const CLIENT_HELLO_TIMEOUT_MILLISECONDS = 5_000;
export const HERDR_DAEMON_PROTOCOL_VERSION = 20;
// Version 5 makes occurrenceId required on agent.state, agent.gone and agent.spawned, so a
// bundle built against 4 must be refused rather than left keying replay on agentId alone and
// dropping a second launch that reuses a pane's terminal (CAI-1563).
// Version 6 adds agent.kill with its ack and stalled reports (CAI-1424). The refusal runs both
// ways: a version-5 web does not know the three types, and a version-6 web must never pair with
// a sidecar whose router has no kill disposition, because the browser would render a kill
// control whose request comes back not-implemented.
// Version 7 turns the pane stream into render frames: pane.snapshot and pane.output carry full,
// the observer geometry, and the epoch reason. A bundle built against 6 must be refused rather
// than left applying a diff as if it repainted the screen (CAI-1586).
// Version 8 fences question answers with the target session lease and epoch. A bundle built
// against 7 could still send an answer without proving ownership, so it must be refused.
// Version 9 adds optional pane.attach geometry while preserving version-8 clients that omit it.
// Version 10 adds the required question.answer.accepted outcome. Version-9 web clients
// strip that field and misreport partial delivery as accepted, so reject them.
// Version 11 adds occurrence-addressed attach, lease, and key input for starting agents.
// Version 12 states the connection's owner id on hello.ack and carries a lease move as one
// lease.transferred frame. A version-11 web reads its own identity out of broadcast grants,
// showing another browser's lease as its own, so it must be refused (CAI-1807).
// Version 13 adds agent.forget and its result. A version-13 web must not render an enabled Forget
// against a router with no disposition for it (CAI-1872).
// Version 14 reports a spawn in two stages with agent.spawn.delivered and agent.spawn.pending. A
// version-13 web cannot parse either frame, so it would drop the only report of a delivered spawn
// that never started (CAI-2037).
// Version 15 carries raw names separately and targets Forget by terminal, pane, and launch.
// A version-14 client lacks the occurrence-safe Forget frame.
// Version 16 adds the version-mismatch machine state and the versionMismatch detail on
// agent.feed.status. An older web's validator refuses the new state, so that machine would keep
// showing whatever it last heard; the handshake turns such a page away to reload instead (CAI-2051).
// Version 17 adds agent.kill.report and the ack's reportDueMs, and lists pane.processes and
// process.status among the machine's capabilities. An older web cannot parse a report, so it would
// wait on a report it can never read (CAI-2039).
// Version 18 reports a prompt in two stages with prompt.delivered and prompt.pending, and
// prompt.accepted now means the agent was seen acting on it. A version-17 web cannot parse either
// new frame, so it would drop the only report of a written prompt that never started (CAI-2038).
// Version 19 adds the no-corpus error code, which every corpus request answers when the config
// names no corpus. An older web's validator refuses the code, so its corpus screen would wait on a
// reply it can never read (CAI-2060).
// Keep the previous deployed release compatible during a host-first rollout.
export const PROTOCOL_VERSION_MIN = 58;
// Pending join snapshots require an authenticated browser identity and capability negotiation.
export const JOIN_REQUESTS_CAPABILITY = "fleet.join.requests";
export const JOIN_ANSWER_CAPABILITY = "fleet.join.answer";
export const JOIN_ANSWER_ROLE_CAPABILITY = "fleet.join.answer.role";
// Version 59 lets a designated director's row report "Pane unavailable" (CAI-5340).
export const DIRECTOR_PANE_STATE_PROTOCOL_VERSION_MIN = 59;
// Version 60 adds director inbox requests and results (CAI-6095).
export const DIRECTOR_INBOX_PROTOCOL_VERSION_MIN = 60;
export const PROTOCOL_VERSION_MAX = 60;
export const TRANSPORT_DROP_CAPABILITY = "transport.drop";
export const TRANSPORT_DROP_CLOSE_CODES = [
  1000, 1001, 1002, 1003, 1005, 1006, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014, 1015,
] as const;
export const TRANSPORT_DROP_CLOSE_REASONS = [
  "", "redacted", "router-closed", "access-assertion-invalid", "connection-handler-failed",
  "hello-failed", "hello-ack-send-failed", "hello-error-send-failed",
  "validation-failed", "version-mismatch", "service-restart", "signed-out",
] as const;
export const UPDATE_NOTICE_CAPABILITY = "update.notice";
export const LEASE_RENEW_CAPABILITY = "lease.renew";
export const GEMINI_KIND_CAPABILITY = "agent.kind.gemini";
/** A lane that offers this gets a report.status frame with holdMs, how long the plane may wait for the pane's lease or the machine's link; a busy pane is never waited on. */
export const REPORT_QUEUED_CAPABILITY = "report.queued";
export const AGENT_REPORT_BROWSER_VERSION_MIN = PROTOCOL_VERSION_MAX + 1;
export const SETUP_PROBE_DIRECTORY = ".cairn/setup-check";
/** The agent kinds the setup check can start, and how long one check may take. */
export const SETUP_FINAL_AGENTS = ["claude", "codex", "gemini"] as const;
export const SETUP_FINAL_CHECK_TIMEOUT_MS = 540_000;
/** How long the setup check waits for a machine's new tool report. Longer than the 25 seconds between two heartbeats. */
export const SETUP_TOOL_REPORT_WAIT_MS = 30_000;

export function isLoopbackBind(bindHost: string): boolean {
  return bindHost === "127.0.0.1" || bindHost === "::1";
}

/** Whether a secret may cross this uplink: TLS, or plaintext that never leaves the machine. */
export function isSecretSafeLink(uplinkUrl: string): boolean {
  const url = URL.parse(uplinkUrl);
  return url?.protocol === "wss:" || (url?.protocol === "ws:" && isLoopbackBind(url.hostname.replace(/^\[|\]$/gu, "")));
}
