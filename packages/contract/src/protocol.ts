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
// Version 29 adds occurrenceId on session.input, session.keys and session.prompt, identifying the
// target pane when two panes share one session (CAI-2431). An older sidecar strips the field and
// could write to the twin pane, so a page sends an occurrence-targeted write only on a session
// negotiated at 29 or above and refuses it below.
export const OCCURRENCE_TARGET_PROTOCOL_VERSION_MIN = 29;
// Version 30 adds agent.sessions.list and its agent.sessions.listed reply, and lists
// agent.sessions.list among a machine's capabilities (CAI-2459). An older page's validator refuses
// the new capability, so the sidecar drops it from agent.feed.status below 30 and answers the
// request with unknown-message-type there.
export const SESSION_LIST_PROTOCOL_VERSION_MIN = 30;
// Version 31 adds takeover on input frames: the operator's input to an agent another tab holds
// moves control to the typing tab and is delivered (CAI-2454). An older sidecar strips the field and
// refuses the input, so a page sends it only on a session negotiated at 31 or above.
export const TAKEOVER_INPUT_PROTOCOL_VERSION_MIN = 31;
// Version 32 adds background on a running agent.state, for a Claude agent whose turn ended while a
// background shell runs, and the background-unread unknownReason (CAI-2472). Older parsers strip
// background; an older validator refuses the reason, so a connection below 32 gets screen-unreadable.
// Version 33 adds file.read and its file.chunk reply with the file-refused code, file.read among a
// machine's capabilities, fileRead on agent.feed.status and cwd on agent.state (CAI-2444). An older
// page refuses the capability and the error code, so neither may reach a connection below 33.
// Version 34 adds agent.restart and its agent.restart.result, the switch of an agent's permission
// mode by stopping it and resuming its conversation in the same pane (CAI-2354). An older page's
// validator refuses the result, so the sidecar answers a connection below 34 that sends the request
// with unknown-message-type and stops nothing.
export const RESTART_PROTOCOL_VERSION_MIN = 34;
// Version 35 adds takeover on agent.kill: an explicit stop of an agent another tab holds moves
// control to the requester and closes the pane (CAI-2972). An older sidecar drops the flag and still
// requires the existing lease, and a sidecar refuses the flag on a connection below 35.
export const KILL_TAKEOVER_PROTOCOL_VERSION_MIN = 35;
// Version 36 adds stable parent references and agent.parent.set; older pages receive orphan references.
// Pending join snapshots require an authenticated browser identity and capability negotiation.
export const JOIN_REQUESTS_PROTOCOL_VERSION_MIN = 37;
export const JOIN_REQUESTS_CAPABILITY = "fleet.join.requests";
export const JOIN_ANSWER_PROTOCOL_VERSION_MIN = 38;
export const JOIN_ANSWER_CAPABILITY = "fleet.join.answer";
export const JOIN_ANSWER_ROLE_CAPABILITY = "fleet.join.answer.role";
// Version 39 serves every corpus read reply from the host's folder with source and readAt in place
// of a snapshot and freshness (CAI-3913, CAI-3937). An older page cannot parse them, so the sidecar
// answers its corpus.read, list, prefixes and status with unknown-message-type.
export const CORPUS_FOLDER_PROTOCOL_VERSION_MIN = 39;
export const FLEET_HEALTH_PROTOCOL_VERSION_MIN = 40;
export const CORPUS_APPROVAL_PROTOCOL_VERSION_MIN = 41;
export const OPERATOR_ASKS_PROTOCOL_VERSION_MIN = 42;
export const ASK_ANSWER_DELIVERY_PROTOCOL_VERSION_MIN = 43;
// Version 44 adds operator answers to the asks messages and the unread count on the ask list (CAI-4505).
export const OPERATOR_ANSWERS_PROTOCOL_VERSION_MIN = 44;
export const STUCK_STARTS_PROTOCOL_VERSION_MIN = 46;
export const EFFORT_KEYS_PROTOCOL_VERSION_MIN = 47;
export const DIRECTOR_DESIGNATION_PROTOCOL_VERSION_MIN = 49;
export const REVIEW_ROUND_ASK_PROTOCOL_VERSION_MIN = 50;
// Version 51 is reserved; version 52 adds transcript item sender labels and agent.roles messages (CAI-5563).
/** Version 53 lets `cairn ask post` name the ticket it is about (CAI-5714). */
export const ASK_TICKET_PROTOCOL_VERSION_MIN = 53;
// Version 54 adds free lanes and wave parts to tracked work page and summary replies (CAI-5779).
// Version 55 adds keel notes to tracked work page and summary replies (CAI-5430).
// Version 56 adds failed reads to tracked work page and summary replies (CAI-5415).
// Version 57 adds a rail entry's initiative to tracked work page and summary replies (CAI-5732).
// Version 59 lets a designated director's row report "Pane unavailable" (CAI-5340).
export const DIRECTOR_PANE_STATE_PROTOCOL_VERSION_MIN = 59;
// Version 60 adds director inbox requests and results (CAI-6095).
export const DIRECTOR_INBOX_PROTOCOL_VERSION_MIN = 60;
export const PROTOCOL_VERSION_MAX = 60;
export const LEASE_RENEW_CAPABILITY = "lease.renew";
export const GEMINI_KIND_CAPABILITY = "agent.kind.gemini";
/** A lane that offers this gets a report.status frame with holdMs, how long the plane may wait for the pane's lease or the machine's link; a busy pane is never waited on. */
export const REPORT_QUEUED_CAPABILITY = "report.queued";
export const AGENT_REPORT_BROWSER_VERSION_MIN = PROTOCOL_VERSION_MAX + 1;
export const OPERATOR_RULING_VERSION_MIN = 58;
export const SETUP_PROBE_DIRECTORY = ".cairn/setup-check";

export function isLoopbackBind(bindHost: string): boolean {
  return bindHost === "127.0.0.1" || bindHost === "::1";
}
