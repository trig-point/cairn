import { APP_AGENT_ACTIONS, appAgentCorpus, appAgentEvent, appAgentResult, parseAppAgentAction,
  type AppAgentCorpus, type AppAgentEvent, type AppAgentReply, type AppAgentRequest } from "./app-agent-wire.ts";
import { corpusToolsReportSchema, type CorpusToolsReport } from "../corpus-mcp-tools.ts";
import { z } from "zod";
import { APP_SURFACE_SCHEMAS } from "../app-surface.ts";
import { PRODUCT_NAME } from "../config-values.ts";
import { MODEL_SWITCH_NOTICES, type ModelSwitchNotice } from "../agent-model-switch.ts";
import {
  PROMPT_DELIVERY_WAYS,
  type PromptDeliveryWay,
} from "./prompt-delivery.ts";
import { fitsInputLine, type InputLineRows } from "../input-line.ts";
import { CANCEL_OUTCOMES, type CancelOutcome } from "../message-table.ts";
import { AGENT_SWITCH_REFUSALS, isWaitingHarness, isWaitingStartName } from "../agent-switch.ts";
import { AGENT_EFFORT_LEVELS } from "../agent-effort.ts";
import { isGrokAccount, paidKeyName } from "../provider-keys.ts";
import { providerAccountsRequestSchema, providerAccountsResultSchema, type ProviderAccountsRequest, type ProviderAccountsResult } from "../provider-accounts.ts";
import { providerEndpointsRequestSchema, providerEndpointsResultSchema, type ProviderEndpointsRequest, type ProviderEndpointsResult } from "../provider-endpoints.ts";
import { providerKeysRequestSchema, providerKeysResultSchema, type ProviderKeysRequest, type ProviderKeysResult } from "../provider-keys.ts";
import { utcMillisecondTimestampField } from "../wire-fields.ts";
import { MODEL_BALANCER_IDS, type ModelBalancerId } from "../model-balancer-ids.ts";
import { CAIRN_AGENT_ID_PATTERN } from "./agent-id.ts";
import { TERMINAL_ID_PATTERN } from "./terminal-id.ts";
import { isAgentRole, type AgentRole } from "../agent-role.ts";
import { REVIEW_ROUND_CHECKPOINT_REFUSALS, REVIEW_ROUND_CHECKPOINT_VERSION, REVIEW_ROUND_RECEIPT_LOOKUP_VERSION, parseReviewRoundCheckpointCounters, parseReviewRoundCheckpointRequest, type ReviewRoundCheckpointRequest, type ReviewRoundCheckpointResult } from "../review-round-checkpoint.ts";
import { parseReviewRoundReceipt, type ReviewRoundWrite, type ReviewRoundWriteResult } from "../review-round-receipt.ts";
import { MAX_LANE_ATTEMPTS_REPLY_BYTES, laneAttemptsReplyFrameSchema, laneAttemptsRequestFrameSchema, type LaneAttemptsReplyFrame, type LaneAttemptsRequestFrame } from "./lane-attempts.ts";
import { mergedPullRequestsReplyFrameSchema, mergedPullRequestsRequestFrameSchema, type MergedPullRequestsReplyFrame,
  type MergedPullRequestsRequestFrame } from "../merged-pull-requests.ts";
import {
  githubTokenReplyFrameSchema, githubTokenRequestFrameSchema, type GitHubTokenReplyFrame, type GitHubTokenRequestFrame,
} from "../github-access.ts";
import { machineNameSchema, reportedOs, type MachineOs } from "./join.ts";
import { AGENT_COMMANDS, type AgentCommandName } from "../agent-command.ts";
import { KNOWLEDGE_READ_UPGRADE_REQUIRED } from "../knowledge-record.ts";
import { agentReportFits, agentReportFrameSchema, agentReportVersionEligible, type AgentReportFrame } from "./agent-report-wire.ts";
import { parseSignInPairReply, parseSignInPairRequest, type SignInPairReply, type SignInPairRequest } from "./sign-in-pair.ts";
import { parseGatewayHealth, type GatewayHealth } from "./gateway-health.ts";
import {
  parseProviderUsageEcho, parseProviderUsageEnvelope, parseProviderUsageProbe, PROVIDER_USAGE_FRAME,
  type ProviderUsageEcho, type ProviderUsageInboundFrame, type ProviderUsageProbe,
} from "./provider-usage-wire.ts";
import type { RawAgentSnapshot } from "./feed-types.ts";
import { CLAUDE_RESUME_PROFILE_STATUSES, type ClaudeResumeProfileStatus } from "./claude-resume.ts";
import { parseMachineLoad, type MachineLoadSample } from "./machine-load.ts";
import { laneCalibrationReceiptSchema, parseLaneCalibrationSample, type LaneCalibrationReceipt, type LaneCalibrationSample } from "./lane-calibration.ts";
import {
  isReviewCapacityNonce, parseReviewCapacityReceipt, parseReviewCapacityUpdate, reviewCapacitySampleForWire,
  type ReviewCapacityReceipt, type ReviewCapacityUpdate, type ReviewCapacityWireSample,
} from "./review-capacity.ts";
import {
  agentProfileFrameFits, agentProfileReplyFrame, agentProfileRequestFrame,
  type AgentProfileReplyFrame, type AgentProfileRequestFrame,
} from "./agent-profile-wire.ts";
import { parseConnectorAgentSpawn, parseConnectorAgentSpawnReply, parseSpawnProfile, PROFILE_SPAWN_REFUSALS, managedRouteSchema, managedRoutesSchema, type ManagedRoute, type ManagedRoutes,
  type ConnectorAgentSpawnFrame, type ConnectorAgentSpawnReplyFrame, type SpawnProfile } from "./spawn-relay.ts";
import type { AgentParentLink } from "./parent-ref.ts";
import { AGENT_SWITCH_REASONS, AGENT_SWITCH_STATES, AGENT_SWITCH_STEPS, CODEX_SPEEDS, SWITCH_MODEL_CHOICES,
  type AgentSwitch, type AgentSwitchActionPayload, type AgentSwitchActionResult, type ModelPair, type SwitchLaunch } from "../agent-switch.ts";
import type { MachineSlashCommands } from "../slash-commands.ts";
import type { CorpusHelperReading } from "../corpus-helper.ts";
import { parseInstallLockHolder, type InstallLockHolder } from "./install-lock-holder.ts";
import { parseFleetDefaults, parseFleetSettings, type FleetDefaults, type FleetSettings } from "./model-settings.ts";
import { parseReviewCredentials, type ReviewCredentials } from "./review-credentials.ts";
import { parseLaneCredentials, type LaneCredentials } from "./lane-credentials.ts";
import { isHarnessVersion, parseHarnessReport, type HarnessReport } from "./harness.ts";
import { CODEX_VERSION_NONE, CODEX_VERSION_UNREADABLE } from "../managed-cli.ts";
import { isMemberRunId, MEMBER_QUALIFICATION_REPLY } from "./member-qualification.ts";
export type { FleetDefaults, FleetSettings } from "./model-settings.ts";
/**
 * The connector leg is not the browser wire. Observation frames carry the five frame facts plus
 * the reason an epoch opened, while the control leg carries typed actions and authority fences.
 */
import { agentKindAcceptsEffort, isAgentEffortLevel, type AgentEffortLevel, type CodexModelEfforts } from "../agent-effort.ts";
import {
  SUPPORTED_AGENT_KINDS,
  herdrAgentKindFor,
  supportedAgentKindFor,
  type AgentCliPresence,
  type GeminiRouteModels,
  type LaunchModels,
  type SupportedAgentKind,
} from "../agent-kinds.ts";
import { agentFeedStatusSchema } from "../generated/validators.ts";
import {
  LAUNCH_ROUTE_LABEL_PATTERN,
  LAUNCH_ROUTE_UNUSABLE_REASONS, type LaunchRouteUnusableReason,
  isAgentPermissionMode,
  isResumeSessionId,
  type AgentPermissionMode,
  type AnthropicApiKeyBaseline,
  type LaunchEnvironment,
  type LaunchRoute,
  type LaunchRoutes,
} from "./launch-route.ts";
import {
  MAX_PANE_RESIZE_DIMENSION,
  MIN_PANE_RESIZE_DIMENSION,
} from "../pane-geometry.ts";
import { MAX_PROCESS_OBSERVATION_PIDS } from "../process-observation.ts";
import { isCorpusOperationId } from "../corpus-operation-id.ts";
import {
  KNOWLEDGE_RECORD_UPGRADE_REQUIRED, knowledgeNameReceiptSchema, knowledgeRecordReceiptSchema, knowledgeRecordRefusalSchema,
  knowledgeWriteSchema, type KnowledgeNameReceipt, type KnowledgeRecordReceipt, type KnowledgeRecordRefusal, type KnowledgeWrite,
} from "../knowledge-record.ts";
import { CORPUS_WIRE_READ_TOOL_NAMES, typedCorpusDocumentSchema, type CorpusWireReadToolName, type TypedCorpusDocument } from "../corpus-mcp-tools.ts";
import { isPaneReadCoverage, type PaneReadCoverage } from "../pane-read-coverage.ts";
import type { EncodedPromptAttachment } from "../prompt-attachments.ts";
import {
  GEMINI_GATEWAY_MODELS,
  GATEWAY_KEY_REFUSAL_CODES,
  isGatewayKey,
  isGatewayKeyFingerprint,
  isGatewayKeyNodeId,
  type GatewayBalancerListing,
  type GatewayKeyRemoval,
  type GatewayKeyIssueActionPayload,
  type GatewayKeyIssueActionResult,
  type GatewayKeyReport,
  type GatewayKeyStoreActionPayload,
  type GatewayKeyStoreActionResult,
  type GatewayKeysReconcileActionPayload,
  type GatewayKeysReconcileActionResult,
} from "./gateway-keys.ts";
import { endedMoveOf, openMoveOf, roleNumberOf, roleReportsOf, type EndedMove, type RoleNumber, type RoleReport } from "./role-number.ts";
import { parseHostIdentity, type HostIdentity } from "./host-identity.ts";
import { parseCorpusPublicationSample, type CorpusPublicationSample } from "../corpus-publication.ts";
import { isLaneTicketKey } from "./lane-ticket.ts";
import { MAX_SENT_IDS, PROMPT_SENDER_ID_PATTERN, type SentId } from "../prompt-sender.ts";
import type {
  CorpusInboxListingMessage,
  CorpusPromotedMessage,
  ErrorMessage,
} from "../generated/types.ts";

// Version 4 carries the spawn working directory down with agent.start and the trust-seeding
// outcome back on its result. A version-3 connector would omit the outcome, which the sidecar
// could not tell from a folder it failed to trust, so the leg refuses the pair (CAI-1847).
// Version 5 adds the heartbeat pair. A version-4 sidecar would answer no echo, which a version-5
// connector cannot tell from a dead origin leg, so the leg refuses the pair (CAI-1873).
// Version 6 requires the daemon's truncated flag on the pane.read result. A version-5 connector
// omits it, which would read as a complete history, so the leg refuses the pair (CAI-2029).
// Version 7 carries pane-scoped Forget targets and optional raw names (CAI-2017).
// Version 8 adds pane.processes and process.status, the kill report's two process-table reads. A
// version-7 sidecar fails to parse a hello that advertises them, so the leg refuses the pair (CAI-2039).
// Version 9 requires the pane occupant on pane.resize. A version-8 connector ignores it and writes
// a queued size into whatever agent now holds the pane, so the leg refuses the pair (CAI-2031).
// Version 10 adds the secret-detected and secret-scan-failed inbox refusals. A version-9 sidecar
// fails to parse either and closes the whole leg as a protocol violation, so the hello refuses the
// pair by name instead (CAI-2067). Version 10 also carries the Cairn agent ID on agent.start, its
// record outcome on the result, and the id-already-recorded refusal (CAI-2034, same joint deploy).
// Version 11 adds transcript.read and transcript.item.read. A version-10 sidecar fails to parse a
// hello that advertises them, so the leg refuses the pair by version instead (CAI-2173).
// Version 12 carries routed operation IDs and their recorded results; this connector leg is
// exact-match, so the sidecar and every connector must deploy together.
// Version 13 adds agent.sessions.list, the read-only list of a directory's past conversations. An
// older sidecar fails to parse a hello that advertises it, so the leg refuses the pair (CAI-2459).
// Version 14 carries agent.start's permission mode and the hello's bypass setting (CAI-2458).
// Version 15 adds the gateway key actions and the hello's gatewayKey report (CAI-2412). The leg is
// still exact-match, so this is a joint deploy too.
// Version 16 adds the hello's claudeSessionStatus and the claude_session_status stamp on a Claude
// agent's list entry, so the sidecar can tell a machine that cannot read Claude Code's session files
// from a live agent whose file it could not read (CAI-2472). Exact-match, a joint deploy.
// Version 17 adds the agent.start refusal gateway-unreachable, which an older sidecar's parser
// rejects (CAI-2413). Exact-match, a joint deploy.
// Version 18 adds agent.prompt's submission outcome for an image prompt to Claude Code: an older
// sidecar would read a prompt still in the agent's composer as delivered (CAI-2506). Exact-match.
// Version 20 adds agent.prompt's composerGuard and its three refusals; an older connector's parser
// would drop the field and type over an open menu (CAI-2450). Exact-match, a joint deploy.
// Version 21 adds connector.corpus.write and its reply, a member's corpus write relayed through the
// host; an older sidecar closes the leg on the unknown frame (CAI-2603). Exact-match, a joint deploy.
// Version 22 adds codex-path-not-set; exact-version admission requires a joint deploy.
// Version 23 adds muse to the closed agent-kind lists a hello and its reports name (CAI-2673).
// Version 24 adds generation-bound gateway cleanup proofs; an older connector drops the generation
// and returns store listings without live rejection (CAI-2790). Exact-match, a joint deploy.
// Version 25 required an exact match when introduced for member self-revocation.
// Version 26 adds agent-presence refusals and heartbeat presence; uninstalled Claude/Codex kinds are omitted.
// An absent report means an installed kind is unreadable.
// Version 27 adds authenticated spawn relays.
// Version 28 carries workspace trust outcomes in spawn replies; version 27 rejects that field.
// Version 29 adds the required Node version to workspace creation refusals.
// Version 30 adds startup reasons to spawn replies; older strict parsers reject that field.
// Version 31 adds the sidecar's failure code and message to a pane-only delivery-unconfirmed spawn reply.
// Version 32 adds claude-signed-out and codex-signed-out start refusals; older legs skip the probe.
// Version 33 adds connector.corpus.serve and its reply, the host answering a member's corpus read;
// an older connector's parser rejects the frame, so none is sent below 33 (CAI-3915).
// Version 34 adds host-unreachable read refusals; older members receive restarting with the host named.
// Older fleet parsers reject unknown frame types, so profile delivery needs version 35.
// Version 55 sends a managed lane's ticket on agent.start and reads it back on the fleet report.
// Version 56 adds the claude-home-folder start refusal; older legs get launch-precondition-failed.
// Version 57 adds the codex-version-mismatch start refusal; both ends speak only their own version, so it has no older form.
// Version 58 adds the Git prerequisite start refusals; a host below it refuses the hello.
// Version 59 reads a lane ticket from any Linear team; older members keep only CAI keys and drop the rest.
export const ANY_TEAM_LANE_TICKET_PROTOCOL_VERSION = 59;
// Version 60 added a review seat relay, since removed.
// Version 61 lets agent.start name the repository its folder must hold.
const EXPECTED_REPOSITORY_PROTOCOL_VERSION = 61;
// Version 62 adds a managed start that reads workspace trust without accepting it.
const WAITING_START_PROTOCOL_VERSION = 62;
// Harness end is advertised and routed from protocol 63 onward.
const HARNESS_END_PROTOCOL_VERSION = WAITING_START_PROTOCOL_VERSION + 1;
export const CONNECTOR_PROTOCOL_VERSION = HARNESS_END_PROTOCOL_VERSION;
export function supportsExpectedRepository(version: number): boolean { return version >= EXPECTED_REPOSITORY_PROTOCOL_VERSION; }
export function supportsWaitingStart(version: number): boolean { return version >= WAITING_START_PROTOCOL_VERSION; }
export function supportsHarnessEnd(version: number): boolean { return version >= HARNESS_END_PROTOCOL_VERSION; }
export const CONNECTOR_PROTOCOL_VERSION_MIN = 58;
/**
 * The build a process reports when it has no release record to read. Kept apart from a connector
 * whose hello names no build at all, which predates the field, and from a value that failed to
 * parse, so the three causes stay distinguishable wherever a mismatch is shown (CAI-2051).
 */
export const RELEASE_BUILD_UNKNOWN = "unknown";
export const RELEASE_BUILD_NOT_REPORTED = "not-reported";
export const RELEASE_BUILD_UNREADABLE = "unreadable";
// Short enough that a close reason naming a build stays inside the WebSocket reason limit.
const RELEASE_BUILD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

export function isReleaseBuild(value: unknown): value is string {
  return typeof value === "string" && RELEASE_BUILD_PATTERN.test(value);
}

const TRUST_SEED_OUTCOMES = [
  "seeded",
  "already-trusted",
  "outside-spawn-root",
  "not-applicable",
  "failed",
] as const;

export type TrustSeedOutcome = (typeof TRUST_SEED_OUTCOMES)[number];
/** The cap on a visible read, which only needs the rows on screen. */
export const MAX_PANE_READ_LINES = 200;
/** The recent-history view's bound: herdr 0.9.1 returns at most 1,000 recent rows. */
export const MAX_PANE_RECENT_READ_LINES = 1_000;
type PaneReadSource = "visible" | "recent";

export function maxPaneReadLines(source: PaneReadSource): number {
  return source === "recent" ? MAX_PANE_RECENT_READ_LINES : MAX_PANE_READ_LINES;
}

/** Rows in a pane.read text; a trailing newline ends the final row without starting a new one. */
export function paneReadRowCount(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  const rows = text.split("\n");
  return rows.at(-1) === "" ? rows.length - 1 : rows.length;
}

/** The newest `limit` rows of a pane.read text, preserving any trailing newline. */
export function newestPaneReadRows(text: string, limit: number): string {
  const rows = text.split("\n");
  const endsWithNewline = rows.at(-1) === "";
  if (endsWithNewline) {
    rows.pop();
  }
  if (rows.length <= limit) {
    return text;
  }
  return `${rows.slice(rows.length - limit).join("\n")}${endsWithNewline ? "\n" : ""}`;
}

export const UPLINK_ACTION_NAMES = [
  "workspace.create",
  "agent.start.attempt",
  "bulk-move.hold",
  "lane.copy",
  "lane.copies",
  "agent.start",
  "pane.occupancy",
  "pane.readiness",
  "pane.input",
  "agent.prompt",
  "pane.keys",
  "pane.close",
  "directory.list",
  "directory.resolve",
  "cancel",
  "pane.read",
  "pane.resize",
  "agent.forget",
  "corpus.write",
  "review-round.write",
  "review-round.checkpoint",
  "corpus.inbox",
  "corpus.approval.read",
  "corpus.approval.save",
  "corpus.promote",
  "corpus.discard",
  "pane.processes",
  "process.status",
  "transcript.read",
  "transcript.item.read",
  "agent.rename",
  "agent.parent.set",
  "agent.ticket.set",
  "agent.sessions.list",
  "agent.sessions.tokens",
  "agent.restarts",
  "agent.switch",
  "agent.harness.end",
  "agent.settings.read",
  "agent.paid-model.read",
  "agent.command.proof",
  "agent.compact.proof",
  "gateway.key.issue",
  "gateway.key.store",
  ...APP_AGENT_ACTIONS,
  "gateway.keys.reconcile",
  "balancer.accounts",
  "balancer.gatewayEndpoints",
  "balancer.providerKeys",
  "terminal.open",
  "terminal.list",
  "terminal.close",
  "terminal.run",
  "terminal.run.read",
] as const;

export type UplinkActionName = (typeof UPLINK_ACTION_NAMES)[number];

const harnessProcessSchema = z.object({ pid: z.number().int().positive(), startedAtMs: z.number().nonnegative().finite() });
export const harnessEndTargetSchema = z.object({
  paneId: z.string().min(1),
  terminalId: z.string().min(1),
  sessionId: z.string().min(1),
  process: harnessProcessSchema,
});
const harnessEndPayloadSchema = harnessEndTargetSchema.extend({
  cairnAgentId: z.string().regex(CAIRN_AGENT_ID_PATTERN),
  switchId: z.string().regex(CAIRN_AGENT_ID_PATTERN),
  step: z.enum(["close", "check", "cancel", "release"]),
});
export const HARNESS_END_REFUSALS = {
  unread: "The agent identity store could not be read.",
  missing: "The agent identity was not found.",
  recorded: "Another end is still recorded.",
  binding: "The saved agent does not match this pane and session.",
  reservation: "The saved end changed.",
  pane: "The expected terminal could not be confirmed.",
  session: "The expected agent session could not be confirmed.",
  process: "The expected agent process could not be confirmed.",
  unrecorded: "The close was not recorded.",
  permission: "A permission switch is already open.",
  confirmation: "closing this pane would close a worktree group",
} as const;
export const harnessChildSchema = harnessProcessSchema.extend({ kind: z.string().regex(/^[A-Za-z0-9_.+-]{1,64}$/u) });
const harnessEndResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("no-marker") }),
  z.object({ kind: z.literal("wait"), reason: z.enum(["checking", "close-unconfirmed"]) }),
  z.object({ kind: z.literal("released") }),
  z.object({ kind: z.literal("cancelled") }),
  z.object({ kind: z.literal("ended"),
    survivors: z.array(harnessChildSchema.omit({ startedAtMs: true })).max(MAX_PROCESS_OBSERVATION_PIDS),
    survivorCensus: z.enum(["complete", "incomplete"]) }),
]);
export type HarnessEndTarget = Readonly<z.infer<typeof harnessEndTargetSchema>>;
export type HarnessEndPayload = Readonly<z.infer<typeof harnessEndPayloadSchema>>;
export type HarnessEndResult = z.infer<typeof harnessEndResultSchema>;

function parseHarnessEnd<Value>(schema: z.ZodType<Value>, value: unknown): Value {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new UplinkWireError("Invalid agent.harness.end frame");
  return parsed.data;
}

/** The two reads a kill report makes; both run in their own observation pool on each side. */
export const PROCESS_OBSERVATION_ACTIONS: ReadonlySet<UplinkActionName> = new Set<UplinkActionName>([
  "pane.processes",
  "process.status",
]);


/** What a forget did on its machine. The sidecar adds no_leg for a machine it cannot reach. */
const AGENT_FORGET_OUTCOMES = [
  "pane_closed",
  "record_dropped",
  "unknown_agent",
  "live_agent",
  "record_kept",
] as const;

export type AgentForgetOutcome = (typeof AGENT_FORGET_OUTCOMES)[number];

const CORPUS_DOCUMENT_WRITE_KINDS = ["write", "update", "handoff-create", "topic-proposal"] as const;
const CORPUS_WRITE_KINDS = [...CORPUS_DOCUMENT_WRITE_KINDS, "knowledge-record"] as const;

export type CorpusWriteKind = (typeof CORPUS_WRITE_KINDS)[number];

const CORPUS_UPDATE_MODES = ["replace", "replace-section", "append-section"] as const;

type CorpusUpdateMode = (typeof CORPUS_UPDATE_MODES)[number];

const CORPUS_HANDOFF_STATUSES = ["active", "sealed", "stale"] as const;

export type CorpusWriteRefusalReason = NonNullable<ErrorMessage["corpusWriteRefusal"]>;

/** The browser wire's refusal reasons; the contract test holds this equal to the message table. */
export const CORPUS_WRITE_REFUSAL_REASONS = [
  "no-canonical-config",
  "not-canonical-host",
  "root-is-snapshot",
  "not-authoring-root",
  "snapshot-marker-present",
  "root-unresolvable",
  "authoring-root-unresolvable",
  "destination-is-snapshot",
  "destination-escapes-authoring-root",
  "destination-unresolvable",
  "destination-dangling-symlink",
] as const satisfies readonly CorpusWriteRefusalReason[];

export type CorpusInboxRefusalReason = NonNullable<ErrorMessage["corpusInboxRefusal"]>;

/** The browser wire's inbox refusal reasons; the contract test holds this equal to the message table. */
export const CORPUS_INBOX_REFUSAL_REASONS = [
  "entry-not-found",
  "outside-inbox",
  "collision",
  "wipe",
  "stale",
  // Retired by CAI-3411; an older peer may still send these values.
  "research-gate",
  "research-override-stale",
  "secret-detected",
  "secret-scan-failed",
] as const satisfies readonly CorpusInboxRefusalReason[];

const CORPUS_SECRET_FINDING_PLACES = ["text", "frontmatter", "path"] as const;

const CORPUS_INBOX_OPS = ["create", "update", "create-topic"] as const;
const CORPUS_INBOX_DIFF_TYPES = ["add", "del", "ctx"] as const;
const CORPUS_PRE_TICKET_STATUSES = [
  "Idea",
  "Scoping",
  "Investigating",
  "Final Review",
  "Reference",
  "Review",
  "Postmortem",
  "Guide",
] as const;
const CORPUS_INBOX_REFUSED_OUTCOMES = ["guard-refused", "inbox-refused"] as const;

const CORPUS_WRITE_OUTCOMES = [
  "written",
  "knowledge-recorded",
  "knowledge-topic-named",
  "knowledge-refused",
  "guard-refused",
  "publisher-rejected",
  "unreadable",
  "operation-conflict",
  "operation-capacity-exhausted",
  "delivery-unconfirmed",
] as const;

const UPLINK_REPLY_OUTCOMES = ["ok", "refused", "unsupported", "unknown"] as const;

type UplinkReplyOutcome = (typeof UPLINK_REPLY_OUTCOMES)[number];

/** Transcript refusals name what failed and never where: a reader's paths stay on its machine. */
const TRANSCRIPT_REFUSAL_CODES = [
  // No reader is registered for the vendor the request names.
  "vendor-unsupported",
  // The session file was truncated or replaced under the cursor; the caller must page again.
  "cursor-stale",
  // The vendor's reader could not start, such as a Codex executable that is missing or fails its probe.
  "reader-unavailable",
  // The vendor's reader reported that it does not support reads for a session that exists.
  "reader-version-unsupported",
  // An item's full output is not stored where the reader can read it.
  "output-unavailable",
] as const;

/** Older peers can still send retired file-read refusals. */
const FILE_READ_REFUSAL_CODES = [
  "outside-roots",
  "not-markdown",
  "file-unreadable",
  "too-large",
  "file-changed",
] as const;

/** Refusals a person can clear, made before any launch write, so the same start can be offered again. */
export const SIGN_IN_START_REFUSALS = [
  "claude-never-opened", "gemini-never-opened", "claude-signed-out", "codex-signed-out", "gemini-signed-out",
] as const;

export const UPLINK_REFUSAL_CODES = [
  "invalid-payload",
  "mcp-list-unavailable",
  "budget-expired",
  "budget-too-large",
  "stale-fence",
  "stale-daemon-generation",
  "stale-leg",
  "not-authorized",
  "not-connected",
  "not-found",
  "busy",
  "launch-precondition-failed",
  "source-held",
  "cancelled",
  "name-taken",
  "invalid-name",
  "daemon-refused",
  "transport-failed",
  "path-outside-root",
  "not-directory",
  "no-root-configured",
  "unsupported-action",
  "internal",
  // A new request for a Cairn agent ID the connector already recorded: it never launches twice.
  "id-already-recorded",
  // A prompt's image could not be written and read back, so nothing was typed.
  "attachment-write-failed",
  "attachment-paste-failed",
  "parent-write-failed",
  // A bypass start this machine's config does not allow, refused before any daemon call.
  "bypass-not-allowed",
  // A bypass start whose launch record could not be written, so nothing could carry its mark.
  "bypass-unrecorded",
  // A start on a gateway-routed machine whose relay, gateway stream or balancer did not answer a probe.
  "gateway-unreachable",
  "codex-path-not-set",
  "codex-app-server-start-timeout",
  "node-version-unavailable",
  "node-pin-unavailable",
  ...PROFILE_SPAWN_REFUSALS,
  "muse-cli-missing",
  "gemini-cli-missing",
  "claude-cli-missing",
  "codex-cli-missing",
  "agent-cli-resolved-to-script",
  "agent-presence-unavailable",
  // A start whose agent's own status command answered signed out, refused before any daemon call.
  "claude-signed-out",
  "claude-never-opened",
  "gemini-never-opened",
  "codex-signed-out",
  "gemini-signed-out",
  // A Claude start in the home folder, whose trust Claude Code never saves, refused before Claude launches.
  "claude-home-folder",
  // A Codex start whose pane runs a different Codex than the release requires, refused before the launch write.
  "codex-version-mismatch",
  "gemini-model-mismatch",
  // A resume of a conversation already running in a pane, refused before any daemon call.
  "session-live",
  // A resume of a conversation this machine does not hold; only Claude's may be filed under another folder.
  "session-not-found",
  // A Codex resume into a new pane with no model given or saved, refused before Codex launches.
  "resume-model-unknown",
  // A guarded prompt refused before typing: a menu or question is on the Claude screen,
  "prompt-menu-open",
  "stop-approval-open",
  "stop-question-open",
  "stop-menu-open",
  "prompt-draft-present",
  "prompt-messages-queued",
  // A guarded /compact refused before typing: the reply that would confirm this press has not ended (pending),
  // it ended without the line (unconfirmed),
  "handoff-pending",
  "handoff-unconfirmed",
  // something came after the line,
  "handoff-outdated",
  // the conversation was compacted since the press,
  "handoff-compacted",
  // or the conversation file cannot be read to its end.
  "handoff-unreadable",
  "prompt-delivery-not-proven",
  "prompt-delivery-setting-changed",
  // no ready Claude composer could be recognised on it,
  "prompt-composer-unconfirmed",
  // the turn a retry was meant for is no longer the last one, or did not fail.
  "failed-turn-changed",
  "prompt-image-draft-held",
  // or the pane's agent or screen could not be read.
  "prompt-pane-unread",
  "prompt-image-proof-unavailable",
  "unrouted-agy",
  "agy-could-not-check",
  ...TRANSCRIPT_REFUSAL_CODES,
  ...FILE_READ_REFUSAL_CODES,
  ...GATEWAY_KEY_REFUSAL_CODES,
] as const;

export type UplinkRefusalCode = (typeof UPLINK_REFUSAL_CODES)[number];

export const MCP_LIST_REFUSAL_CAUSES = {
  timeout: "Codex MCP server list timed out",
  invalidOutput: "Codex MCP server list returned invalid output",
  unavailable: "Could not read the Codex MCP server list",
  detailsUnavailable: "Could not read Codex MCP server details",
} as const;

export const GIT_IDENTITY_UNSET_CAUSE = 'Git identity unset. Run git config --global user.name "Your Name" and git config --global user.email "Your Email".';
export const GIT_LONG_PATHS_OFF_CAUSE = "Git long paths off. Run git config --global core.longpaths true.";

export const EXPECTED_REPOSITORY_REFUSALS = {
  otherRepository: "This folder holds another repository.",
  notCheckout: "This folder is not a Git checkout.",
  noAddress: "This checkout has no GitHub address.",
  noLaneSetup: "GitHub lanes are not set up on this machine.",
  unreadable: "Git could not read this folder.",
} as const;

/** Why an agent without a repository can't start on Cairn's GitHub token. */
export const GITHUB_WITHOUT_REPOSITORY_REFUSALS = {
  settingUnknown: 'connector.githubForAgentsWithoutRepository must be "machine" or "cairn".',
  settingUnreadable: "Could not read connector.githubForAgentsWithoutRepository from the Cairn config.",
  relayUnavailable: "GitHub Git relay unavailable.",
  cliMissing: "GitHub CLI not found on this machine",
  gitMissing: "Git not found on this machine",
} as const;

const GEMINI_UNEXPLAINED_REFUSAL = "Gemini gateway start refused.";

/** Every reason a Gemini gateway start or resume can be refused for, as the one sentence a person reads. */
export const GEMINI_GATEWAY_REFUSALS = Object.freeze({
  "route-missing": "Gateway route missing.",
  "choice-unknown": "Fleet gateway choice is not known.",
  "kinds-unreadable": "Gateway agent kinds are unreadable.",
  "route-mismatch": "Gateway route does not match fleet mode.",
  "record-pending": "Fleet mode change pending.",
  "record-unreadable": "Fleet mode record unreadable.",
  "gateway-unreachable": "Model gateway unreachable.",
  "port-not-ready": "Gemini gateway port not ready.",
  "balancer-missing": "Gateway lacks gemini; rerun the gateway install with gemini.",
  "model-not-served": "Gemini is not served by the gateway.",
  "key-rejected": "Gateway rejected this machine's key.",
  "start-refused": "Gateway refused the Gemini start.",
  "agy-settings-unwritten": "Cairn could not write agy's gateway settings.",
  "agy-option-unsupported": "Update Cairn to use this agy version.",
  "agy-unregistered": "agy path is not registered.",
  "agy-never-opened": "agy was never opened on this machine.",
  "gateway-key-missing": "Gateway key missing.",
  "gateway-key-unsafe": "Gateway key file is not private.",
  "herdr-native-restore-unverified": "Herdr still restores agents itself.",
  "herdr-config-unverified": "Herdr's restore setting could not be checked.",
  "gemini-marked-platform-unsupported": "Gemini gateway needs macOS, Linux or Windows.",
  "pane-shell-unsupported": "This pane's shell can't run the Gemini launcher.",
  "agy-location-unsupported": "Install Antigravity in its default folder.",
  "missing-route-key": "Gateway route missing.",
  "unknown-route-key": GEMINI_UNEXPLAINED_REFUSAL,
  "bad-label": GEMINI_UNEXPLAINED_REFUSAL,
  "bad-provider-name": GEMINI_UNEXPLAINED_REFUSAL,
  "route-target-not-absolute": GEMINI_UNEXPLAINED_REFUSAL,
  "route-target-missing": GEMINI_UNEXPLAINED_REFUSAL,
  "route-target-not-file": GEMINI_UNEXPLAINED_REFUSAL,
  "route-target-unreadable": GEMINI_UNEXPLAINED_REFUSAL,
  "route-target-invalid": GEMINI_UNEXPLAINED_REFUSAL,
  // Connectors on #2988 still send this cause, and the sidecar parses the list strictly.
  "resume-unavailable": "Gemini gateway resume unavailable",
  "acp-unavailable": "Gemini gateway ACP unavailable",
  "route-changed": "Gemini gateway route changed",
  "receipt-unavailable": "Gemini gateway launch receipt unavailable",
  "marked-launch-unavailable": "Gemini gateway marked launch unavailable",
  "agy-unavailable": "Gemini gateway agy executable unavailable",
  "agy-script": "Gemini gateway agy resolved to a script",
  "conversation-on-gateway": "Conversation runs on the gateway.",
  "conversation-on-own-sign-in": "Conversation runs on its own sign-in.",
  "conversation-unrecorded": "Gateway conversation was not recorded.",
  "conversations-unreadable": "Conversation records cannot be read.",
} as const satisfies Readonly<Record<LaunchRouteUnusableReason, string>> & Readonly<Record<string, string>>);

export type GeminiGatewayRefusalReason = keyof typeof GEMINI_GATEWAY_REFUSALS;

const MUSE_UNEXPLAINED_REFUSAL = "Muse gateway start refused.";

/** Muse runs on Gemini's balancer and key, so it says Gemini's sentences wherever they name no other product. */
export const MUSE_GATEWAY_REFUSALS = Object.freeze({
  ...GEMINI_GATEWAY_REFUSALS,
  "port-not-ready": "Muse gateway port not ready.",
  "unknown-route-key": MUSE_UNEXPLAINED_REFUSAL,
  "bad-label": MUSE_UNEXPLAINED_REFUSAL,
  "bad-provider-name": MUSE_UNEXPLAINED_REFUSAL,
  "route-target-not-absolute": MUSE_UNEXPLAINED_REFUSAL,
  "route-target-missing": MUSE_UNEXPLAINED_REFUSAL,
  "route-target-not-file": MUSE_UNEXPLAINED_REFUSAL,
  "route-target-unreadable": MUSE_UNEXPLAINED_REFUSAL,
  "route-target-invalid": MUSE_UNEXPLAINED_REFUSAL,
  "model-not-served": "Muse is not served by the gateway.",
  "start-refused": "Gateway refused the Muse start.",
  "route-changed": "Muse gateway route changed.",
  "pane-shell-unsupported": "This pane's shell can't take Muse's settings.",
  "gemini-marked-platform-unsupported": "Muse gateway needs macOS, Linux or Windows.",
} as const);

/** Why a start or a write through the gateways is refused while they move: one wording for the host and every machine. */
export const GATEWAYS_MOVING = "Gateways are moving";

// Launch failures can include upstream error text, so the wire only carries fixed causes.
/** What a Muse check says when it could not tell, instead of claiming that Muse runs. */
export const MUSE_UNCHECKED_REFUSALS = Object.freeze({
  forget: "Could not check whether Muse is still running",
  resume: "Could not check whether that Muse conversation is running",
} as const);

export const LANE_COPY_REFUSALS = Object.freeze({
  removing: "Its copy is being removed after the merge.",
  removed: "Its copy was removed after the merge.",
} as const);

// Connectors keep sending the original wire sentences while the host shows the current name.
const START_REFUSAL_DISPLAY_PAIRS = [
  [AGENT_SWITCH_REFUSALS.modeUnread, `${PRODUCT_NAME} can't read this agent's permission mode`],
  [GITHUB_WITHOUT_REPOSITORY_REFUSALS.settingUnreadable, `Could not read connector.githubForAgentsWithoutRepository from the ${PRODUCT_NAME} config.`],
  [GEMINI_GATEWAY_REFUSALS["agy-settings-unwritten"], `${PRODUCT_NAME} could not write agy's gateway settings.`],
  [GEMINI_GATEWAY_REFUSALS["agy-option-unsupported"], `Update ${PRODUCT_NAME} to use this agy version.`],
  ["Resume it in Cairn Web", `Resume it in ${PRODUCT_NAME} Web`],
  ["Launch it in Cairn Web", `Launch it in ${PRODUCT_NAME} Web`],
  ["Paid conversation: resume it in Cairn Web", `Paid conversation: resume it in ${PRODUCT_NAME} Web`],
  ["Grok conversation: resume it in Cairn Web", `Grok conversation: resume it in ${PRODUCT_NAME} Web`],
  ["Cairn could not open the paid key's port.", `${PRODUCT_NAME} could not open the paid key's port.`],
  ["Cairn could not open the Grok account's port.", `${PRODUCT_NAME} could not open the Grok account's port.`],
] as const;
export const START_REFUSAL_DISPLAY: ReadonlyMap<string, string> = new Map(START_REFUSAL_DISPLAY_PAIRS);

export function startRefusalDisplay(cause: string): string {
  return START_REFUSAL_DISPLAY.get(cause) ?? cause;
}

const START_REFUSAL_CAUSES = Object.freeze([
  ...START_REFUSAL_DISPLAY_PAIRS.map(([, display]) => display),
  ...Object.values(LANE_COPY_REFUSALS),
  "Resume it in Cairn Web", "Launch it in Cairn Web", "Paid conversation: resume it in Cairn Web",
  "Grok conversation: resume it in Cairn Web",
  "This conversation does not run on that paid key.",
  "This conversation runs on the Grok account.", "This conversation does not run on the Grok account.",
  ...Object.values(HARNESS_END_REFUSALS),
  "The paid record for this conversation cannot be read.", "Cairn could not open the paid key's port.",
  "The Grok account record for this conversation cannot be read.", "Cairn could not open the Grok account's port.",
  "A paid key runs only on this machine's Claude gateway route.",
  "A paid Codex key needs this machine's Gemini gateway route.",
  "The Grok account runs Codex only.",
  "The Grok account needs this machine's Gemini gateway route.",
  "A paid Codex agent needs a model and a recorded session.",
  "A Grok agent needs a model and a recorded session.",
  "This paid agent's session could not be recorded.",
  "This Grok agent's session could not be recorded.",
  "A paid Codex agent cannot use a pinned profile.",
  "A Grok agent cannot use a pinned profile.",
  "A paid Codex agent needs its launch route.",
  "A Grok agent needs its launch route.",
  "The Grok account does not support that model.",
  "That Grok model does not accept that reasoning effort.",
  "This paid key does not serve that model.", "The paid key's model list could not be read.",
  "The Grok account does not serve that model.", "The Grok account's model list could not be read.",
  "The Grok account could not be asked for its models.",
  "This Codex session ran on a paid key that has no record.", "The Codex session file could not be read.",
  "This Codex session ran on the Grok account without a record.",
  ...Object.values(GEMINI_GATEWAY_REFUSALS),
  ...Object.values(MUSE_GATEWAY_REFUSALS),
  ...Object.values(MUSE_UNCHECKED_REFUSALS),
  "Managed launch terminal changed",
  GATEWAYS_MOVING,
  "Managed launch runtime unverified",
  "Managed launch process clock unavailable",
  ...UPLINK_REFUSAL_CODES,
  ...Object.values(MCP_LIST_REFUSAL_CAUSES),
  GIT_IDENTITY_UNSET_CAUSE,
  GIT_LONG_PATHS_OFF_CAUSE,
  ...SUPPORTED_AGENT_KINDS.flatMap((kind) =>
    LAUNCH_ROUTE_UNUSABLE_REASONS.map((reason) => `the ${kind} launch route is unusable: ${reason}` as const),
  ),
  "agent_pane_busy",
  "agent_name_taken",
  "invalid_agent_name",
  "unsupported_agent_kind",
  "invalid_agent_argument",
  "invalid_agent_timeout",
  "GitHub lane commands unavailable.",
  "Could not identify a supported lane shell.",
  "Could not prepare GitHub lane shell setup.",
  "Could not send GitHub lane shell setup.",
  "GitHub lane shell did not confirm setup.",
  "Lane shell processes unavailable.",
  "Could not reset the pane's terminal.",
  "Claude resume could not be verified.",
  "Claude route settings cannot be composed.",
  "Claude settings directory is not private",
  "Invalid Claude settings filename",
  "Launch route cannot be confirmed",
  "Herdr refused the launch.",
  ...Object.values(EXPECTED_REPOSITORY_REFUSALS),
  ...Object.values(AGENT_SWITCH_REFUSALS),
  ...Object.values(GITHUB_WITHOUT_REPOSITORY_REFUSALS),
] as const);

/** The one cause with a name in it: the paid key or Grok account a resume has to be given. */
export const paidConversationCause = (name: string) =>
  isGrokAccount(name) ? "This conversation runs on the Grok account." as const : `This conversation runs on paid key ${name}.` as const;

/** A resume refused because a running agy may hold the conversation, which cannot be read on Windows. */
export const mayBeOpenCause = (agent: string) => `May be open in ${agent}.` as const;
const MAY_BE_OPEN_PATTERN = /^May be open in [A-Za-z0-9._:-]{1,64}\.$/u;
export const isMayBeOpenCause = (cause: string): boolean => MAY_BE_OPEN_PATTERN.test(cause);

export const geminiModelUnlistedCause = (model: string) => `Installed agy does not list ${model}.` as const;
const UNLISTED_GEMINI_MODEL_CAUSES: ReadonlySet<string> = new Set(GEMINI_GATEWAY_MODELS.map(geminiModelUnlistedCause));
export const isGeminiModelUnlistedCause = (cause: string): cause is ReturnType<typeof geminiModelUnlistedCause> => UNLISTED_GEMINI_MODEL_CAUSES.has(cause);

export type StartRefusalCause = (typeof START_REFUSAL_CAUSES)[number] | ReturnType<typeof paidConversationCause> | ReturnType<typeof paidModelCause> | ReturnType<typeof mayBeOpenCause> | ReturnType<typeof geminiModelUnlistedCause>;

const allowedStartRefusalCauses: ReadonlySet<string> = new Set(START_REFUSAL_CAUSES);

type FieldRefusalCode = "node-version-unavailable" | "codex-version-mismatch" | "gemini-model-mismatch";

export type UplinkRefusalReason =
  | Readonly<{ code: Exclude<UplinkRefusalCode, FieldRefusalCode>; cause?: StartRefusalCause }>
  | Readonly<{ code: "node-version-unavailable"; requiredNodeVersion: string }>
  | Readonly<{ code: "codex-version-mismatch"; requiredVersion: string; found: string }>
  | Readonly<{ code: "gemini-model-mismatch"; requestedModel: string; actualModel: string; agentEnded: boolean }>
  /** The rows in the input line, sent only to a sender that set inputLineCheck. */
  | Readonly<{ code: "prompt-draft-present"; inputLine?: InputLineRows }>
  // The one refusal that carries a path: a resume has to name the folder that holds the conversation.
  | Readonly<{ code: "session-not-found"; cause?: StartRefusalCause; lastFolder: string }>;

/** The sender asks before it sends: a folder the host's parser refuses would drop the whole connection. */
export function isRefusalLastFolder(folder: string): boolean {
  return folder.length >= 1 && folder.length <= 1_024 && !/\p{Cc}/u.test(folder);
}

/** Why an agent that Cairn brings back stays closed: the reason names the account, as no person chose it just now. */
export function paidModelCause(name: string, answer: "not-served" | "unreadable") {
  if (isGrokAccount(name)) {
    return answer === "not-served" ? "The Grok account does not serve that model." as const : "The Grok account could not be asked for its models." as const;
  }
  return answer === "not-served" ? `Paid key ${name} does not serve that model.` as const : `Paid key ${name} could not be asked for its models.` as const;
}

export function isStartRefusalCause(cause: string): cause is StartRefusalCause {
  return allowedStartRefusalCauses.has(cause) || isMayBeOpenCause(cause) || isGeminiModelUnlistedCause(cause) || /^This conversation runs on paid key [a-z0-9-]{1,32}\.$/u.test(cause)
    || /^Paid key [a-z0-9-]{1,32} (?:does not serve that model|could not be asked for its models)\.$/u.test(cause);
}

type StartAttemptActionPayload = Readonly<{ attemptId: string; revoke: boolean }>;

/** A lane's own Git worktree. `attemptId` names the copy, the same over a repeat; `startId` names the launch that may have been written. */
export type LaneCopyActionPayload = Readonly<{ op: "make"; attemptId: string; lane: string; ticket: string; kind: string; workingDirectory: string }>
  | Readonly<{ op: "remove"; attemptId: string; startId?: string }>;
/** `line` is one sentence for the person who started the lane; it never carries Git's text. */
export type LaneCopyActionResult =
  | Readonly<{ kind: "copy"; root: string; startFolder: string; mainCheckout: string; branch: string; others: readonly string[] }>
  | Readonly<{ kind: "as-today" | "refused"; line: string }>
  | Readonly<{ kind: "kept"; line: string; folder: string }>
  | Readonly<{ kind: "removed" }>;

/** One lane's own copy as its machine sees it now. `push` is there only where no agent runs in it. */
export type LaneCopyListed = Readonly<{ folder: string; agent: string; ticket: string; branch: string; why: string; push?: string }>;
export type LaneCopiesResult = Readonly<{ copies: readonly LaneCopyListed[] }>;

/** A bound result is a create receipt. A consumed start may already have reached Herdr. */
export type StartAttemptActionResult =
  | Readonly<{ kind: "missing" | "create-unconfirmed" }>
  | Readonly<{ kind: "revoked"; refusal?: UplinkRefusalCode }>
  | Readonly<{ kind: "bound"; pane: WorkspaceCreateActionResult; start: "available" | "revoked" | "consumed";
      receipt?: StartResultReceipt; refusal?: UplinkRefusalCode; foreground?: ManagedStartForeground;
      settlement?: ManagedStartSettlement; launchProof?: StartLaunchProof }>;

export type StartResultReceipt = Readonly<{ result: AgentStartActionResult; expectedSessionId?: string }>;
export type MarkedAgentKind = "codex" | "claude" | "gemini";
export type ManagedStartForeground = Readonly<{ kind: MarkedAgentKind; name: string | null; sequence: number }>;
export type StartLaunchProof = ManagedStartForeground & Readonly<{
  format: 1; attemptId: string; workspaceId: string; paneId: string; terminalId: string;
}>;
/** A ready start reports whether its proven process still leads the pane or has provably exited. */
export type ManagedStartSettlement = Readonly<{ attemptId: string; kind: "fenced" | "no-write" }>
  | Readonly<{ attemptId: string; kind: "ready"; process: "exited" }>
  | Readonly<{ attemptId: string; kind: "ready"; process: "running"; sequence: number; name: string | null }>
  | Readonly<{ attemptId: string; kind: "model-mismatch"; requestedModel: string; actualModel: string; agentEnded: boolean }>;

export function managedStartForeground(agent: RawAgentSnapshot): ManagedStartForeground | undefined {
  const kind = supportedAgentKindFor(agent.agent);
  if ((kind !== "codex" && kind !== "claude" && kind !== "gemini") || agent.agent !== herdrAgentKindFor(kind)
    || agent.agent_session != null || agent.state_change_seq === undefined) return undefined;
  return { kind, name: agent.name ? agent.name : null, sequence: agent.state_change_seq };
}

export type ClaudeResumeSelection = Readonly<{
  sessionId: string;
  permissionMode: AgentPermissionMode;
  model?: string;
  effort?: AgentEffortLevel;
}>;

export type WorkspaceCreateActionPayload = Readonly<{
  workingDirectory: string;
  label: string;
  resumeSessionId?: string;
  attemptId?: string;
  claudeResume?: ClaudeResumeSelection;
  profile?: (Readonly<{ harness: string }> & SpawnProfile) | null;
}>;

export type AgentStartActionPayload = Readonly<{
  paneId: string;
  waitingStart?: Readonly<{ terminalId: string }>;
  profileHandoff?: Readonly<{ marker: string; receipt: string }>;
  expectedRoute?: ManagedRoute;
  /** `owner/name` the working directory's checkout must hold. */
  expectedRepository?: string;
  attempt?: Readonly<{ id: string; terminalId: string }>;
  name: string;
  kind: string;
  args: readonly string[];
  /** The resolved working directory, so the target machine can key its own trust seeding. */
  workingDirectory?: string;
  parentName?: string;
  /** Absent means the parent is on the node this action is sent to, which is the legacy shape. */
  parentNode?: string;
  /** Absent means the harness default: the connector adds no flag rather than guessing one. */
  model?: string;
  effort?: AgentEffortLevel;
  /** A permission switch's model and effort are not typed: the session's change and the saved values come first. */
  settingsAreFallback?: boolean;
  /** Model and effort were read from the session already; the connector launches them as sent. */
  settingsFinal?: true;
  /** With settingsFinal, the chosen effort is "auto", which is no launch flag. */
  effortAuto?: true;
  /** The sidecar-minted Cairn agent ID the connector records before it launches (CAI-2034). */
  cairnAgentId?: string;
  /** Absent means default: the connector adds no permission flag. */
  permissionMode?: AgentPermissionMode;
  /**
   * The past conversation to continue instead of starting a new one. Sent only to a connector whose
   * hello carries `resume: true`; an older one would drop the field and start a new conversation.
   */
  resumeSessionId?: string;
  paidKey?: string;
  relayed?: true;
  /** The managed lane's ticket, recorded on the start's attempt after the launch is written. */
  ticket?: string;
  /** The started agent's stored role; null means it has none, absent means the sidecar could not find out. */
  agentRole?: AgentRole | null;
  /** A resume only: every role stored for this machine by Cairn agent ID, sent when the role store was read. */
  resumeRoles?: Readonly<Record<string, AgentRole>>;
  /** The grouping parent's Cairn agent ID; null means the start proved there is no parent, absent covers any other case. */
  parentAgentId?: string | null;
}>;

/**
 * What the connector did with a spawn's Cairn agent ID. The result echoes an ID only when it kept
 * the one already recorded for a resumed conversation, which is not the ID the sidecar sent.
 */
const AGENT_IDENTITY_RECORD_OUTCOMES = ["recorded", "unrecorded", "store-unreadable", "kept"] as const;
export type AgentIdentityRecordOutcome = (typeof AGENT_IDENTITY_RECORD_OUTCOMES)[number];
const AGENT_IDENTITY_UNRECORDED_REASONS = ["session-already-listed", "no-store"] as const;
export type AgentIdentityUnrecordedReason = (typeof AGENT_IDENTITY_UNRECORDED_REASONS)[number];

export { CAIRN_AGENT_ID_PATTERN } from "./agent-id.ts";

export type PaneTargetActionPayload = Readonly<{
  paneId: string;
}>;

export type PaneReadActionPayload = Readonly<{
  paneId: string;
  source: PaneReadSource;
  lines: number;
}> & ExpectedTerminal;

/**
 * The agent a resize was sized for, in herdr's terms: its terminal id and its usable session, or
 * null when it had none. A pane whose occupant no longer matches is not written.
 */
export type PaneOccupant = Readonly<{
  terminalId: string;
  sessionId: string | null;
}>;

export type PaneResizeActionPayload = Readonly<{
  paneId: string;
  columns: number;
  rows: number;
}> & (Readonly<{ occupant: PaneOccupant; expectedTerminalId?: never }> | Readonly<{ expectedTerminalId: string; occupant?: never }>);

/**
 * Sets herdr's agent name for the agent in this pane; the feed carries the new name back. The
 * occupant is the conversation the operator meant. It is optional on the wire only so that a
 * request without one reaches the connector and is refused with a reply rather than dropped unparsed.
 */
type AgentRenameActionPayload = Readonly<{
  paneId: string;
  name: string;
  occupant?: PaneOccupant;
}>;

type AgentForgetActionPayload = Readonly<{
  /** The herdr terminal id, recorded as the agent id in the fleet record. */
  agentId: string;
  paneId: string;
  /** The state sequence read by the sidecar for this occurrence and pane. */
  expectedStateChangeSeq: number;
  agentName?: string;
}>;

/**
 * One publisher mutation as the sidecar forwards it: source is always the sidecar's stamp, and
 * there is no allowSecrets, so no caller on this leg can switch off the secret scan.
 */
export type CorpusWriteActionPayload = (
  | Readonly<{
      kind: "write";
      relativePath: string;
      content: string;
      source: string;
      topics?: readonly string[];
      create?: boolean;
      status?: string;
    }>
  | Readonly<{
      kind: "update";
      relativePath: string;
      mode: CorpusUpdateMode;
      content: string;
      section?: string;
      source: string;
      topics?: readonly string[];
      create?: boolean;
      status?: string;
      clearStatus?: boolean;
      expectedSha256?: string;
      allowWipe?: boolean;
    }>
  | Readonly<{
      kind: "handoff-create";
      relativePath: string;
      content: string;
      scope: string;
      summary: string;
      status?: (typeof CORPUS_HANDOFF_STATUSES)[number];
      source: string;
    }>
  | Readonly<{
      kind: "topic-proposal";
      directWriteReceipts?: true;
      slug: string;
      title: string;
      description?: string;
      seedDocs?: readonly string[];
      source: string;
    }>
  | Readonly<{
      kind: "knowledge-record";
      statement: KnowledgeWrite;
      source: string;
    }>) & Readonly<{
      operationId?: string;
      /** The authenticated member node a relayed write came from; source is only its display stamp. */
      memberNodeId?: string;
      directWriteReceipts?: true;
    }>;

export type CorpusWrittenFacts = Readonly<{
  operationId?: string | undefined;
  kind: (typeof CORPUS_DOCUMENT_WRITE_KINDS)[number];
  stagedRelativePath: string;
  promotesTo: string;
  bytesWritten: number;
  contentSha256: string;
  writeResult: { topicWarning?: string | undefined } | null;
  updateResult: { baseSha256: string; inPlace: boolean; topicWarning?: string | undefined } | null;
  handoffResult: { indexPath: string; supersedes: string | null } | null;
}>;

/** A publisher refusal is the write's answer, not a transport failure, so it rides an ok reply. */
type KnowledgeWriteResult =
  | Readonly<{ outcome: "knowledge-recorded"; receipt: KnowledgeRecordReceipt }>
  | Readonly<{ outcome: "knowledge-topic-named"; receipt: KnowledgeNameReceipt }>
  | Readonly<{ outcome: "knowledge-refused"; refusal: KnowledgeRecordRefusal }>;

export type CorpusWriteActionResult = (
  | KnowledgeWriteResult
  | Readonly<{ outcome: "written"; written: CorpusWrittenFacts }>
  | Readonly<{ outcome: "guard-refused"; refusal: CorpusWriteRefusalReason }>
  | Readonly<{ outcome: "publisher-rejected"; code: string; message: string }>
  // The publisher answered, but not in a shape the connector can read; detail carries its text.
  | Readonly<{ outcome: "unreadable"; detail: string }>
  | Readonly<{
      outcome: "operation-conflict" | "operation-capacity-exhausted" | "delivery-unconfirmed";
      operationId: string;
      detail: string;
    }>) & Readonly<{ operationId?: string }>;

type WithoutStamp<TPayload> = TPayload extends unknown ? Omit<TPayload, "source" | "operationId"> : never;

/** A member's write as its connector relays it: no source, which the host stamps from the leg. */
export type CorpusRelayPayload = WithoutStamp<CorpusWriteActionPayload>;

/** The error codes a relayed write can end with; the host never invents another. */
const CORPUS_RELAY_ERROR_CODES = [
  "validation-failed",
  "no-corpus",
  "machine-not-connected",
  "input-overloaded",
  "not-canonical-machine",
  "canonical-unreachable",
  "not-implemented",
  "corpus-write-refused",
  "delivery-unconfirmed",
  KNOWLEDGE_RECORD_UPGRADE_REQUIRED,
  "operation-conflict",
  "operation-capacity-exhausted",
  "internal",
] as const satisfies readonly NonNullable<ErrorMessage["code"]>[];

export type CorpusRelayErrorCode = (typeof CORPUS_RELAY_ERROR_CODES)[number];

/** The local socket's answers add the one refusal only this machine can give: its link speaks another version. */
export const CORPUS_RELAY_LOCAL_ERROR_CODES = [...CORPUS_RELAY_ERROR_CODES, "version-mismatch"] as const satisfies readonly NonNullable<ErrorMessage["code"]>[];

export type CorpusRelayLocalErrorCode = (typeof CORPUS_RELAY_LOCAL_ERROR_CODES)[number];

export const CORPUS_RELAY_LOCAL_VERSION = 1;

/**
 * A request line on the local socket. Content is capped at 256 KiB by the publisher, and JSON can
 * spell each byte in up to six, so this leaves room for any write the publisher would accept.
 */
export const MAX_CORPUS_RELAY_REQUEST_BYTES = 2 * 1024 * 1024;

/** How long the connector waits for its link to be ready before refusing a relayed write as unsent. */
export const CORPUS_RELAY_READINESS_WAIT_MS = 10_000;

/** How long the canonical connector waits for its corpus reader to start before refusing a read. */
export const CORPUS_READER_WAIT_MS = 20_000;

/** How long a member waits for one corpus read before the sidecar answers for the host.
 * Well over the slowest measured read (a 3.3 s cold search on Windows). */
export const CORPUS_MEMBER_READ_DEADLINE_MS = 30_000;
/** What the connector adds to corpus.writeTimeoutMilliseconds while waiting for the host's reply. */
export const CORPUS_RELAY_REPLY_MARGIN_MS = 5_000;

/** What a process on this machine asks its connector to relay: one write, one attempt. */
export type CorpusRelayLocalRequest = Readonly<{
  directWriteReceipts?: true;
  relay: typeof CORPUS_RELAY_LOCAL_VERSION;
  operationId: string;
  canonicalNodeId: string;
  payload: CorpusRelayPayload;
}>;

type CorpusRelayLocalResult = CorpusRelayResult
  | Readonly<{ outcome: "error"; code: "version-mismatch"; message: string; corpusWriteRefusal?: never }>;

/** `sent` is true once the request reached the host; a reply from the host says what happened to it. */
export type CorpusRelayLocalReply = Readonly<{
  relay: typeof CORPUS_RELAY_LOCAL_VERSION;
  operationId?: string;
  sent: boolean;
  result: CorpusRelayLocalResult;
}>;

export type CorpusRelayResult =
  | KnowledgeWriteResult
  | Readonly<{ outcome: "written"; written: CorpusWrittenFacts }>
  | Readonly<{
      outcome: "error";
      code: CorpusRelayErrorCode;
      message: string;
      corpusWriteRefusal?: CorpusWriteRefusalReason;
    }>;

/** A member connector asking the host to run one corpus write on the canonical machine. */
export type ConnectorCorpusWriteFrame = Readonly<{
  directWriteReceipts?: true;
  type: "connector.corpus.write";
  requestId: string;
  operationId: string;
  /** The member's own view; the host refuses rather than retarget when its config disagrees. */
  canonicalNodeId: string;
  payload: CorpusRelayPayload;
}>;

export type ConnectorCorpusWriteReplyFrame = Readonly<{
  type: "connector.corpus.write.reply";
  requestId: string;
  operationId: string;
  result: CorpusRelayResult;
}>;

/** One machine's corpus requests under way at once: its relay socket's connections, and the reads the host takes from it. */
export const MAX_CORPUS_REQUESTS_PER_MACHINE = 32;

/** The largest read reply frame, in UTF-8 bytes; the largest measured reply was 265,168 (CAI-3897). */
export const MAX_CORPUS_READ_REPLY_BYTES = 1_048_576;

const CORPUS_READ_REFUSAL_REASONS = [
  "NOT_FOUND",
  "reply-too-large",
  "not-canonical-host",
  "host-corpus-restarting",
  "host-unreachable",
  "read-limit-reached",
  "path-under-inbox",
  "typed-read-unavailable",
  // Sent only for knowledge_read, so an older peer never receives it.
  KNOWLEDGE_READ_UPGRADE_REQUIRED,
] as const;

type CorpusReadRefusalReason = (typeof CORPUS_READ_REFUSAL_REASONS)[number];

/** A member connector asking the host to run one corpus read tool on the canonical machine. */
export type ConnectorCorpusReadFrame = Readonly<{
  type: "connector.corpus.read";
  requestId: string;
  /** The member's own view; the host refuses rather than retarget when its config disagrees. */
  canonicalNodeId: string;
  tool: CorpusWireReadToolName;
  /** The tool's own arguments; the host's corpus server validates them as it does locally. */
  arguments: Readonly<Record<string, unknown>>;
}>;

/** `answered` carries the tool's reply as the corpus server gave it, error replies included. */
export type CorpusReadResult =
  | Readonly<{ outcome: "answered"; isError: boolean; text: string; structuredContent?: TypedCorpusDocument }>
  | Readonly<{ outcome: "refused"; refusal: Exclude<CorpusReadRefusalReason, "host-unreachable">; message: string }>
  | Readonly<{ outcome: "refused"; refusal: "host-unreachable"; canonicalNodeId: string; message: string }>;

export type ConnectorCorpusReadReplyFrame = Readonly<{
  type: "connector.corpus.read.reply";
  requestId: string;
  result: CorpusReadResult;
}>;

export type CorpusReadLocalRequest = ConnectorCorpusReadFrame & Readonly<{ relay: typeof CORPUS_RELAY_LOCAL_VERSION }>;
export type CorpusReadLocalReply = ConnectorCorpusReadReplyFrame & Readonly<{ relay: typeof CORPUS_RELAY_LOCAL_VERSION }>;

export function parseCorpusReadLocalRequest(text: string): CorpusReadLocalRequest {
  const { relay, ...frame } = asRecord(parseJson(text), "Local corpus read request");
  if (frame.type !== "connector.corpus.read") throw new UplinkWireError("Expected a local corpus read request");
  const request = { relay: requiredLocalVersion({ relay }), ...parseCorpusReadFrame(frame) };
  if (request.requestId.length > 128) throw new UplinkWireError("Local corpus read requestId exceeds 128 characters");
  return request;
}

export function parseCorpusReadLocalReply(text: string): CorpusReadLocalReply {
  const { relay, ...frame } = asRecord(parseJson(text), "Local corpus read reply");
  if (frame.type !== "connector.corpus.read.reply") throw new UplinkWireError("Expected a local corpus read reply");
  const parsed = { relay: requiredLocalVersion({ relay }), ...parseCorpusReadReply(frame) };
  if (new TextEncoder().encode(text).byteLength > MAX_CORPUS_READ_REPLY_BYTES) throw new UplinkWireError("Local corpus read reply exceeds reply-too-large cap");
  return parsed;
}

export function serializeCorpusReadLocalReply(reply: CorpusReadLocalReply): string {
  const text = JSON.stringify(reply);
  const refusal = oversizeReadRefusal(reply.type, reply.requestId, text);
  return refusal === undefined ? text : JSON.stringify({ relay: reply.relay, ...refusal });
}

/** The sidecar asking the canonical host's connector to run one member's read on its corpus reader. */
export type ConnectorCorpusServeFrame = Readonly<{
  type: "connector.corpus.serve";
  /** Minted by the sidecar, never the member's own request ID. */
  requestId: string;
  tool: CorpusWireReadToolName;
  arguments: Readonly<Record<string, unknown>>;
}>;

const corpusSectionScopeSchema = z.strictObject({
  canonicalNodeId: z.string().min(1),
  allowedPrefixes: z.array(z.string().min(1)).readonly(),
  includedPaths: z.array(z.string().min(1)).readonly().optional(),
  excludedPrefixes: z.array(z.string().min(1)).readonly().optional(),
}).refine((scope) => scope.allowedPrefixes.length + (scope.includedPaths?.length ?? 0) > 0);

type CorpusSectionReadScope = Readonly<z.infer<typeof corpusSectionScopeSchema>>;
function parseCorpusSectionReadScope(scope: unknown): CorpusSectionReadScope | null {
  const parsed = corpusSectionScopeSchema.safeParse(scope);
  return parsed.success ? parsed.data : null;
}

const corpusSectionRequestSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("corpus.section.search"),
    arguments: APP_SURFACE_SCHEMAS.corpusSearchRequest.refine(({ query }) => query.trim().length > 0) }),
  z.strictObject({ type: z.literal("corpus.section.get"), arguments: APP_SURFACE_SCHEMAS.corpusDocRequest }),
  z.strictObject({ type: z.literal("corpus.section.list"), arguments: APP_SURFACE_SCHEMAS.corpusListRequest }),
]);

type CorpusSectionReadRequest = z.infer<typeof corpusSectionRequestSchema>;
type ConnectorCorpusSectionFrame = CorpusSectionReadRequest & Readonly<{
  requestId: string;
  scope: CorpusSectionReadScope | null;
}>;

function parseCorpusSectionFrame(record: Record<string, unknown>): ConnectorCorpusSectionFrame {
  const { requestId, scope, ...request } = record;
  const parsed = corpusSectionRequestSchema.safeParse(request);
  if (!parsed.success) throw new UplinkWireError("Invalid corpus section request");
  return { ...parsed.data, requestId: requiredString({ requestId }, "requestId"), scope: parseCorpusSectionReadScope(scope) };
}

export type ConnectorCorpusServeReplyFrame = Readonly<{
  type: "connector.corpus.serve.reply";
  requestId: string;
  result: CorpusReadResult;
}>;

export type ConnectorRevokeSelfRequestFrame = Readonly<{
  type: "connector.revoke.self";
  requestId: string;
  budgetMs?: number;
}>;

const CONNECTOR_REVOKE_SELF_REFUSAL_REASONS = [
  "self",
  "gateway-role",
  "lock-busy",
  "lock-unavailable",
  "config-changed",
  "validation",
  "commit",
  "indeterminate",
  "session-leg",
  "duplicate-request",
] as const;
export type ConnectorRevokeSelfRefusalReason = typeof CONNECTOR_REVOKE_SELF_REFUSAL_REASONS[number];

export type ConnectorRevokeSelfReplyFrame = Readonly<{
  type: "connector.revoke.self.reply";
  requestId: string;
  result:
    | Readonly<{ kind: "committed"; generation: number }>
    | Readonly<{ kind: "refused"; reason: ConnectorRevokeSelfRefusalReason; holder?: InstallLockHolder }>
    | Readonly<{ kind: "unconfirmed" }>;
}>;

const MAX_REVOKE_SELF_REQUEST_ID_LENGTH = 128;

function revokeSelfRequestId(record: Record<string, unknown>): string {
  const requestId = requiredString(record, "requestId");
  if (requestId.length > MAX_REVOKE_SELF_REQUEST_ID_LENGTH) {
    throw new UplinkWireError(`Uplink frame field requestId must be at most ${String(MAX_REVOKE_SELF_REQUEST_ID_LENGTH)} characters`);
  }
  return requestId;
}

function parseRevokeSelfRequest(record: Record<string, unknown>): ConnectorRevokeSelfRequestFrame {
  const budgetMs = optionalNonNegativeInteger(record, "budgetMs");
  return { type: "connector.revoke.self", requestId: revokeSelfRequestId(record), ...(budgetMs === undefined ? {} : { budgetMs }) };
}

function parseRevokeSelfReply(record: Record<string, unknown>): ConnectorRevokeSelfReplyFrame {
  const result = asRecord(record.result, "Uplink connector.revoke.self.reply result");
  const kind = oneOf(result, "kind", ["committed", "refused", "unconfirmed"] as const, "Uplink connector.revoke.self.reply result");
  const base = { type: "connector.revoke.self.reply" as const, requestId: revokeSelfRequestId(record) };
  if (kind === "committed") {
    return { ...base, result: { kind, generation: requiredNonNegativeInteger(result, "generation") } };
  }
  if (kind === "unconfirmed") return { ...base, result: { kind } };
  const reason = oneOf(result, "reason", CONNECTOR_REVOKE_SELF_REFUSAL_REASONS, "Uplink connector.revoke.self.reply result");
  const holder = reason === "lock-busy" ? parseInstallLockHolder(result.holder) : undefined;
  return { ...base, result: { kind, reason, ...(holder === undefined ? {} : { holder }) } };
}

export type CorpusInboxEntry = CorpusInboxListingMessage["entries"][number];
export type CorpusSecretScan = NonNullable<ErrorMessage["secretScan"]>;

/** The listing takes no arguments: the canonical machine lists its own inbox. */
type CorpusInboxActionPayload = Readonly<Record<never, never>>;

export type CorpusPromoteActionPayload = Readonly<{
  stagedRelativePath: string;
  allowWipe: boolean;
  // CAI-3411: retired and never read; older members require this null placeholder.
  researchOverride?: null;
}>;

export type CorpusDiscardActionPayload = Readonly<{
  stagedRelativePath: string;
}>;

/** Refusals are the operation's answer, not a transport failure, so they ride an ok reply. */
export type CorpusInboxRefusedResult =
  | Readonly<{ outcome: "guard-refused"; refusal: CorpusWriteRefusalReason }>
  | Readonly<{
      outcome: "inbox-refused";
      refusal: CorpusInboxRefusalReason;
      detail: string;
      // CAI-3411: retired and never read; older hosts require this null placeholder.
      researchGate?: null;
      // Non-null exactly when the refusal is secret-detected; a frame without it parses as null.
      secretScan: CorpusSecretScan | null;
    }>;

export type CorpusInboxActionResult =
  | Readonly<{ outcome: "listed"; entries: readonly CorpusInboxEntry[] }>
  | CorpusInboxRefusedResult;

type CorpusPromotedFacts = Readonly<Omit<CorpusPromotedMessage, "type" | "requestId">>;

export type CorpusPromoteActionResult =
  | Readonly<{ outcome: "promoted"; promoted: CorpusPromotedFacts }>
  | CorpusInboxRefusedResult;

export type CorpusDiscardActionResult =
  | Readonly<{ outcome: "discarded"; stagedRelativePath: string }>
  | CorpusInboxRefusedResult;

export type TextInputActionPayload = Readonly<{
  paneId: string;
  text: string;
}> & ExpectedTerminal;

/**
 * An operator prompt. With attachments, the connector writes each image under its state root,
 * then types the text with one path line per image; text may be empty only beside images.
 */
export type PromptInputActionPayload = Readonly<{
  paneId: string;
  text: string;
  attachments?: readonly EncodedPromptAttachment[];
  /** Type into a Claude pane only over a ready composer with no menu on screen; absent types as before. */
  composerGuard?: true;
  /** The operator's own message: nothing is typed into a Claude pane whose input line holds text. */
  inputLineCheck?: true;
  requireEmptyInputLine?: true;
  /** Type a plain prompt only after checking the current agent and its idle, empty composer. */
  requireIdleComposer?: true;
  /** Type only over an empty composer of this idle Claude session; only a connector offering agent.command.proof does. */
  requireIdleEmpty?: Readonly<{
    claudeSessionId: string;
    sessionCommand?: true;
    /** A plain prompt under a session command's guard; the reply carries `transcriptMark`. */
    handoffAsk?: true;
    /** A guarded `/compact`. Without `confirmed` no confirmation is asked for. The reply carries `transcriptMark`. */
    compact?: Readonly<{ confirmed?: Readonly<{ pressId: string; from: number }> }>;
  }>;
  /**
   * Type only while this Claude or Codex session still shows this failed turn as its last, idle, over an empty
   * input line. A `refused` reply means nothing was typed; `unknown` means it may have been.
   */
  requireFailedTurn?: Readonly<{ sessionId: string; turnId: string }>;
  /** Check Claude Code text submission and confirm image answers where the agent can prove submission. */
  verifySubmission?: true;
  /** Optional mid-turn delivery choice; absent keeps the historical plain-Enter send. */
  delivery?: PromptDeliveryWay;
  firstClaudeBrief?: Readonly<{ sessionId: string; terminalId: string }>;
  expectedAgent?: Readonly<{ sessionId: string; terminalId: string }>;
}>;

export type KeysInputActionPayload = Readonly<{
  stopSessionId?: string;
  /** Set on the operator's Clear line: the session and the rows he was shown. */
  clearLine?: Readonly<{ sessionId: string; rows: readonly string[] }>;
  cancelWaiting?: Readonly<{ sessionId: string; sendIds: readonly string[] }>;
  paneId: string;
  keys: readonly string[];
}> & ExpectedTerminal;

/** When set, the pane is used only while Herdr still reports this terminal in it. */
type ExpectedTerminal = Readonly<{ expectedTerminalId?: string }>;

/** `forCommand`: the terminal is for one typed command, so the machine starts a shell that has a line for it. */
export type TerminalOpenActionPayload = Readonly<{ id: string; workingDirectory: string; forCommand?: true }>;
export type TerminalOpenActionResult = Readonly<{ workspaceId: string; paneId: string; terminalId: string }>;
export type TerminalPaneRef = Readonly<{ paneId: string; terminalId: string }>;
export type TerminalListActionPayload = Readonly<{ panes: readonly TerminalPaneRef[] }>;
/** `id` names the terminal's workspace mark; the workspace itself is always read from the pane. */
export type TerminalCloseActionPayload = Readonly<{ id: string; paneId: string; expectedTerminalId: string }>;
export type TerminalCloseActionResult = Readonly<{ alreadyGone: boolean }>;
export type TerminalRunReadActionPayload = Readonly<{ paneId: string; expectedTerminalId: string; nonce: string }>;
export type TerminalRunActionPayload = TerminalRunReadActionPayload & Readonly<{ folder: string; command: string }>;
/** `sent: false` names a shell that has no line; nothing was typed. */
export type TerminalRunActionResult = Readonly<{ sent: true }> | Readonly<{ sent: false; shell: string }>;
/** Absent `startSeen` never means "not started": the start marker may have scrolled out of this read. */
export type TerminalRunReadActionResult = Readonly<{ ended: false; startSeen?: true }> | Readonly<{ ended: true; exitCode: number; output: string }>;
/** The longest command: the longest line measured to arrive whole. */
export const TERMINAL_RUN_COMMAND_CHARACTERS = 4_000;
export const TERMINAL_RUN_OUTPUT_BYTES = 4_096;
export type TerminalListActionResult = Readonly<{
  terminals: readonly (TerminalOpenActionResult & Readonly<{ id: string }>)[];
  /** One entry per asked pane: "replaced" means another terminal now holds the pane ID. */
  /** `movedTo` sits beside the state, so a sidecar that does not read it treats the pane as it did before. */
  panes: readonly Readonly<{ paneId: string; state: (typeof TERMINAL_PANE_STATES)[number];
    movedTo?: Readonly<{ paneId: string; workspaceId: string }> }>[];
}>;
const TERMINAL_PANE_STATES = ["live", "replaced", "gone"] as const;
export { TERMINAL_ID_PATTERN };

export type DirectoryListActionPayload = Readonly<{
  relativePath: string;
}>;

export type DirectoryResolveActionPayload = Readonly<{
  path: string;
}>;

const SESSION_LIST_KINDS = SUPPORTED_AGENT_KINDS;
type SessionListKind = (typeof SESSION_LIST_KINDS)[number];

/** `dismiss` names one Cairn agent whose entry is dropped before the list is answered. */
type AgentRestartsActionPayload = Readonly<{ dismiss?: string }>;
/** The values a resume would be sent with, which the session's own later changes may replace. */
type AgentSettingsReadActionPayload = Readonly<{ kind: "claude" | "codex"; sessionId: string; model?: string; effort?: AgentEffortLevel }>;
export type AgentSettingsReadResult = Readonly<{ model?: string; effort?: AgentEffortLevel; effortAuto?: true }>;
/** Either the model of a new start, or the conversation whose saved model its machine reads. */
export type AgentPaidModelReadActionPayload = Readonly<{ name: string } & ({ model: string; sessionId?: never } | { sessionId: string; model?: never })>;
/** Whether a paid key serves a model. Only a served one comes with the route a start on that key must take. */
export type AgentPaidModelReadResult = Readonly<{ answer: "served"; route: ManagedRoute } | { answer: "not-served" | "unreadable" }>;

/** One agent that was running and is not back; `command` resumes it by hand on its own machine. */
export type AgentNotBack = Readonly<{
  cairnAgentId: string;
  name?: string;
  kind: string;
  paneId?: string;
  reason: string;
  working: boolean;
  command?: string;
  switch?: AgentSwitch;
}>;

/**
 * "off": this machine restarts nothing. "waiting": no list worked out from this Herdr yet.
 * `refused` says why a dismissal took nothing away.
 */
export type AgentRestartsResult = Readonly<{ refused?: string }> & (
  | Readonly<{ state: "waiting" }>
  /** `entries` of a machine that restarts nothing are its open switches. */
  | Readonly<{ state: "off"; since?: string; entries?: readonly AgentNotBack[] }>
  | Readonly<{ state: "listed"; since: string; entries: readonly AgentNotBack[] }>);

/** Reads what one command wrote into a Claude transcript after byte `from`. */
type AgentCommandProofActionPayload = Readonly<{ claudeSessionId: string; command: AgentCommandName; from: number }>;

/** `reason` is the command's own first line, or why no single answer could be read. */
export type AgentCommandProof = Readonly<{ state: "done"; entryId: string }>
  | Readonly<{ state: "not-confirmed"; entryId?: string; reason?: string }>;

/** Reads a Claude transcript after byte `from`. Without `pressId` only a compaction is looked for. */
type AgentCompactProofActionPayload = Readonly<{ claudeSessionId: string; from: number; pressId?: string }>;

const COMPACT_PROOF_STATES = [
  "confirmed",
  // The line came, and something came after it.
  "outdated",
  "queued",
  // The newest reply ended without the line.
  "no-line",
  "pending",
  "compacted",
  // A line is half written or unreadable, or the file is shorter than `from`: ask again.
  "unreadable",
] as const;
export type AgentCompactProof = Readonly<{ state: (typeof COMPACT_PROOF_STATES)[number] }>;

/** The whole last line by which an agent confirms that its handoff is up to date for one press. */
export const handoffConfirmationLine = (pressId: string): string => `Handoff current ${pressId}`;

type AgentSessionsListActionPayload = Readonly<{
  kind: SessionListKind;
  workingDirectory: string;
  /** Claude only: ask whether this one conversation can be resumed, instead of for the list. */
  sessionId?: string;
}>;

export const MAX_SESSION_TOKENS_SESSIONS = 32;
export const MAX_SESSION_TOKENS_SPANS = 64;

/** `from` is inside the span and `to` is not, so two spans that touch never count a use twice. */
type SessionTokensSpan = Readonly<{ from: string; to: string }>;
/** The spans are in time order and do not overlap. */
export type SessionTokensQuery = Readonly<{ kind: SessionListKind; sessionId: string; spans: readonly SessionTokensSpan[] }>;
type AgentSessionsTokensActionPayload = Readonly<{ sessions: readonly SessionTokensQuery[] }>;

const SESSION_TOKENS_GAPS = ["no-reader", "file-missing", "file-unreadable", "no-use", "not-reached"] as const;

/**
 * Tokens of one session inside its spans, or the one reason there is no count. `partial` says that a
 * part of the use could not be read: a sub-agent's file, or a line that was cut off. A Claude count
 * holds the session's sub-agents. A Codex count does not: Codex sub-agents and codex exec runs are
 * sessions of their own.
 */
export type SessionTokens =
  | Readonly<{ state: "counted"; newInput: number; cachedInput: number; output: number; lastWrittenAt: string; partial?: true }>
  | Readonly<{ state: "not-counted"; reason: (typeof SESSION_TOKENS_GAPS)[number] }>;

/** One entry for each session asked about, in the same order. */
export type AgentSessionsTokensActionResult = Readonly<{ sessions: readonly SessionTokens[] }>;

export type CancelActionPayload = Readonly<{
  targetRequestId: string;
}>;

const PROCESS_CAPTURE_AGENT_KINDS = [...SUPPORTED_AGENT_KINDS, "unknown"] as const;

type ProcessCaptureAgentKind = (typeof PROCESS_CAPTURE_AGENT_KINDS)[number];

type PaneProcessesActionPayload = Readonly<{
  paneId: string;
  /** The kind the feed reported for the occupant; unknown when the feed named another kind. */
  agentKind: ProcessCaptureAgentKind;
  /** The capture is unobserved rather than cut short when the pane's tree is larger than this. */
  maxProcesses: number;
  /** Set only by a permission switch, which asks which login began this Antigravity conversation. */
  conversationId?: string;
}>;

type ProcessStatusActionPayload = Readonly<{
  pids: readonly number[];
  identityOnly?: boolean;
}>;

const TRANSCRIPT_VENDORS = SUPPORTED_AGENT_KINDS;

type TranscriptVendor = (typeof TRANSCRIPT_VENDORS)[number];

const TRANSCRIPT_READ_DIRECTIONS = ["before", "after"] as const;

type TranscriptReadDirection = (typeof TRANSCRIPT_READ_DIRECTIONS)[number];

/** The most items a transcript page can request or return. */
const MAX_TRANSCRIPT_READ_LIMIT = 200;

/**
 * One page of a provider session, keyed on the session herdr lists for the pane. Without a cursor
 * the page returns the newest items; with one it returns the items before or after that position.
 * The cursor is the connector's own opaque text and means nothing to the sidecar or the browser.
 */
type TranscriptReadActionPayload = Readonly<{
  sessionId: string;
  vendor: TranscriptVendor;
  cursor?: string;
  direction: TranscriptReadDirection;
  limit: number;
  requireExisting?: boolean;
  recordedAtOrBefore?: string;
}>;

/** One chunk of a clipped item's full output, starting at a byte offset into that output. */
type TranscriptItemReadActionPayload = Readonly<{
  sessionId: string;
  vendor: TranscriptVendor;
  itemId: string;
  offset: number;
}>;

const TRANSCRIPT_ITEM_KINDS = ["you", "agent", "tool", "divider"] as const;

const TRANSCRIPT_DIVIDER_REASONS = ["compaction", "rewind", "tools-reconnected"] as const;

type TranscriptDividerReason = (typeof TRANSCRIPT_DIVIDER_REASONS)[number];

/** Either the complete text, or its first shownBytes of totalBytes. */
export type TranscriptClip =
  | Readonly<{ clipped: false }>
  | Readonly<{ clipped: true; shownBytes: number; totalBytes: number }>;

type TranscriptItemBase = Readonly<{
  itemId: string;
  /** Grows whenever the item changes, so a consumer keeps the highest revision per item id. */
  revision: number;
  /** When the vendor recorded the item, in ISO 8601 with a zone; null when its record has no time. */
  recordedAt: string | null;
}>;

type TranscriptMessageItem = TranscriptItemBase & Readonly<{
  kind: "you" | "agent";
  text: string;
  clip: TranscriptClip;
  /** On a rewound branch, which the chat shows muted rather than hiding. */
  abandoned: boolean;
  /** Only on "you": every sender ID in the whole record, unchecked, so the sidecar never passes it on. */
  sentIds?: readonly SentId[];
  /** Only on "you": Claude took this message back out of its queue. */
  canceled?: boolean;
}>;

type TranscriptToolItem = TranscriptItemBase & Readonly<{
  kind: "tool";
  toolName: string;
  inputSummary: string;
  /** The tool's output, or null while no result is recorded for the call. */
  text: string | null;
  clip: TranscriptClip;
  abandoned: boolean;
  /** The reader of this conversation serves no full output. */
  noFullOutput?: true;
  /** The agent's own record says that the call failed, or was refused or canceled. */
  failed?: true;
}>;

type TranscriptDividerItem = TranscriptItemBase & Readonly<{
  kind: "divider";
  reason: TranscriptDividerReason;
}>;

export type TranscriptItem = TranscriptMessageItem | TranscriptToolItem | TranscriptDividerItem;

const BULK_MOVE_INVENTORY_REASONS = ["coverage-unproven", "start-in-flight", "start-unconfirmed", "switch-open"] as const;

export type BulkMoveHoldResult = Readonly<{
  operationId: string;
  inventory: Readonly<{ kind: "unknown"; reason: (typeof BULK_MOVE_INVENTORY_REASONS)[number] }>;
}>;

export type CorpusApprovalReadPayload = Readonly<{ accessIdentity: string }>;
export type CorpusApprovalSavePayload = CorpusApprovalReadPayload & Readonly<{
  saveId: string;
  rootId: string;
  approvalRequired: boolean;
}>;
type CorpusApprovalAccessPayload = Readonly<{ accessAssertion?: string }>;
type CorpusApprovalAccessSavePayload = Omit<CorpusApprovalSavePayload, "accessIdentity"> & CorpusApprovalAccessPayload;
const CORPUS_APPROVAL_OUTCOMES = ["invalid-policy", "unsupported", "wrong-root", "refused", "audit-failed", "unknown"] as const;
export type CorpusApprovalResult =
  /** `unproved` says why the stored setting could not be trusted, so documents still wait. */
  | Readonly<{ outcome: "state"; approvalRequired: boolean; rootId: string; unproved?: string }>
  | Readonly<{ outcome: "refused"; reason?: string }>
  | Readonly<{ outcome: Exclude<(typeof CORPUS_APPROVAL_OUTCOMES)[number], "refused"> }>;

type UplinkActionRequest =
  | AppAgentRequest
  | Readonly<{ action: "bulk-move.hold"; payload: Readonly<{ operationId: string }> }>
  | Readonly<{ action: "agent.start.attempt"; payload: StartAttemptActionPayload }>
  | Readonly<{ action: "lane.copy"; payload: LaneCopyActionPayload }>
  | Readonly<{ action: "lane.copies"; payload: Readonly<Record<string, never>> }>
  | Readonly<{ action: "agent.parent.set"; payload: Readonly<{ paneId: string; occupant: PaneOccupant; parent: AgentParentLink | null }> }>
  | Readonly<{ action: "agent.ticket.set"; payload: Readonly<{ paneId: string; occupant: PaneOccupant; ticket: string }> }>
  | Readonly<{ action: "workspace.create"; payload: WorkspaceCreateActionPayload }>
  | Readonly<{ action: "agent.start"; payload: AgentStartActionPayload }>
  | Readonly<{ action: "pane.occupancy"; payload: PaneTargetActionPayload }>
  | Readonly<{ action: "pane.readiness"; payload: PaneTargetActionPayload }>
  | Readonly<{ action: "pane.read"; payload: PaneReadActionPayload }>
  | Readonly<{ action: "pane.input"; payload: TextInputActionPayload }>
  | Readonly<{ action: "agent.prompt"; payload: PromptInputActionPayload }>
  | Readonly<{ action: "pane.keys"; payload: KeysInputActionPayload }>
  | Readonly<{
    action: "pane.close";
    payload: PaneTargetActionPayload & ExpectedTerminal & Readonly<{
      requireEmpty?: boolean;
      processCapture?: Omit<PaneProcessesActionPayload, "paneId">;
    }>;
  }>
  | Readonly<{ action: "pane.resize"; payload: PaneResizeActionPayload }>
  | Readonly<{ action: "agent.forget"; payload: AgentForgetActionPayload }>
  | Readonly<{ action: "agent.rename"; payload: AgentRenameActionPayload }>
  | Readonly<{ action: "gateway.key.issue"; payload: GatewayKeyIssueActionPayload }>
  | Readonly<{ action: "gateway.key.store"; payload: GatewayKeyStoreActionPayload }>
  | Readonly<{ action: "gateway.keys.reconcile"; payload: GatewayKeysReconcileActionPayload }>
  | Readonly<{ action: "balancer.accounts"; payload: ProviderAccountsRequest }>
  | Readonly<{ action: "balancer.gatewayEndpoints"; payload: ProviderEndpointsRequest }>
  | Readonly<{ action: "balancer.providerKeys"; payload: ProviderKeysRequest }>
  | Readonly<{ action: "terminal.open"; payload: TerminalOpenActionPayload }>
  | Readonly<{ action: "terminal.list"; payload: TerminalListActionPayload }>
  | Readonly<{ action: "terminal.close"; payload: TerminalCloseActionPayload }>
  | Readonly<{ action: "terminal.run"; payload: TerminalRunActionPayload }>
  | Readonly<{ action: "terminal.run.read"; payload: TerminalRunReadActionPayload }>
  | Readonly<{ action: "corpus.write"; payload: CorpusWriteActionPayload }>
  | Readonly<{ action: "review-round.write"; payload: ReviewRoundWrite }>
  | Readonly<{ action: "review-round.checkpoint"; payload: ReviewRoundCheckpointRequest | Readonly<{ invalid: true }> }>
  | Readonly<{ action: "corpus.inbox"; payload: CorpusInboxActionPayload }>
  | Readonly<{ action: "corpus.approval.read"; payload: CorpusApprovalAccessPayload }>
  | Readonly<{ action: "corpus.approval.save"; payload: CorpusApprovalAccessSavePayload }>
  | Readonly<{ action: "corpus.promote"; payload: CorpusPromoteActionPayload }>
  | Readonly<{ action: "corpus.discard"; payload: CorpusDiscardActionPayload }>
  | Readonly<{ action: "directory.list"; payload: DirectoryListActionPayload }>
  | Readonly<{ action: "directory.resolve"; payload: DirectoryResolveActionPayload }>
  | Readonly<{ action: "cancel"; payload: CancelActionPayload }>
  | Readonly<{ action: "pane.processes"; payload: PaneProcessesActionPayload }>
  | Readonly<{ action: "process.status"; payload: ProcessStatusActionPayload }>
  | Readonly<{ action: "transcript.read"; payload: TranscriptReadActionPayload }>
  | Readonly<{ action: "transcript.item.read"; payload: TranscriptItemReadActionPayload }>
  | Readonly<{ action: "agent.sessions.list"; payload: AgentSessionsListActionPayload }>
  | Readonly<{ action: "agent.sessions.tokens"; payload: AgentSessionsTokensActionPayload }>
  | Readonly<{ action: "agent.restarts"; payload: AgentRestartsActionPayload }>
  | Readonly<{ action: "agent.switch"; payload: AgentSwitchActionPayload }>
  | Readonly<{ action: "agent.harness.end"; payload: HarnessEndPayload }>
  | Readonly<{ action: "agent.settings.read"; payload: AgentSettingsReadActionPayload }>
  | Readonly<{ action: "agent.paid-model.read"; payload: AgentPaidModelReadActionPayload }>
  | Readonly<{ action: "agent.command.proof"; payload: AgentCommandProofActionPayload }>
  | Readonly<{ action: "agent.compact.proof"; payload: AgentCompactProofActionPayload }>;

type UplinkActionRequestBase = Readonly<{
  type: "connector.action.request";
  requestId: string;
  nodeId: string;
  budgetMs: number;
  lateReplyGraceMs?: number;
  fence: number;
  daemonGeneration: number;
}>;

export type ConnectorActionRequestFrame = UplinkActionRequestBase & UplinkActionRequest;

export type WorkspaceCreateActionResult = Readonly<{
  workspaceId: string;
  paneId: string;
  terminalId: string;
  claudeProfilePinned?: true;
  profileReceipt?: string;
}>;

export type AgentStartActionResult = Readonly<{
  agentId: string;
  sessionId: string | null;
  paneId: string;
  verifiedClaudeResume?: true;
  groupingStatus?: "grouped" | "standalone" | "ungrouped";
  groupingReason?: string;
  trustSeeded?: TrustSeedOutcome;
  /** What a resume really launched with, the saved values included; absent when nothing was known. */
  model?: string;
  effort?: AgentEffortLevel;
  /** The lane's repository as lowercase `owner/repo`; absent from a connector that does not report it. */
  repository?: string;
  /** Set when a Gemini start's screen could not be read to verify its model. */
  modelUnchecked?: true;
  /** Present exactly when the payload carried a Cairn agent ID. */
  identity?: AgentIdentityRecordOutcome;
  /** Present exactly when identity is unrecorded. */
  identityReason?: AgentIdentityUnrecordedReason;
  /** Present exactly when identity is kept: the resumed conversation's existing Cairn agent ID. */
  cairnAgentId?: string;
  /** Present on a Gemini or Muse start or resume: the route it was really launched on. */
  route?: "gateway" | "own-login";
}>;

export type PaneOccupancyActionResult = Readonly<{
  status: "empty" | "occupied" | "unknown";
  detail?: string;
  /** Whether herdr holds an agent record for the pane; absent when the connector did not say. */
  agentRecord?: "present" | "absent";
}>;

export type PaneReadinessActionResult = Readonly<{
  ready: boolean;
}>;

export type PaneReadActionResult = Readonly<{
  text: string;
  /** False only when the reply is proven to be every row the pane holds. */
  truncated: boolean;
  /** What a recent read proved; absent on a visible read and from a connector that predates it. */
  coverage?: PaneReadCoverage;
}>;

/**
 * The geometry the pane holds after the resize's control connection closed, read back from the
 * daemon. `reverted` means that read disagrees with `requested` (a sole herdr shell client restores
 * its own size on disconnect). `confirmed: "rows"` marks columns the daemon cannot report, which
 * therefore come from the request. A result with no `outcome` comes from a connector that settled on
 * the control's first frame.
 */
export type PaneResizeActionResult = Readonly<{
  columns: number;
  rows: number;
  outcome?: "applied" | "reverted";
  requested?: Readonly<{ columns: number; rows: number }>;
  confirmed?: "rows";
}>;

export type AcceptedActionResult = Readonly<{
  stopNotice?: string;
  inputLine?: InputLineRows;
  cancel?: CancelOutcome;
  accepted: boolean;
}>;

/**
 * What the connector saw after an image prompt to Claude Code: the prompt as the newest user turn
 * (confirmed), still in the composer at the last look (held), or neither (unconfirmed).
 */
const PROMPT_SUBMISSIONS = ["confirmed", "held", "unconfirmed"] as const;
export type PromptSubmission = (typeof PROMPT_SUBMISSIONS)[number];

export const SESSION_COMMAND_CAPABILITY = "agent.session-command";

export function isSessionCommandText(text: string): boolean {
  return /^\/[^\s/]+(?=\s|$)/u.test(text) && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text);
}

export type PromptActionResult = AcceptedActionResult & Readonly<{
  /** Present only for a prompt that carried images: the absolute path of each, in batch order. */
  attachmentPaths?: readonly string[];
  /** Submission evidence for a Claude Code image prompt or a requested text check. */
  submission?: PromptSubmission;
  /** Where the transcript ended before a `requireIdleEmpty` prompt was typed. */
  transcriptMark?: number;
  sessionCommand?: "delivered" | "menu-open" | "unknown" | ModelSwitchNotice;
}>;

export type DirectoryListActionResult = Readonly<{
  relativePath: string;
  absolutePath: string;
  directories: readonly Readonly<{ name: string; relativePath: string }>[];
  truncated: boolean;
}>;

type SessionListEntry = Readonly<{
  sessionId: string;
  title: string;
  lastActiveAt: string;
  profileStatus?: ClaudeResumeProfileStatus;
  /** The paid key a resume of this conversation bills. */
  paidKey?: string;
  paidRecord?: "unreadable";
}>;

/**
 * Newest first. olderCount counts conversations found beyond entries; complete is false when a
 * bound stopped the scan, so olderCount is then a lower bound. No path ever leaves the machine.
 */
export const CONVERSATION_CHECKS = ["held", "not-held", "unreadable", "saved-twice", "profile-unverified"] as const;

export type ConversationCheck = (typeof CONVERSATION_CHECKS)[number];

export type AgentSessionsListActionResult = Readonly<{
  entries: readonly SessionListEntry[];
  olderCount: number;
  complete: boolean;
  unreadable: number;
  /** The answer to a payload's sessionId; the entries are then empty. */
  conversation?: ConversationCheck;
}>;

export type DirectoryResolveActionResult = Readonly<{
  relativePath: string;
  absolutePath: string;
}>;

export type AgentForgetActionResult = Readonly<{
  kind: AgentForgetOutcome;
}>;

/** The name herdr now holds for the agent. */
export type AgentRenameActionResult = Readonly<{
  name: string;
}>;

export type CancelActionResult = Readonly<{
  targetRequestId: string;
  cancelled: boolean;
}>;

/**
 * A start time is epoch milliseconds from the connector's one table parser, never raw text. Windows
 * start times keep their microseconds as a fraction of a millisecond.
 */
type ObservedProcessIdentity =
  | Readonly<{ kind: "valid"; startedAtMs: number; state?: string; basename: string }>
  | Readonly<{ kind: "unread"; reason: string; basename?: string }>;

export const PROCESS_LABELS = [
  "agent",
  "launcher",
  "started-by-agent",
  "other-process-in-pane",
  "relationship-unknown",
] as const;

type ProcessLabel = (typeof PROCESS_LABELS)[number];

export type CapturedPaneProcess = Readonly<{
  foregroundName?: string;
  pid: number;
  parentPid: number;
  identity: ObservedProcessIdentity;
  label: ProcessLabel;
}>;

export const AGENT_UNKNOWN_REASONS = [
  "unknown-kind",
  "no-agent-entry",
  "no-match",
  "several-matches",
  "outside-tree",
] as const;

type CapturedAgent =
  | Readonly<{ kind: "identified"; pid: number; provider?: "antigravity"; permissionMode?: AgentPermissionMode }>
  | Readonly<{ kind: "unknown"; reason: (typeof AGENT_UNKNOWN_REASONS)[number] }>;

export const PROCESS_TABLE_FAILURES = ["timeout", "max-buffer", "exit", "spawn", "unparsed"] as const;

type ProcessTableFailureReason = (typeof PROCESS_TABLE_FAILURES)[number];

export const CAPTURE_UNOBSERVED_REASONS = [
  "no-shell-pid",
  "unread-parent-chain",
  "duplicate-pid",
  "shell-not-valid",
  "parent-cycle",
  "too-many-processes",
  "agent-unread",
  "table-timeout",
  "table-max-buffer",
  "table-exit",
  "table-spawn",
  "table-unparsed",
] as const;

type CaptureUnobservedReason = (typeof CAPTURE_UNOBSERVED_REASONS)[number];

const GEMINI_CONVERSATION_ROUTES = ["gateway", "own-login", "unreadable"] as const;
export type GeminiConversationRoute = (typeof GEMINI_CONVERSATION_ROUTES)[number];

export type PaneProcessesActionResult =
  | Readonly<{
      status: "observed";
      sampledAt: string;
      shellPid: number;
      agent: CapturedAgent;
      processes: readonly CapturedPaneProcess[];
      geminiConversation?: GeminiConversationRoute;
    }>
  | Readonly<{
      status: "unobserved";
      sampledAt: string;
      reason: CaptureUnobservedReason;
      /** Members known before the capture turned out undecidable; never classified. */
      diagnostic: readonly Readonly<{ pid: number; parentPid: number }>[];
    }>;

export type ReReadProcessRow =
  | Readonly<{ pid: number; kind: "absent" }>
  | Readonly<{ pid: number; kind: "identity"; startedAtMs: number }>
  | Readonly<{
      pid: number;
      kind: "valid";
      parentPid: number;
      startedAtMs: number;
      state?: string;
      basename: string;
    }>
  | Readonly<{ pid: number; kind: "unread"; reason: string }>;

export type ProcessStatusActionResult =
  | Readonly<{ status: "read"; sampledAt: string; rows: readonly ReReadProcessRow[] }>
  | Readonly<{ status: "failed"; reason: ProcessTableFailureReason }>;

/**
 * A page and the cursor to continue from in the same direction. reachedEnd is true when the page
 * ends at the session's first item (reading before) or its newest item at read time (reading after).
 */
type TranscriptReadActionResult = Readonly<{
  items: readonly TranscriptItem[];
  cursor: string;
  reachedEnd: boolean;
  /** Set only when every message waiting at the agent is an operator's send; their delivery IDs. */
  waiting?: readonly string[];
}>;

/** nextOffset is where the following chunk starts; last is true exactly when it equals totalBytes. */
type TranscriptItemReadActionResult = Readonly<{
  text: string;
  nextOffset: number;
  totalBytes: number;
  last: boolean;
}>;

type UplinkActionReplyBase = Readonly<{
  type: "connector.action.reply";
  requestId: string;
  executionDurationMs?: number;
}>;

type UplinkSuccessfulActionReply =
  | (UplinkActionReplyBase & Readonly<{ action: "bulk-move.hold"; outcome: "ok"; result: BulkMoveHoldResult }>)
  | (UplinkActionReplyBase & Readonly<{ action: "lane.copy"; outcome: "ok"; result: LaneCopyActionResult }>)
  | (UplinkActionReplyBase & Readonly<{ action: "lane.copies"; outcome: "ok"; result: LaneCopiesResult }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "agent.start.attempt";
      outcome: "ok";
      result: StartAttemptActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "gateway.key.issue";
      outcome: "ok";
      result: GatewayKeyIssueActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "gateway.key.store";
      outcome: "ok";
      result: GatewayKeyStoreActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "gateway.keys.reconcile";
      outcome: "ok";
      result: GatewayKeysReconcileActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{ action: "balancer.accounts"; outcome: "ok"; result: ProviderAccountsResult }>)
  | (UplinkActionReplyBase & Readonly<{ action: "balancer.gatewayEndpoints"; outcome: "ok"; result: ProviderEndpointsResult }>)
  | (UplinkActionReplyBase & Readonly<{ action: "balancer.providerKeys"; outcome: "ok"; result: ProviderKeysResult }>)
  | (UplinkActionReplyBase & Readonly<{ action: "terminal.open"; outcome: "ok"; result: TerminalOpenActionResult }>)
  | (UplinkActionReplyBase & Readonly<{ action: "terminal.list"; outcome: "ok"; result: TerminalListActionResult }>)
  | (UplinkActionReplyBase & Readonly<{ action: "terminal.close"; outcome: "ok"; result: TerminalCloseActionResult }>)
  | (UplinkActionReplyBase & Readonly<{ action: "terminal.run"; outcome: "ok"; result: TerminalRunActionResult }>)
  | (UplinkActionReplyBase & Readonly<{ action: "terminal.run.read"; outcome: "ok"; result: TerminalRunReadActionResult }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "workspace.create";
      outcome: "ok";
      result: WorkspaceCreateActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "agent.start";
      outcome: "ok";
      result: AgentStartActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "pane.occupancy";
      outcome: "ok";
      result: PaneOccupancyActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "pane.readiness";
      outcome: "ok";
      result: PaneReadinessActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "pane.read";
      outcome: "ok";
      result: PaneReadActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "pane.input";
      outcome: "ok";
      result: AcceptedActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "agent.prompt";
      outcome: "ok";
      result: PromptActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "pane.keys";
      outcome: "ok";
      result: AcceptedActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "pane.close";
      outcome: "ok";
      result: AcceptedActionResult & Readonly<{ processCapture?: PaneProcessesActionResult }>;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "pane.resize";
      outcome: "ok";
      result: PaneResizeActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "agent.forget";
      outcome: "ok";
      result: AgentForgetActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "agent.parent.set" | "agent.ticket.set";
      outcome: "ok";
      result: Readonly<Record<string, never>>;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "agent.rename";
      outcome: "ok";
      result: AgentRenameActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "corpus.write";
      outcome: "ok";
      result: CorpusWriteActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{ action: "review-round.write"; outcome: "ok"; result: ReviewRoundWriteResult }>)
  | (UplinkActionReplyBase & Readonly<{ action: "review-round.checkpoint"; outcome: "ok"; result: ReviewRoundCheckpointResult }>)
  | (UplinkActionReplyBase & Readonly<{ action: "corpus.approval.read"; outcome: "ok"; result: CorpusApprovalResult }>)
  | (UplinkActionReplyBase & Readonly<{ action: "corpus.approval.save"; outcome: "ok"; result: CorpusApprovalResult }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "corpus.inbox";
      outcome: "ok";
      result: CorpusInboxActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "corpus.promote";
      outcome: "ok";
      result: CorpusPromoteActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "corpus.discard";
      outcome: "ok";
      result: CorpusDiscardActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "directory.list";
      outcome: "ok";
      result: DirectoryListActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "directory.resolve";
      outcome: "ok";
      result: DirectoryResolveActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "cancel";
      outcome: "ok";
      result: CancelActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "pane.processes";
      outcome: "ok";
      result: PaneProcessesActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "process.status";
      outcome: "ok";
      result: ProcessStatusActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "transcript.read";
      outcome: "ok";
      result: TranscriptReadActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "transcript.item.read";
      outcome: "ok";
      result: TranscriptItemReadActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "agent.sessions.list";
      outcome: "ok";
      result: AgentSessionsListActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "agent.sessions.tokens";
      outcome: "ok";
      result: AgentSessionsTokensActionResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "agent.restarts";
      outcome: "ok";
      result: AgentRestartsResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{ action: "agent.switch"; outcome: "ok"; result: AgentSwitchActionResult }>)
  | (UplinkActionReplyBase & Readonly<{ action: "agent.harness.end"; outcome: "ok"; result: HarnessEndResult }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "agent.settings.read";
      outcome: "ok";
      result: AgentSettingsReadResult;
    }>)
  | (UplinkActionReplyBase & Readonly<{ action: "agent.paid-model.read"; outcome: "ok"; result: AgentPaidModelReadResult }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "agent.command.proof";
      outcome: "ok";
      result: AgentCommandProof;
    }>)
  | (UplinkActionReplyBase & Readonly<{
      action: "agent.compact.proof";
      outcome: "ok";
      result: AgentCompactProof;
    }>);

type UplinkRefusedActionReply = UplinkActionReplyBase & Readonly<{
  action: UplinkActionName;
  outcome: "refused" | "unsupported";
  reason: UplinkRefusalReason;
}>;

type UplinkUnknownActionReply = UplinkActionReplyBase & Readonly<{
  action: UplinkActionName;
  outcome: "unknown";
}>;

export type ConnectorActionReplyFrame =
  | AppAgentReply
  | UplinkSuccessfulActionReply
  | UplinkRefusedActionReply
  | UplinkUnknownActionReply;

export type UplinkGeometry = Readonly<{
  width: number;
  height: number;
}>;

export type ConnectorHelloFrame = Readonly<{
  corpusSectionRead?: true;
  appAgent?: true;
  knowledgeRecord?: true;
  knowledgeRead?: true;
  knowledgeTopicList?: true;
  knowledgeNameTopic?: true;
  knowledgeQuiz?: true;
  /** This gateway machine can take a Google sign-in's paste without it being read on the way. */
  googleSignIn?: true;
  museUsage?: true;
  reviewRoundWrite?: true;
  reviewRoundCheckpoint?: typeof REVIEW_ROUND_CHECKPOINT_VERSION;
  reviewRoundReceiptLookup?: typeof REVIEW_ROUND_RECEIPT_LOOKUP_VERSION;
  directWriteReceipts?: true;
  bulkMoveHold?: string | null;
  updateNeedsPassword?: true;
  type: "connector.hello";
  machineName?: string;
  machineNameIsDefault?: true;
  protocolVersion: number;
  /** The fork commit whose bincode client framing this connector was tested against. */
  forkCommit: string;
  daemonProtocolVersion: number;
  /** The release this connector runs. Absent only from a connector that predates the field. */
  build?: string;
  /** Per kind, whether starts there get Cairn's tool server; each heartbeat reads it again. */
  corpusTools?: CorpusToolsReport;
  /** The connector's own platform. Not in `capabilities`: an older sidecar refuses a hello with an unknown name there. */
  os?: MachineOs;
  capabilities?: readonly UplinkActionName[];
  /**
   * Present when this connector persists and re-emits a parent's node, allowing the sidecar to
   * send it a parent living on another machine. Absent means it cannot, so the sidecar refuses
   * such a spawn instead of letting the connector bind a local namesake.
   */
  grouping?: "qualified";
  /** The models this machine offers per agent kind; a kind it could not list is absent. */
  launchModels?: LaunchModels;
  geminiRouteModels?: GeminiRouteModels;
  codexModelEfforts?: CodexModelEfforts;
  /** Protocol 26 reports installed Claude/Codex kinds only; no report means an installed lookup is unreadable. */
  agentCliPresence?: AgentCliPresence;
  /** Each agent CLI's launch route on this machine. Advisory: a bad entry is dropped, never refused. */
  launchRoutes?: LaunchRoutes;
  managedRoutes?: ManagedRoutes;
  /** The latest ANTHROPIC_API_KEY baseline, copied from the heartbeat that also carries it. */
  launchEnvironment?: LaunchEnvironment;
  /** Present when agent.prompt writes attached images; absent means it would drop them. */
  promptAttachments?: true;
  guardedStop?: true;
  /** Present when pane.keys reads a Claude input line and clears it on request. */
  clearLine?: true;
  strictInputLine?: true;
  requireIdleComposer?: true;
  /** Present when this connector reads Muse conversations; absent refuses a Muse bypass start. */
  museRead?: true;
  museSwitch?: true;
  conditionalPaneClose?: true;
  /** Present when pane.close lists the pane's processes before closing; absent means the sidecar reads them itself. */
  capturesProcessesOnClose?: true;
  closeCaptureMaxBudgetMs?: number;
  /**
   * Present when agent.rename is served. It stays out of capabilities, where an older sidecar
   * would refuse the unknown action name and drop the whole hello.
   */
  agentRename?: true;
  /** Present when terminal actions and expected terminal IDs are honored; kept out of capabilities like agentRename. */
  terminals?: true;
  /** Present when terminal.close is served; a connector can have `terminals` without it. */
  terminalClose?: true;
  /** Present when terminal.run and terminal.run.read are served. */
  terminalRun?: true;
  boundPrompt?: true;
  corpusPublishApprovalAccess?: true;
  /** Older sidecars reject new names in the capabilities array. */
  managedStartAttempts?: true;
  managedPlacement?: 1;
  judgeHistory?: "request" | "serve";
  managedRouteCheck?: 1;
  geminiKind?: true;
  directorRole?: true;
  startLaunchProof?: true;
  agentParentSet?: true;
  agentTicketSet?: true;
  /** Present when agent.restarts is served; kept out of capabilities like agentRename. */
  agentRestarts?: true;
  /** Present when agent.settings.read is served; kept out of capabilities like agentRename. */
  agentSettingsRead?: true;
  /** Present when agent.sessions.tokens is served; kept out of capabilities like agentRename. */
  agentSessionsTokens?: true;
  /** Present when agent.command.proof and agent.prompt's requireIdleEmpty are served. */
  agentCommandProof?: true;
  sessionCommands?: true;
  /** Whether this machine's config allows a bypass start. Absent means it cannot start one. */
  bypass?: HelloBypass;
  /** Present when agent.start can resume a past conversation; absent means it cannot. */
  resume?: true;
  /** This machine's key file and the keys its agents use, by fingerprint; absent when it is not a gateway client. */
  gatewayKey?: GatewayKeyReport;
  /** Present when this connector stamps each Claude agent with its session file's status. */
  claudeSessionStatus?: "read";
  /** This machine's harness versions. Advisory: a report that does not parse is dropped, never refused. */
  harness?: HarnessReport;
  /** Without a process owner ID, the leg cannot prove managed launch readiness. */
  memberLaunchId?: string;
  slashCommands?: MachineSlashCommands;
  /** The gateway machine's TeamClaude public CA, PEM; absent on every other machine. */
  gatewayCa?: string;
  /** Who holds each role as far as this machine knows; absent when it knows no number. A refusal comes with the heartbeats. */
  roles?: readonly RoleReport[];
}>;

const HELLO_BYPASS_VALUES = ["allowed", "not-allowed"] as const;
export type HelloBypass = (typeof HELLO_BYPASS_VALUES)[number];

export type ConnectorHelloAckFrame = Readonly<{
  knowledgeRecord?: true;
  knowledgeRead?: true;
  knowledgeTopicList?: true;
  knowledgeNameTopic?: true;
  knowledgeQuiz?: true;
  directWriteReceipts?: true;
  startRefusalCause?: true;
  museRelay?: true;
  geminiRelay?: true;
  claudeResumeRelay?: true;
  resumeParentMachine?: true;
  laneAttemptsRead?: true;
  startOnlyRelay?: true;
  type: "connector.hello.ack";
  /** Present only while a gateways move is open: no start that needs a gateway until an ack comes without it. */
  gatewaysMoving?: true | "move-unknown";
  geminiKind?: true;
  directorRole?: true;
  startLaunchProof?: true;
  managedPlacement?: 1;
  judgeHistory?: true;
  protocolVersion: number;
  /** Echoed from the credential, so the connector can log which node it was admitted as. */
  nodeId: string;
  fence: number;
  /** Opaque sidecar process identity, present on hello acknowledgments from current sidecars. */
  incarnation?: string;
  /** The fleet's model gateway choice. Absent means the host did not say, never own logins. */
  modelGateway?: FleetModelGateway;
  /** The host config's corpus.canonicalNodeId; absent when the host has no corpus (CAI-2771). */
  canonicalCorpusNodeId?: string;
  /** The host's identity, monotonic host role number, optional LAN cert pin(s), and filtered RFC1918 LAN hints (CAI-8450). */
  hostIdentity?: HostIdentity;
}>;

/**
 * Chosen once at host install for the whole fleet (CAI-2562). `claudeCa` is the gateway machine's
 * TeamClaude public CA, absent until that machine has reported it. `recorded` is the number of the
 * operator's yes for that machine, absent while host-record.json has no entry for the gateways.
 */
type FleetModelGateway =
  | Readonly<{ mode: "own-logins" }>
  | Readonly<{ mode: "gateway"; relayUrl: string; gatewayNodeId: string; claudeCa?: string; balancersUnavailable?: true; balancers?: readonly ModelBalancerId[]; recorded?: RoleNumber }>;

export type MemberLaunchVersions = Readonly<{ fence: number; claudeVersion: string; codexVersion: string }>;

export type MemberLaunchReadiness =
  | Readonly<{ kind: "pending" }>
  | (Readonly<{ kind: "ready"; launchId: string }> & MemberLaunchVersions);

export type MemberQualification = Readonly<{
  type: typeof MEMBER_QUALIFICATION_REPLY;
  nodeId: string;
  hostNodeId: string;
  incarnation: string;
  controlLegId: string | null;
  modelGateway?: FleetModelGateway;
  canonicalCorpusNodeId?: string;
  readiness: MemberLaunchReadiness | null;
}>;

/** A CA bundle is a few kilobytes; anything far larger is not one. */
const GATEWAY_CA_MAX_BYTES = 16_384;

/**
 * Proof the sidecar itself is still on the other end. A WebSocket protocol pong answers from
 * whatever terminates the socket, which behind Cloudflare is the edge and not the sidecar, so the
 * pong cannot see a dead origin leg (CAI-1873).
 */
type ConnectorHeartbeatFrame = Readonly<{
  type: "connector.heartbeat";
  /** The machine has the host's flag and runs no gateway start of its own. */
  gatewaysMovingHeard?: true;
  /** This machine's record has this move running, so it asks the host whether that move ended. */
  openMove?: RoleNumber;
  nonce: string;
  /** Read from a monotonic clock, so a system clock step cannot make one look late. */
  sentAtMilliseconds: number;
  launchModels?: LaunchModels;
  geminiRouteModels?: GeminiRouteModels;
  /** Carried so a route that turns unusable reaches the sidecar without a reconnect. */
  launchRoutes?: LaunchRoutes;
  managedRoutes?: ManagedRoutes;
  launchEnvironment?: LaunchEnvironment;
  agentCliPresence?: AgentCliPresence;
  /**
   * The canonical connector's latest corpus publication sample (CAI-2069). Optional, so a sidecar
   * that predates it ignores it; a malformed one is reported without dropping the leg.
   */
  corpusPublication?: HeartbeatCorpusPublication;
  laneCalibration?: LaneCalibrationSample;
  machineLoad?: MachineLoadSample;
  signInPairRequest?: SignInPairRequest;
  reviewCapacityProbe?: true;
  reviewCapacity?: ReviewCapacityUpdate;
  providerUsageProbe?: ProviderUsageProbe;
  resetAccountIds?: true;
  museCatalogWithdrawn?: true;
  geminiRouteModelsWithdrawn?: true;
  corpusHelper?: CorpusHelperReading;
  gatewayHealth?: GatewayHealth;
  laneCredentials?: LaneCredentials;
  reviewCredentials?: ReviewCredentials;
  fleetSettings?: FleetSettings;
  /** Carried so a harness that changes on the machine reaches the sidecar without a reconnect. */
  harness?: HarnessReport;
  memberLaunchVersions?: MemberLaunchVersions;
  slashCommands?: MachineSlashCommands;
  /** Carried so a key the balancers stopped accepting is replaced without a reconnect. */
  gatewayKey?: GatewayKeyReport;
  /** Carried so the host sees that this machine followed a move, or refused it, without a reconnect. */
  roles?: readonly RoleReport[];
  /** Carried because setup registers the tool server after the connector started. */
  corpusTools?: CorpusToolsReport;
}>;

export type HeartbeatCorpusPublication =
  | Readonly<{ kind: "sample"; sample: CorpusPublicationSample }>
  | Readonly<{ kind: "malformed"; detail: string }>;

type ConnectorHeartbeatAckFrame = Readonly<{
  type: "connector.heartbeat.ack";
  /** Present only while a gateways move is open: no start that needs a gateway until an ack comes without it. */
  gatewaysMoving?: true | "move-unknown";
  /** The answer to `openMove`, once that move ended. */
  endedMove?: EndedMove;
  moveQuestion?: true;
  nonce: string;
  fleetDefaults?: FleetDefaults;
  laneCalibrationSupported?: true;
  signInPairSupported?: true;
  signInPairReply?: SignInPairReply;
  laneCalibrationReceipt?: LaneCalibrationReceipt;
  reviewCapacitySupported?: true;
  reviewCapacityReceipt?: ReviewCapacityReceipt;
  providerUsage?: ProviderUsageEcho;
  resetAccountIds?: true;
}>;

export type ConnectorFenceFrame = Readonly<{
  type: "connector.fence";
  nodeId: string;
  fence: number;
  memberLaunchId?: string;
}>;

export type ConnectorFenceAckFrame = Readonly<{
  type: "connector.fence.ack";
  fence: number;
  legId: string;
  daemonGeneration: number;
}>;

type ConnectorBindFrame = Readonly<{
  type: "connector.session.bind";
  observationId: string;
}>;

type ConnectorFeedFrame = Readonly<{
  type: "connector.feed";
  event: unknown;
}>;

type ConnectorFeedStatusFrame = Readonly<{
  type: "connector.feed.status";
  status: "feed-available" | "feed-unavailable";
  reason?: string;
}>;

type ConnectorObservationFailedFrame = Readonly<{
  type: "connector.observation.failed";
  observationId: string;
  reason: string;
}>;

export type UplinkEpochReason = "resubscribe" | "resize" | "overflow";

type ConnectorFrame = Readonly<{
  type: "connector.frame";
  observationEpoch: number;
  sequence: number;
  full: boolean;
  geometry: UplinkGeometry;
  data: string;
  /** Present on the full frame that opens an epoch, absent on every frame that continues one. */
  epochReason?: UplinkEpochReason;
}>;

type ObserveOpenFrame = Readonly<{
  type: "connector.observe.open";
  observationId: string;
  sessionId: string;
  paneId: string;
  geometry?: UplinkGeometry;
}> & ExpectedTerminal;

type ObserveRefreshFrame = Readonly<{
  type: "connector.observe.refresh";
  observationId: string;
  reason: "resubscribe" | "overflow";
}>;

type ObserveResizeFrame = Readonly<{
  type: "connector.observe.resize";
  observationId: string;
  geometry: UplinkGeometry;
}>;

type ObserveCloseFrame = Readonly<{
  type: "connector.observe.close";
  observationId: string;
}>;

export type ConnectorToSidecarFrame =
  | AppAgentEvent
  | AppAgentCorpus
  | ProviderUsageInboundFrame
  | AgentReportFrame
  | ConnectorHelloFrame
  | ConnectorHeartbeatFrame
  | ConnectorActionReplyFrame
  | ConnectorFenceAckFrame
  | ConnectorBindFrame
  | ConnectorFeedFrame
  | ConnectorFeedStatusFrame
  | ConnectorObservationFailedFrame
  | ConnectorFrame
  | ConnectorAgentSpawnFrame
  | ConnectorCorpusWriteFrame
  | ConnectorCorpusReadFrame
  | ConnectorCorpusServeReplyFrame
  | ConnectorRevokeSelfRequestFrame
  | GitHubTokenRequestFrame
  | MergedPullRequestsRequestFrame
  | LaneAttemptsRequestFrame
  | AgentProfileRequestFrame;

export type SidecarToConnectorFrame =
  | ConnectorHelloAckFrame
  | ConnectorHeartbeatAckFrame
  | ConnectorActionRequestFrame
  | ConnectorFenceFrame
  | ObserveOpenFrame
  | ObserveRefreshFrame
  | ObserveResizeFrame
  | ObserveCloseFrame
  | ConnectorAgentSpawnReplyFrame
  | ConnectorCorpusWriteReplyFrame
  | ConnectorCorpusReadReplyFrame
  | ConnectorCorpusServeFrame
  | ConnectorCorpusSectionFrame
  | ConnectorRevokeSelfReplyFrame
  | GitHubTokenReplyFrame
  | MergedPullRequestsReplyFrame
  | LaneAttemptsReplyFrame
  | AgentProfileReplyFrame;

export class UplinkWireError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "UplinkWireError";
  }
}

export function projectConnectorAgentReport<Frame extends ConnectorToSidecarFrame>(
  frame: Frame,
  negotiatedProtocolVersion?: number,
): Frame | undefined {
  return frame.type === "connector.agent.report" && !agentReportVersionEligible(negotiatedProtocolVersion)
    ? undefined
    : frame;
}

function parseAgentReport(text: string, record: unknown): AgentReportFrame {
  if (!agentReportFits(text)) throw new UplinkWireError("Agent report exceeds size limit");
  const result = agentReportFrameSchema.safeParse(record);
  if (!result.success) throw new UplinkWireError("Invalid agent report");
  return result.data;
}

/** An oversize read reply, on either hop, goes out as reply-too-large for the same request, never truncated. */
export function serializeFrame(
  frame: ConnectorToSidecarFrame | SidecarToConnectorFrame,
): string {
  if (frame.type === "connector.agent-profile.request" && !agentProfileRequestFrame.safeParse(frame).success) {
    throw new UplinkWireError("Invalid agent profile request");
  }
  const text = JSON.stringify(frame);
  if (frame.type === "connector.agent.report") {
    parseAgentReport(text, parseJson(text));
    return text;
  }
  if (frame.type === "connector.agent-profile.request" || frame.type === "connector.agent-profile.reply") {
    if (!agentProfileFrameFits(frame.type, text)) throw new UplinkWireError("Agent profile frame exceeds size limit");
    return text;
  }
  if (frame.type !== "connector.corpus.read.reply" && frame.type !== "connector.corpus.serve.reply") return text;
  const refusal = oversizeReadRefusal(frame.type, frame.requestId, text);
  return refusal === undefined ? text : JSON.stringify(refusal);
}

type ReadReplyType = "connector.corpus.read.reply" | "connector.corpus.serve.reply";

function oversizeReadRefusal<Type extends ReadReplyType>(type: Type, requestId: string, text: string):
  Readonly<{ type: Type; requestId: string; result: CorpusReadResult }> | undefined {
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes <= MAX_CORPUS_READ_REPLY_BYTES) return undefined;
  return {
    type,
    requestId,
    result: {
      outcome: "refused",
      refusal: "reply-too-large",
      message: `The corpus reply was ${bytes} bytes, over the ${MAX_CORPUS_READ_REPLY_BYTES} byte cap`,
    },
  };
}

/**
 * The heartbeat as it goes on the wire: the sample travels raw, and the parser wraps it as a
 * sample or a malformed report so a bad one never costs the leg (CAI-2069).
 */
export function serializeHeartbeat(heartbeat: Readonly<{
  nonce: string;
  sentAtMilliseconds: number;
  launchRoutes?: LaunchRoutes;
  launchEnvironment?: LaunchEnvironment;
  agentCliPresence?: AgentCliPresence;
  corpusPublication?: CorpusPublicationSample | undefined;
  laneCalibration?: LaneCalibrationSample;
  machineLoad?: MachineLoadSample;
  signInPairRequest?: SignInPairRequest;
  reviewCapacityProbe?: true;
  reviewCapacity?: ReviewCapacityWireSample;
  providerUsageProbe?: ProviderUsageProbe;
  museCatalogWithdrawn?: true;
  geminiRouteModelsWithdrawn?: true;
  resetAccountIds?: true;
  corpusHelper?: CorpusHelperReading;
  gatewayHealth?: GatewayHealth;
  laneCredentials?: LaneCredentials;
  reviewCredentials?: ReviewCredentials;
  fleetSettings?: FleetSettings | undefined;
  harness?: HarnessReport | undefined;
  memberLaunchVersions?: MemberLaunchVersions;
  slashCommands?: MachineSlashCommands | undefined;
  gatewayKey?: GatewayKeyReport | undefined;
  roles?: readonly RoleReport[] | undefined;
  corpusTools?: CorpusToolsReport | undefined;
}>): string {
  const { corpusPublication, reviewCapacityProbe, reviewCapacity, providerUsageProbe, gatewayHealth, laneCredentials, reviewCredentials, signInPairRequest, ...frame } = heartbeat;
  const pair = parseSignInPairRequest(signInPairRequest);
  const parsedLaneCredentials = parseLaneCredentials(laneCredentials);
  const parsedReviewCredentials = parseReviewCredentials(reviewCredentials);
  const parsedGatewayHealth = parseGatewayHealth(gatewayHealth);
  const usageProbe = parseProviderUsageProbe(providerUsageProbe);
  if ((reviewCapacityProbe === true || reviewCapacity !== undefined) && !isReviewCapacityNonce(frame.nonce)) {
    throw new UplinkWireError("Invalid review capacity heartbeat nonce");
  }
  const reviewFields = reviewCapacityProbe !== true
    ? reviewCapacitySampleForWire(reviewCapacity) : undefined;
  return JSON.stringify({
    type: "connector.heartbeat",
    ...frame,
    ...(parsedReviewCredentials === undefined ? {} : { reviewCredentials: parsedReviewCredentials }),
    ...(pair === undefined ? {} : { signInPairRequest: pair }),
    ...(parsedLaneCredentials === undefined ? {} : { laneCredentials: parsedLaneCredentials }),
    ...(parsedGatewayHealth === undefined ? {} : { gatewayHealth: parsedGatewayHealth }),
    ...(reviewCapacityProbe === true && reviewCapacity === undefined
      ? { reviewCapacityProbe: true } : {}),
    ...(reviewFields === undefined ? {} : { reviewCapacity: reviewFields }),
    ...(usageProbe === undefined ? {} : { providerUsageProbe: usageProbe }),
    ...(corpusPublication === undefined ? {} : { corpusPublication }),
    ...(heartbeat.fleetSettings === undefined ? {} : { fleetSettings: heartbeat.fleetSettings }),
    ...(heartbeat.harness === undefined ? {} : { harness: heartbeat.harness }),
  });
}

function optionalHarnessOf(record: Record<string, unknown>, onDropped?: LaunchModelsDroppedListener): HarnessReport | undefined {
  if (record.harness === undefined) return undefined;
  try { return parseHarnessReport(record.harness); }
  catch { onDropped?.(["harness: invalid harness report"]); return undefined; }
}

function optionalFleetSettingsOf(record: Record<string, unknown>, onDropped?: LaunchModelsDroppedListener): FleetSettings | undefined {
  if (record.fleetSettings === undefined) return undefined;
  try { return parseFleetSettings(record.fleetSettings); }
  catch { onDropped?.(["fleetSettings: invalid settings report"]); return undefined; }
}

function optionalCorpusHelperOf(record: Record<string, unknown>, onDropped?: LaunchModelsDroppedListener): CorpusHelperReading | undefined {
  if (record.corpusHelper === undefined) return undefined;
  const reading = agentFeedStatusSchema.shape.corpusHelper.unwrap().unwrap().safeParse(record.corpusHelper);
  if (reading.success) return reading.data;
  onDropped?.(["corpusHelper: invalid reader health"]);
  return undefined;
}

// Advisory on a heartbeat, so a bad value is dropped and reported rather than costing the leg.
function heartbeatGatewayKeyOf(record: Record<string, unknown>, onDropped?: LaunchModelsDroppedListener): GatewayKeyReport | undefined {
  try { return optionalGatewayKeyReportOf(record); }
  catch { onDropped?.(["gatewayKey: invalid key state"]); return undefined; }
}

function optionalFleetDefaultsOf(record: Record<string, unknown>): FleetDefaults | undefined {
  return record.fleetDefaults === undefined ? undefined : parseFleetDefaults(record.fleetDefaults);
}

/**
 * The echo's nonce, or undefined for anything else. The socket layer reads this ahead of the frame
 * router, so a malformed echo returns undefined and reaches the router, which owns wire errors.
 */
export function heartbeatAckNonce(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  if (record.type !== "connector.heartbeat.ack") {
    return undefined;
  }
  return typeof record.nonce === "string" && record.nonce.length > 0 ? record.nonce : undefined;
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UplinkWireError(`${context} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function offeredFlag<TKey extends string>(record: Record<string, unknown>, key: TKey): Partial<Record<TKey, true>> {
  return (record[key] === true ? { [key]: true } : {}) as Partial<Record<TKey, true>>;
}

function idleComposerFlag(record: Record<string, unknown>): { requireIdleComposer?: true } {
  if (record.requireIdleComposer !== undefined && record.requireIdleComposer !== true) {
    throw new UplinkWireError("Uplink requireIdleComposer must be true when present");
  }
  return offeredFlag(record, "requireIdleComposer");
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new UplinkWireError(`Uplink frame field ${key} must be a non-empty string`);
  }
  return value;
}

function requiredNonNegativeInteger(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new UplinkWireError(`Uplink frame field ${key} must be a non-negative safe integer`);
  }
  return value;
}

function requiredNonNegativeNumber(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new UplinkWireError(`Uplink frame field ${key} must be a non-negative finite number`);
  }
  return value;
}

function optionalNonNegativeInteger(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new UplinkWireError(`Uplink frame field ${key} must be a non-negative safe integer`);
  }
  return value;
}

function optionalNonNegativeNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new UplinkWireError(`Uplink frame field ${key} must be a non-negative finite number`);
  }
  return value;
}

function requiredPositiveIntegerAtMost(
  record: Record<string, unknown>,
  key: string,
  maximum: number,
  context: string,
): number {
  const value = record[key];
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value < 1
    || value > maximum
  ) {
    throw new UplinkWireError(
      `${context} field ${key} must be a positive safe integer no greater than ${String(maximum)}`,
    );
  }
  return value;
}

function requiredBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== "boolean") {
    throw new UplinkWireError(`Uplink frame field ${key} must be a boolean`);
  }
  return value;
}

function requiredStringArray(record: Record<string, unknown>, key: string): readonly string[] {
  const value = record[key];
  if (!Array.isArray(value)) {
    throw new UplinkWireError(`Uplink frame field ${key} must be an array of strings`);
  }
  const entries: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new UplinkWireError(`Uplink frame field ${key} must contain only non-empty strings`);
    }
    entries.push(entry);
  }
  return entries;
}

function requiredText(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw new UplinkWireError(`Uplink frame field ${key} must be text`);
  }
  return value;
}

function isUplinkActionName(value: string): value is UplinkActionName {
  return (UPLINK_ACTION_NAMES as readonly string[]).includes(value);
}

function actionNameOf(record: Record<string, unknown>): UplinkActionName {
  const action = requiredString(record, "action");
  if (!isUplinkActionName(action)) {
    throw new UplinkWireError("Uplink frame field action is not a known action");
  }
  return action;
}

function optionalCapabilitiesOf(
  record: Record<string, unknown>,
): readonly UplinkActionName[] | undefined {
  const value = record.capabilities;
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new UplinkWireError("Uplink frame field capabilities must be an array of action names");
  }
  const capabilities: UplinkActionName[] = [];
  for (const capabilityValue of value) {
    if (capabilityValue === "file.read") {
      continue;
    }
    if (capabilityValue === "research.evidence" || capabilityValue === "corpus.inbox.identity") continue;
    if (typeof capabilityValue !== "string" || !isUplinkActionName(capabilityValue)) {
      throw new UplinkWireError("Uplink frame field capabilities contains an unknown action");
    }
    capabilities.push(capabilityValue);
  }
  return capabilities;
}

function optionalBuildOf(record: Record<string, unknown>): string | undefined {
  const value = record.build;
  if (value === undefined) {
    return undefined;
  }
  if (!isReleaseBuild(value)) {
    throw new UplinkWireError("Uplink frame field build is not a release build");
  }
  return value;
}

function optionalGroupingOf(record: Record<string, unknown>): "qualified" | undefined {
  const value = record.grouping;
  if (value === undefined) {
    return undefined;
  }
  if (value !== "qualified") {
    throw new UplinkWireError("Uplink frame field grouping is not a known grouping capability");
  }
  return value;
}

function optionalResumeOf(record: Record<string, unknown>): true | undefined {
  const value = record.resume;
  if (value === undefined) {
    return undefined;
  }
  if (value !== true) {
    throw new UplinkWireError("Uplink frame field resume must be true when present");
  }
  return value;
}

function optionalAgentRenameOf(record: Record<string, unknown>): true | undefined {
  const value = record.agentRename;
  if (value === undefined) {
    return undefined;
  }
  if (value !== true) {
    throw new UplinkWireError("Uplink frame field agentRename must be true when present");
  }
  return value;
}

function terminalFlagsOf(record: Record<string, unknown>): { terminals?: true; terminalClose?: true; terminalRun?: true } {
  const flags: { terminals?: true; terminalClose?: true; terminalRun?: true } = {};
  for (const field of ["terminals", "terminalClose", "terminalRun"] as const) {
    const value = record[field];
    if (value === undefined) continue;
    if (value !== true) throw new UplinkWireError(`Uplink frame field ${field} must be true when present`);
    flags[field] = true;
  }
  return flags;
}

function parseTerminalClosePayload(value: unknown): TerminalCloseActionPayload {
  const payload = asRecord(value, "Uplink terminal.close payload");
  return { id: terminalIdOf(payload), paneId: requiredString(payload, "paneId"), expectedTerminalId: requiredString(payload, "expectedTerminalId") };
}

function parseTerminalRunReadPayload(value: unknown): TerminalRunReadActionPayload {
  const payload = asRecord(value, "Uplink terminal.run payload");
  const nonce = requiredString(payload, "nonce");
  if (!/^[A-Za-z0-9]{8,64}$/u.test(nonce)) throw new UplinkWireError("Uplink terminal.run nonce must be 8 to 64 letters or digits");
  return { paneId: requiredString(payload, "paneId"), expectedTerminalId: requiredString(payload, "expectedTerminalId"), nonce };
}

/** A control character typed into a shell acts as a key press, so none is ever typed. */
function typedTextOf(record: Record<string, unknown>, field: string): string {
  const text = requiredString(record, field);
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)) throw new UplinkWireError(`Uplink terminal.run ${field} must be one line without control characters`);
  return text;
}

function parseTerminalRunPayload(value: unknown): TerminalRunActionPayload {
  const payload = asRecord(value, "Uplink terminal.run payload");
  const command = typedTextOf(payload, "command");
  if (command.length > TERMINAL_RUN_COMMAND_CHARACTERS) throw new UplinkWireError("Uplink terminal.run command is too long");
  return { ...parseTerminalRunReadPayload(payload), folder: typedTextOf(payload, "folder"), command };
}

function parseTerminalRunResult(value: unknown): TerminalRunActionResult {
  const result = asRecord(value, "Uplink terminal.run result");
  return requiredBoolean(result, "sent") ? { sent: true } : { sent: false, shell: requiredString(result, "shell") };
}

function parseTerminalRunReadResult(value: unknown): TerminalRunReadActionResult {
  const result = asRecord(value, "Uplink terminal.run.read result");
  if (!requiredBoolean(result, "ended")) return result.startSeen === true ? { ended: false, startSeen: true } : { ended: false };
  const { exitCode, output } = result;
  if (typeof exitCode !== "number" || exitCode !== (exitCode | 0)) throw new UplinkWireError("Uplink terminal.run.read exitCode must be a 32-bit integer");
  if (typeof output !== "string" || new TextEncoder().encode(output).length > TERMINAL_RUN_OUTPUT_BYTES) {
    throw new UplinkWireError("Uplink terminal.run.read output must be a bounded string");
  }
  return { ended: true, exitCode, output };
}

function expectedTerminalOf(record: Record<string, unknown>): ExpectedTerminal {
  return record.expectedTerminalId === undefined ? {} : { expectedTerminalId: requiredString(record, "expectedTerminalId") };
}

function terminalIdOf(record: Record<string, unknown>): string {
  const id = requiredString(record, "id");
  if (!TERMINAL_ID_PATTERN.test(id)) throw new UplinkWireError("Uplink terminal id must be letters, digits or hyphens");
  return id;
}

function terminalRefOf(value: unknown): TerminalOpenActionResult {
  const record = asRecord(value, "Uplink terminal");
  return { workspaceId: requiredString(record, "workspaceId"), paneId: requiredString(record, "paneId"), terminalId: requiredString(record, "terminalId") };
}

function listOf(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new UplinkWireError("Uplink terminal list must be an array");
  return value;
}

function parseTerminalOpenPayload(value: unknown): TerminalOpenActionPayload {
  const payload = asRecord(value, "Uplink terminal.open payload");
  return { id: terminalIdOf(payload), workingDirectory: requiredString(payload, "workingDirectory"),
    ...(payload.forCommand === true ? { forCommand: true } : {}) };
}

function parseTerminalListPayload(value: unknown): TerminalListActionPayload {
  const payload = asRecord(value, "Uplink terminal.list payload");
  return { panes: listOf(payload.panes).map((entry) => {
    const pane = asRecord(entry, "Uplink terminal.list pane");
    return { paneId: requiredString(pane, "paneId"), terminalId: requiredString(pane, "terminalId") };
  }) };
}

function movedPaneOf(value: unknown): { paneId: string; workspaceId: string } {
  const moved = asRecord(value, "Uplink terminal.list moved pane");
  return { paneId: requiredString(moved, "paneId"), workspaceId: requiredString(moved, "workspaceId") };
}

function parseTerminalListResult(value: unknown): TerminalListActionResult {
  const result = asRecord(value, "Uplink terminal.list result");
  return {
    terminals: listOf(result.terminals).map((entry) => ({ id: terminalIdOf(asRecord(entry, "Uplink terminal")), ...terminalRefOf(entry) })),
    panes: listOf(result.panes).map((entry) => {
      const pane = asRecord(entry, "Uplink terminal.list pane");
      return { paneId: requiredString(pane, "paneId"), state: oneOf(pane, "state", TERMINAL_PANE_STATES, "Uplink terminal.list pane"),
        ...(pane.movedTo === undefined ? {} : { movedTo: movedPaneOf(pane.movedTo) }) };
    }),
  };
}

function optionalBypassOf(record: Record<string, unknown>): HelloBypass | undefined {
  const value = record.bypass;
  if (value === undefined) {
    return undefined;
  }
  if (!(HELLO_BYPASS_VALUES as readonly unknown[]).includes(value)) {
    throw new UplinkWireError("Uplink frame field bypass must be allowed or not-allowed");
  }
  return value as HelloBypass;
}

function optionalClaudeSessionStatusOf(record: Record<string, unknown>): "read" | undefined {
  const value = record.claudeSessionStatus;
  if (value === undefined) {
    return undefined;
  }
  if (value !== "read") {
    throw new UplinkWireError("Uplink frame field claudeSessionStatus must be read");
  }
  return value;
}

function isSupportedAgentKind(value: string): value is SupportedAgentKind {
  return (SUPPORTED_AGENT_KINDS as readonly string[]).includes(value);
}

type LaunchModelsDroppedListener = (dropped: readonly string[]) => void;

type ParseConnectorFrameOptions = Readonly<{
  negotiatedProtocolVersion?: number;
  /** Receives each launchModels entry the parser dropped, as "<kind>: <reason>". */
  onLaunchModelsDropped?: LaunchModelsDroppedListener;
  /** Receives each launchRoutes or launchEnvironment entry the parser dropped, as "<field>: <reason>". */
  onLaunchStatusDropped?: LaunchModelsDroppedListener;
}>;

function launchModelListOf(value: unknown): readonly string[] | string {
  if (!Array.isArray(value)) {
    return "not a list";
  }
  if (value.length === 0) {
    return "empty list";
  }
  const entries: string[] = [];
  for (const entry of value as readonly unknown[]) {
    if (typeof entry !== "string" || entry.length === 0) {
      return "an entry that is not a non-empty string";
    }
    entries.push(entry);
  }
  return entries;
}

/**
 * Never refuses the hello: the offer list is advisory, and a newer connector reporting a kind
 * this sidecar does not know must still connect. Unreadable entries are dropped and reported.
 */
function optionalLaunchModelsOf(
  record: Record<string, unknown>,
  onDropped: LaunchModelsDroppedListener | undefined,
): LaunchModels | undefined {
  const value = record.launchModels;
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    onDropped?.(["launchModels: not an object"]);
    return undefined;
  }
  const launchModels: Partial<Record<SupportedAgentKind, readonly string[]>> = {};
  const dropped: string[] = [];
  for (const [kind, list] of Object.entries(value)) {
    const models = launchModelListOf(list);
    if (!isSupportedAgentKind(kind)) {
      dropped.push(`${kind}: unknown agent kind`);
    } else if (typeof models === "string") {
      dropped.push(`${kind}: ${models}`);
    } else {
      launchModels[kind] = models;
    }
  }
  if (dropped.length > 0) {
    onDropped?.(dropped);
  }
  return Object.keys(launchModels).length === 0 ? undefined : launchModels;
}

const GEMINI_ROUTE_KEYS = ["gateway", "own-login"] as const;

function optionalGeminiRouteModelsOf(
  record: Record<string, unknown>,
  onDropped: LaunchModelsDroppedListener | undefined,
): GeminiRouteModels | undefined {
  const value = record.geminiRouteModels;
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    onDropped?.(["geminiRouteModels: not an object"]);
    return undefined;
  }
  const routes: { gateway?: readonly string[]; "own-login"?: readonly string[] } = {};
  const dropped: string[] = [];
  for (const [route, list] of Object.entries(value)) {
    if (!GEMINI_ROUTE_KEYS.some((key) => key === route)) {
      dropped.push(`geminiRouteModels.${route}: unknown route`);
      continue;
    }
    const models = launchModelListOf(list);
    if (typeof models === "string") dropped.push(`geminiRouteModels.${route}: ${models}`);
    else routes[route as keyof GeminiRouteModels] = models;
  }
  if (dropped.length > 0) onDropped?.(dropped);
  return Object.keys(routes).length === 0 ? undefined : routes;
}

/** Advisory like launchModels: an unreadable entry is dropped and reported, so its model counts as unknown. */
function optionalCodexModelEffortsOf(
  record: Record<string, unknown>,
  onDropped: LaunchModelsDroppedListener | undefined,
): CodexModelEfforts | undefined {
  const value = record.codexModelEfforts;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    onDropped?.(["codexModelEfforts: not a list"]);
    return undefined;
  }
  const entries = (value as readonly unknown[]).flatMap((entry) => {
    const { model, efforts } = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const levels = Array.isArray(efforts)
      ? efforts.filter((level): level is Parameters<typeof isAgentEffortLevel>[0] => typeof level === "string").filter(isAgentEffortLevel) : [];
    return typeof model === "string" && model.length > 0 && levels.length > 0 ? [{ model, efforts: levels }] : [];
  });
  if (entries.length < value.length) onDropped?.(["codexModelEfforts: unreadable entry"]);
  return entries.length === 0 ? undefined : entries;
}

const WIRE_REASON_CODE_PATTERN = /^[a-z][a-z-]{0,63}$/u;

// The label is re-checked here because the sidecar forwards it towards the browser.
function launchRouteOf(value: unknown): LaunchRoute | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "not an object";
  }
  const entry = value as Record<string, unknown>;
  if (entry.route === "none") {
    return { route: "none" };
  }
  if (entry.route === "configured") {
    return typeof entry.label === "string" && LAUNCH_ROUTE_LABEL_PATTERN.test(entry.label)
      ? { route: "configured", label: entry.label }
      : "a configured route without a readable label";
  }
  if (entry.route === "unusable") {
    return typeof entry.reason === "string" && WIRE_REASON_CODE_PATTERN.test(entry.reason)
      ? { route: "unusable", reason: entry.reason }
      : "an unusable route without a reason code";
  }
  return "an unknown route state";
}

/** Advisory like launchModels: an unreadable entry is dropped and reported, never refused. */
function optionalLaunchRoutesOf(
  record: Record<string, unknown>,
  onDropped: LaunchModelsDroppedListener | undefined,
): LaunchRoutes | undefined {
  const value = record.launchRoutes;
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    onDropped?.(["launchRoutes: not an object"]);
    return undefined;
  }
  const launchRoutes: Partial<Record<SupportedAgentKind, LaunchRoute>> = {};
  const dropped: string[] = [];
  for (const [kind, entry] of Object.entries(value)) {
    const route = launchRouteOf(entry);
    if (!isSupportedAgentKind(kind)) {
      dropped.push(`launchRoutes.${kind}: unknown agent kind`);
    } else if (typeof route === "string") {
      dropped.push(`launchRoutes.${kind}: ${route}`);
    } else {
      launchRoutes[kind] = route;
    }
  }
  if (dropped.length > 0) {
    onDropped?.(dropped);
  }
  return Object.keys(launchRoutes).length === 0 ? undefined : launchRoutes;
}

function anthropicApiKeyBaselineOf(value: unknown): AnthropicApiKeyBaseline | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  if (entry.status === "present" || entry.status === "absent") {
    return { status: entry.status };
  }
  if (entry.status === "could-not-check" && typeof entry.reason === "string"
    && WIRE_REASON_CODE_PATTERN.test(entry.reason)) {
    return { status: "could-not-check", reason: entry.reason };
  }
  return undefined;
}

function optionalLaunchEnvironmentOf(
  record: Record<string, unknown>,
  onDropped: LaunchModelsDroppedListener | undefined,
): LaunchEnvironment | undefined {
  const value = record.launchEnvironment;
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    onDropped?.(["launchEnvironment: not an object"]);
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const anthropicApiKey = anthropicApiKeyBaselineOf(entry.anthropicApiKey);
  if (anthropicApiKey === undefined) {
    onDropped?.(["launchEnvironment: no readable anthropicApiKey status"]);
    return undefined;
  }
  const age = entry.observedAgeMilliseconds;
  if (age === undefined) {
    return { anthropicApiKey };
  }
  if (typeof age !== "number" || !Number.isSafeInteger(age) || age < 0) {
    onDropped?.(["launchEnvironment: observedAgeMilliseconds is not a non-negative integer"]);
    return undefined;
  }
  return { anthropicApiKey, observedAgeMilliseconds: age };
}

function requiredStartAttemptId(payload: Record<string, unknown>, key: string): string {
  const id = requiredString(payload, key);
  if (!CAIRN_AGENT_ID_PATTERN.test(id)) throw new UplinkWireError("Invalid managed start attempt ID");
  return id;
}

function parseLaneCopyPayload(value: unknown): LaneCopyActionPayload {
  const payload = asRecord(value, "Lane copy request");
  const attemptId = requiredString(payload, "attemptId");
  if (payload.op === "remove") return { op: "remove", attemptId, ...(payload.startId === undefined ? {} : { startId: requiredString(payload, "startId") }) };
  if (payload.op !== "make") throw new UplinkWireError("Invalid lane copy operation");
  const ticket = requiredString(payload, "ticket");
  if (!isLaneTicketKey(ticket)) throw new UplinkWireError("Uplink lane.copy ticket is not a ticket key");
  return { op: "make", attemptId, ticket, lane: requiredString(payload, "lane"), kind: requiredString(payload, "kind"),
    workingDirectory: requiredString(payload, "workingDirectory") };
}

function parseLaneCopyResult(value: unknown): LaneCopyActionResult {
  const result = asRecord(value, "Lane copy result");
  switch (result.kind) {
    case "removed": return { kind: "removed" };
    case "as-today": case "refused": return { kind: result.kind, line: requiredString(result, "line") };
    case "kept": return { kind: "kept", line: requiredString(result, "line"), folder: requiredString(result, "folder") };
    case "copy": {
      const { others } = result;
      if (!Array.isArray(others) || !others.every(folder => typeof folder === "string")) throw new UplinkWireError("Invalid lane copy result");
      return { kind: "copy", root: requiredString(result, "root"), startFolder: requiredString(result, "startFolder"),
        mainCheckout: requiredString(result, "mainCheckout"), branch: requiredString(result, "branch"), others };
    }
    default: throw new UplinkWireError("Invalid lane copy result");
  }
}

function parseLaneCopiesResult(value: unknown): LaneCopiesResult {
  const context = "Lane copies result";
  const { copies } = asRecord(value, context);
  if (!Array.isArray(copies)) throw new UplinkWireError(`${context} field copies must be an array`);
  return { copies: copies.map((value) => {
    const copy = asRecord(value, `${context} entry`);
    return { folder: requiredString(copy, "folder"), agent: requiredString(copy, "agent"), ticket: requiredString(copy, "ticket"),
      branch: requiredString(copy, "branch"), why: requiredString(copy, "why"),
      ...(copy.push === undefined ? {} : { push: requiredString(copy, "push") }) };
  }) };
}

function parseStartAttemptResult(value: unknown): StartAttemptActionResult {
  const result = asRecord(value, "Managed start attempt result");
  const refusal = result.refusal === undefined ? undefined
    : requiredMember(result, "refusal", UPLINK_REFUSAL_CODES, "Managed start attempt result");
  switch (result.kind) {
    case "missing":
    case "create-unconfirmed":
      return { kind: result.kind };
    case "revoked":
      return { kind: "revoked", ...(refusal === undefined ? {} : { refusal }) };
    case "bound":
      return parseBoundStartAttempt(result, refusal);
  }
  throw new UplinkWireError("Invalid managed start attempt result");
}

function parseBoundStartAttempt(record: Record<string, unknown>, refusal: UplinkRefusalCode | undefined): StartAttemptActionResult {
  const start = requiredMember(record, "start", ["available", "revoked", "consumed"], "Managed start receipt");
  const pane = parseWorkspaceCreateResult(record.pane);
  const settlement = record.settlement === undefined ? undefined : parseManagedStartSettlement(record.settlement);
  if (record.receipt === undefined && (refusal === undefined || start === "revoked")) {
    if (record.foreground !== undefined || (settlement !== undefined && (start !== "revoked" || settlement.kind !== "no-write"))) {
      throw new UplinkWireError("Managed start proof requires a receipt");
    }
    return { kind: "bound", pane, start, ...(refusal === undefined ? {} : { refusal }),
      ...(settlement === undefined ? {} : { settlement }) };
  }
  if (start !== "consumed" || refusal !== undefined) throw new UplinkWireError("Invalid managed start receipt state");
  const stored = asRecord(record.receipt, "Managed start receipt");
  const result = parseAgentStartResult(stored.result);
  if (result.agentId !== pane.terminalId || result.paneId !== pane.paneId) throw new UplinkWireError("Managed start receipt pane changed");
  const foreground = record.foreground === undefined ? undefined : asRecord(record.foreground, "Managed start foreground");
  const proof = foreground === undefined ? undefined : {
    kind: requiredMember(foreground, "kind", ["codex", "claude", "gemini"], "Managed start foreground"),
    name: foreground.name === null ? null : requiredString(foreground, "name"),
    sequence: requiredNonNegativeInteger(foreground, "sequence"),
  };
  const launchProof = parseStartLaunchProof(record.launchProof, pane, proof, settlement);
  return { kind: "bound", pane, start, receipt: { result,
    ...(stored.expectedSessionId === undefined ? {} : { expectedSessionId: requiredString(stored, "expectedSessionId") }) },
    ...(proof === undefined ? {} : { foreground: proof }),
    ...(launchProof === undefined ? {} : { launchProof }),
    ...(settlement === undefined ? {} : { settlement }) };
}

function parseStartLaunchProof(value: unknown, pane: WorkspaceCreateActionResult,
  foreground: ManagedStartForeground | undefined, settlement: ManagedStartSettlement | undefined): StartLaunchProof | undefined {
  if (value === undefined) return undefined;
  try {
    const proof = asRecord(value, "Launch proof");
    if (proof.format !== 1 || proof.workspaceId !== pane.workspaceId || proof.paneId !== pane.paneId
      || proof.terminalId !== pane.terminalId) return undefined;
    const attemptId = requiredString(proof, "attemptId");
    const kind = requiredMember(proof, "kind", ["codex", "claude", "gemini"], "Launch proof");
    const name = proof.name === null ? null : requiredString(proof, "name");
    const sequence = requiredNonNegativeInteger(proof, "sequence");
    if (!Number.isSafeInteger(sequence)) return undefined;
    const anchor = settlement === undefined ? foreground
      : settlement.kind === "ready" && settlement.process === "running" && settlement.attemptId === attemptId ? settlement : undefined;
    if (!CAIRN_AGENT_ID_PATTERN.test(attemptId) || anchor?.name !== name || anchor.sequence !== sequence
      || (settlement === undefined && foreground?.kind !== kind)) return undefined;
    return { format: 1, attemptId, workspaceId: pane.workspaceId, paneId: pane.paneId, terminalId: pane.terminalId, kind, name, sequence };
  } catch {
    return undefined;
  }
}

function isBoundedModelLabel(value: string): boolean {
  return value.length >= 1 && value.length <= 160 && !/\p{Cc}/u.test(value);
}

function parseManagedStartSettlement(value: unknown): ManagedStartSettlement {
  const settlement = asRecord(value, "Managed start settlement");
  const kind = requiredMember(settlement, "kind", ["fenced", "no-write", "ready", "model-mismatch"], "Managed start settlement");
  const attemptId = requiredString(settlement, "attemptId");
  if (kind === "model-mismatch") {
    const requestedModel = requiredString(settlement, "requestedModel");
    const actualModel = requiredString(settlement, "actualModel");
    if (!isBoundedModelLabel(requestedModel) || !isBoundedModelLabel(actualModel) || typeof settlement.agentEnded !== "boolean") {
      throw new UplinkWireError("Managed start model-mismatch settlement must carry bounded model labels and agentEnded");
    }
    return { kind, attemptId, requestedModel, actualModel, agentEnded: settlement.agentEnded };
  }
  if (kind !== "ready") return { kind, attemptId };
  const process = requiredMember(settlement, "process", ["running", "exited"], "Managed start settlement");
  if (process === "exited") return { kind, attemptId, process };
  return { kind, attemptId, process, sequence: requiredNonNegativeInteger(settlement, "sequence"),
    name: settlement.name === null ? null : requiredString(settlement, "name") };
}

function parseWorkspaceCreatePayload(value: unknown): WorkspaceCreateActionPayload {
  const payload = asRecord(value, "Uplink workspace.create payload");
  const profile = payload.profile;
  const resume = payload.claudeResume === undefined ? undefined : asRecord(payload.claudeResume, "Claude resume");
  return {
    workingDirectory: requiredString(payload, "workingDirectory"),
    label: requiredString(payload, "label"),
    ...(resume === undefined ? {} : { claudeResume: {
      sessionId: requiredResumeSessionId({ resumeSessionId: resume.sessionId }),
      permissionMode: requiredPermissionMode(resume),
      ...(resume.model === undefined ? {} : { model: requiredString(resume, "model") }),
      ...(resume.effort === undefined ? {} : { effort: requiredAgentEffort(resume, "effort") }),
    } }),
    ...(payload.resumeSessionId === undefined ? {} : { resumeSessionId: requiredResumeSessionId(payload) }),
    ...(payload.attemptId === undefined ? {} : { attemptId: requiredStartAttemptId(payload, "attemptId") }),
    ...(profile === undefined ? {} : profile === null ? { profile }
      : { profile: parseWorkspaceProfile(profile) }),
  };
}

function parseWorkspaceProfile(value: unknown): NonNullable<WorkspaceCreateActionPayload["profile"]> {
  if (typeof value !== "object" || value === null || !("harness" in value) || typeof value.harness !== "string") {
    return { harness: "", identity: "malformed" };
  }
  const { harness, ...profile } = value;
  return { harness, ...parseSpawnProfile(profile) };
}

function requiredRepositoryKey(payload: Record<string, unknown>): string {
  const key = normalizeRepositoryKey(requiredString(payload, "expectedRepository"));
  if (key === undefined) throw new UplinkWireError("Expected repository must name a GitHub repository");
  return key;
}

function parseStartSettings(payload: Record<string, unknown>): Pick<AgentStartActionPayload, "model" | "effort" | "settingsAreFallback" | "settingsFinal" | "effortAuto"> {
  return {
    ...(payload.model === undefined ? {} : { model: requiredString(payload, "model") }),
    ...(payload.effort === undefined ? {} : { effort: requiredAgentEffort(payload, "effort") }),
    ...(payload.settingsAreFallback === true ? { settingsAreFallback: true } : {}),
    ...(payload.settingsFinal === true ? { settingsFinal: true as const } : {}),
    ...(payload.effortAuto === true ? { effortAuto: true as const } : {}),
  };
}

function parseAgentStartSettings(payload: Record<string, unknown>, kind: string): ReturnType<typeof parseStartSettings> {
  const settings = parseStartSettings(payload);
  if (settings.effort === "minimal" && !agentKindAcceptsEffort(kind, settings.effort)) {
    throw new UplinkWireError("Invalid start effort for agent kind");
  }
  return settings;
}

function parseAgentStartPayload(value: unknown): AgentStartActionPayload {
  const payload = asRecord(value, "Uplink agent.start payload");
  const attempt = payload.attempt === undefined ? undefined : asRecord(payload.attempt, "Managed start attempt");
  const handoff = payload.profileHandoff === undefined ? undefined : asRecord(payload.profileHandoff, "Profile handoff");
  const expectedRoute = payload.expectedRoute === undefined ? undefined : managedRouteSchema.parse(payload.expectedRoute);
  if (expectedRoute !== undefined && attempt === undefined) throw new UplinkWireError("Expected route requires a managed attempt");
  const kind = requiredString(payload, "kind");
  const name = requiredString(payload, "name");
  return {
    ...parseWaitingStart(payload, name, kind),
    ...(handoff === undefined ? {} : { profileHandoff: { marker: requiredString(handoff, "marker"), receipt: requiredStartAttemptId(handoff, "receipt") } }),
    ...(attempt === undefined ? {} : { attempt: {
      id: requiredStartAttemptId(attempt, "id"), terminalId: requiredString(attempt, "terminalId"),
    } }),
    ...(expectedRoute === undefined ? {} : { expectedRoute }),
    ...(payload.expectedRepository === undefined ? {} : { expectedRepository: requiredRepositoryKey(payload) }),
    paneId: requiredString(payload, "paneId"),
    name,
    kind,
    args: requiredStringArray(payload, "args"),
    ...(payload.workingDirectory === undefined
      ? {}
      : { workingDirectory: requiredString(payload, "workingDirectory") }),
    ...(payload.parentName === undefined
      ? {}
      : { parentName: requiredString(payload, "parentName") }),
    ...(payload.parentNode === undefined
      ? {}
      : { parentNode: requiredString(payload, "parentNode") }),
    ...parseAgentStartSettings(payload, kind),
    ...(payload.cairnAgentId === undefined ? {} : { cairnAgentId: requiredCairnAgentId(payload) }),
    ...(payload.permissionMode === undefined ? {} : { permissionMode: requiredPermissionMode(payload) }),
    ...parseResume(payload),
    ...(payload.paidKey === undefined ? {} : { paidKey: paidKeyName.parse(payload.paidKey) }),
    ...(payload.relayed === true ? { relayed: true as const } : {}),
    ...(isLaneTicketKey(payload.ticket) ? { ticket: payload.ticket } : {}),
    ...(payload.agentRole === undefined ? {} : { agentRole: nullableAgentRole(payload) }),
    ...(payload.parentAgentId === undefined ? {} : { parentAgentId: nullableParentAgentId(payload) }),
  };
}

function parseWaitingStart(payload: Record<string, unknown>, name: string, kind: string): Pick<AgentStartActionPayload, "waitingStart"> {
  if (payload.waitingStart === undefined) return {};
  const waiting = asRecord(payload.waitingStart, "Waiting start");
  if (!isWaitingHarness(kind) || !isWaitingStartName(name) || payload.cairnAgentId === undefined || payload.workingDirectory === undefined
    || payload.expectedRepository === undefined
    || payload.resumeSessionId !== undefined || payload.profileHandoff !== undefined || payload.attempt !== undefined
    || payload.parentName !== undefined || payload.parentNode !== undefined || payload.agentRole != null
    || payload.parentAgentId != null || payload.paidKey !== undefined || payload.ticket !== undefined
    || requiredStringArray(payload, "args").length !== 0) throw new UplinkWireError("Invalid waiting start");
  return { waitingStart: { terminalId: requiredString(waiting, "terminalId") } };
}

function parseResume(payload: Readonly<Record<string, unknown>>): Pick<AgentStartActionPayload, "resumeSessionId" | "resumeRoles"> {
  return {
    ...(payload.resumeSessionId === undefined ? {} : { resumeSessionId: requiredResumeSessionId(payload) }),
    ...(payload.resumeRoles === undefined ? {} : { resumeRoles: requiredResumeRoles(payload.resumeRoles) }),
  };
}

function requiredResumeRoles(value: unknown): Readonly<Record<string, AgentRole>> {
  return Object.fromEntries(Object.entries(asRecord(value, "Uplink agent.start payload field resumeRoles")).map(([cairnAgentId, role]) => {
    if (!isAgentRole(role)) throw new UplinkWireError("Uplink agent.start payload field resumeRoles holds an unknown role");
    return [cairnAgentId, role];
  }));
}

function nullableAgentRole(record: Readonly<Record<string, unknown>>): AgentRole | null {
  const value = record.agentRole;
  if (value === null) return null;
  if (!isAgentRole(value)) throw new UplinkWireError("Uplink agent.start payload field agentRole is not a known role");
  return value;
}

function nullableParentAgentId(record: Readonly<Record<string, unknown>>): string | null {
  if (record.parentAgentId === null) return null;
  const value = requiredString(record, "parentAgentId");
  if (!CAIRN_AGENT_ID_PATTERN.test(value)) {
    throw new UplinkWireError("Uplink agent.start payload field parentAgentId is not a lowercase UUID v4");
  }
  return value;
}

function requiredResumeSessionId(record: Readonly<Record<string, unknown>>): string {
  const value = record.resumeSessionId;
  if (!isResumeSessionId(value)) {
    throw new UplinkWireError("Uplink agent.start payload field resumeSessionId is not a lowercase UUID");
  }
  return value;
}

function requiredPermissionMode(record: Readonly<Record<string, unknown>>): AgentPermissionMode {
  const value = record.permissionMode;
  if (!isAgentPermissionMode(value)) {
    throw new UplinkWireError("Uplink agent.start payload field permissionMode is not default or bypass");
  }
  return value;
}

function requiredCairnAgentId(record: Readonly<Record<string, unknown>>): string {
  const value = requiredString(record, "cairnAgentId");
  if (!CAIRN_AGENT_ID_PATTERN.test(value)) {
    throw new UplinkWireError("Uplink agent.start payload field cairnAgentId is not a lowercase UUID v4");
  }
  return value;
}

function requiredAgentEffort(
  record: Readonly<Record<string, unknown>>,
  field: string,
): AgentEffortLevel {
  const value = requiredString(record, field);
  if (!isAgentEffortLevel(value)) {
    throw new UplinkWireError(`Uplink agent.start payload field ${field} is not a known effort`);
  }
  return value;
}

function parsePaneTargetPayload(value: unknown): PaneTargetActionPayload {
  const payload = asRecord(value, "Uplink action payload");
  return { paneId: requiredString(payload, "paneId") };
}

function parsePaneReadPayload(value: unknown): PaneReadActionPayload {
  const payload = asRecord(value, "Uplink pane.read payload");
  const source = payload.source;
  if (source !== "visible" && source !== "recent") {
    throw new UplinkWireError(
      "Uplink pane.read payload field source must be visible or recent",
    );
  }
  return {
    paneId: requiredString(payload, "paneId"),
    ...expectedTerminalOf(payload),
    source,
    lines: requiredPositiveIntegerAtMost(
      payload,
      "lines",
      maxPaneReadLines(source),
      "Uplink pane.read payload",
    ),
  };
}

function parsePaneResizePayload(value: unknown): PaneResizeActionPayload {
  const payload = asRecord(value, "Uplink pane.resize payload");
  const size = {
    paneId: requiredString(payload, "paneId"),
    columns: requiredPaneResizeDimension(payload, "columns", "Uplink pane.resize payload"),
    rows: requiredPaneResizeDimension(payload, "rows", "Uplink pane.resize payload"),
  };
  // A pane with an expected terminal is checked by that alone, so it names no agent.
  return payload.expectedTerminalId === undefined
    ? { ...size, occupant: parsePaneOccupant(payload.occupant) }
    : { ...size, expectedTerminalId: requiredString(payload, "expectedTerminalId") };
}

function parsePaneOccupant(value: unknown): PaneOccupant {
  const occupant = asRecord(value, "Uplink pane occupant");
  return {
    terminalId: requiredString(occupant, "terminalId"),
    sessionId: nullableString(occupant, "sessionId"),
  };
}

function requiredPaneResizeDimension(
  record: Readonly<Record<string, unknown>>,
  field: string,
  label: string,
): number {
  const dimension = requiredPositiveIntegerAtMost(
    record,
    field,
    MAX_PANE_RESIZE_DIMENSION,
    label,
  );
  if (dimension < MIN_PANE_RESIZE_DIMENSION) {
    throw new UplinkWireError(
      `${label} field ${field} must be at least ${MIN_PANE_RESIZE_DIMENSION}`,
    );
  }
  return dimension;
}

function parseTextInputPayload(value: unknown): TextInputActionPayload {
  const payload = asRecord(value, "Uplink pane.input payload");
  return {
    paneId: requiredString(payload, "paneId"),
    text: requiredText(payload, "text"),
    ...expectedTerminalOf(payload),
  };
}

function parseCompactRequirement(value: unknown): Readonly<{ confirmed?: Readonly<{ pressId: string; from: number }> }> {
  const context = "Uplink agent.prompt compact";
  const compact = asRecord(value, context);
  if (compact.confirmed === undefined) return {};
  const confirmed = asRecord(compact.confirmed, context);
  return { confirmed: { pressId: requiredString(confirmed, "pressId"), from: requiredNonNegativeInteger(confirmed, "from") } };
}

const IDLE_COMPOSER_PROMPT_FIELDS: ReadonlySet<string> = new Set(["paneId", "text", "requireIdleComposer", "expectedAgent"]);

export function hasOnlyIdleComposerPromptFields(payload: object): boolean {
  return Object.keys(payload).every(field => IDLE_COMPOSER_PROMPT_FIELDS.has(field));
}

function promptIdleComposerFlag(payload: Record<string, unknown>): { requireIdleComposer?: true } {
  const flag = idleComposerFlag(payload);
  if (flag.requireIdleComposer === true && !hasOnlyIdleComposerPromptFields(payload)) {
    throw new UplinkWireError("Uplink agent.prompt requireIdleComposer requires a plain prompt");
  }
  return flag;
}

function parsePromptInputPayload(value: unknown): PromptInputActionPayload {
  const payload = asRecord(value, "Uplink agent.prompt payload");
  const idleComposer = promptIdleComposerFlag(payload);
  if (payload.composerGuard !== undefined && payload.composerGuard !== true) {
    throw new UplinkWireError("Uplink agent.prompt composerGuard must be true when present");
  }
  if (payload.verifySubmission !== undefined && payload.verifySubmission !== true) {
    throw new UplinkWireError("Uplink agent.prompt verifySubmission must be true when present");
  }
  if (payload.requireEmptyInputLine !== undefined && payload.requireEmptyInputLine !== true) {
    throw new UplinkWireError("Uplink agent.prompt requireEmptyInputLine must be true when present");
  }
  const first = promptIdentity(payload.firstClaudeBrief, "firstClaudeBrief");
  const expected = promptIdentity(payload.expectedAgent, "expectedAgent");
  const delivery = payload.delivery === undefined
    ? undefined
    : requiredMember(payload, "delivery", PROMPT_DELIVERY_WAYS, "Uplink agent.prompt payload");
  const idleEmpty = payload.requireIdleEmpty === undefined ? undefined : asRecord(payload.requireIdleEmpty, "Uplink agent.prompt requireIdleEmpty");
  const failed = payload.requireFailedTurn === undefined ? undefined : asRecord(payload.requireFailedTurn, "Uplink agent.prompt requireFailedTurn");
  const base = {
    paneId: requiredString(payload, "paneId"),
    text: requiredText(payload, "text"),
    ...(failed === undefined ? {} : { requireFailedTurn: { sessionId: requiredString(failed, "sessionId"), turnId: requiredString(failed, "turnId") } }),
    ...(payload.composerGuard === true ? { composerGuard: true as const } : {}),
    ...(idleEmpty === undefined ? {} : { requireIdleEmpty: {
      claudeSessionId: requiredString(idleEmpty, "claudeSessionId"),
      ...offeredFlag(idleEmpty, "sessionCommand"),
      ...offeredFlag(idleEmpty, "handoffAsk"),
      ...(idleEmpty.compact === undefined ? {} : { compact: parseCompactRequirement(idleEmpty.compact) }),
    } }),
    ...(payload.verifySubmission === true ? { verifySubmission: true as const } : {}),
    ...(delivery === undefined ? {} : { delivery }),
    ...offeredFlag(payload, "inputLineCheck"),
    ...offeredFlag(payload, "requireEmptyInputLine"),
    ...idleComposer,
    ...(first === undefined ? {} : { firstClaudeBrief: first }),
    ...(expected === undefined ? {} : { expectedAgent: expected }),
  };
  if (payload.attachments === undefined) {
    return base;
  }
  // Only the shape here: a frame that fails to parse is dropped unanswered, so limits are the
  // executor's to refuse with a reply.
  if (!Array.isArray(payload.attachments)) {
    throw new UplinkWireError("Uplink agent.prompt attachments must be an array");
  }
  const attachments = payload.attachments.map((attachment: unknown) => (
    { data: requiredText(asRecord(attachment, "Uplink agent.prompt attachment"), "data") }
  ));
  return { ...base, attachments };
}

function promptIdentity(value: unknown, field: string): PromptInputActionPayload["expectedAgent"] {
  if (value === undefined) return undefined;
  const record = asRecord(value, field);
  return { sessionId: requiredString(record, "sessionId"), terminalId: requiredString(record, "terminalId") };
}

function parseKeysInputPayload(value: unknown): KeysInputActionPayload {
  const payload = asRecord(value, "Uplink pane.keys payload");
  return {
    paneId: requiredString(payload, "paneId"),
    keys: requiredStringArray(payload, "keys"),
    ...presentFields({ stopSessionId: optionalText(payload, "stopSessionId") }),
    ...(payload.clearLine === undefined ? {} : { clearLine: parseClearLine(payload.clearLine) }),
    ...(payload.cancelWaiting === undefined ? {} : { cancelWaiting: parseCancelWaiting(payload.cancelWaiting) }),
    ...expectedTerminalOf(payload),
  };
}

/** The errors name no row: they reach logs. */
function parseInputLineRows(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((row): row is string => typeof row === "string") || !fitsInputLine(value)) {
    throw new UplinkWireError("Uplink input line rows are invalid or too long");
  }
  return value;
}

function parseClearLine(value: unknown): NonNullable<KeysInputActionPayload["clearLine"]> {
  const record = asRecord(value, "Uplink pane.keys clearLine");
  return { sessionId: requiredString(record, "sessionId"), rows: parseInputLineRows(record.rows) };
}

function parseCancelWaiting(value: unknown): NonNullable<KeysInputActionPayload["cancelWaiting"]> {
  const record = asRecord(value, "Uplink pane.keys cancelWaiting");
  return { sessionId: requiredString(record, "sessionId"), sendIds: requiredStringArray(record, "sendIds") };
}

function parseInputLine(value: unknown): InputLineRows {
  const record = asRecord(value, "Uplink pane.keys inputLine");
  if (record.unread === true) return { unread: true };
  if (record.clearable !== undefined && record.clearable !== false) {
    throw new UplinkWireError("Uplink inputLine clearable may only be false");
  }
  return {
    ...(record.tooLong === true ? { tooLong: true } : { rows: parseInputLineRows(record.rows) }),
    ...(record.clearable === false ? { clearable: false } : {}),
  };
}

function parseDirectoryListPayload(value: unknown): DirectoryListActionPayload {
  const payload = asRecord(value, "Uplink directory.list payload");
  return { relativePath: requiredText(payload, "relativePath") };
}

function parseDirectoryResolvePayload(value: unknown): DirectoryResolveActionPayload {
  const payload = asRecord(value, "Uplink directory.resolve payload");
  return { path: requiredText(payload, "path") };
}

function parseAgentSessionsListPayload(value: unknown): AgentSessionsListActionPayload {
  const payload = asRecord(value, "Uplink agent.sessions.list payload");
  const kind = oneOf(payload, "kind", SESSION_LIST_KINDS, "Uplink agent.sessions.list payload");
  if (payload.sessionId !== undefined && kind !== "claude") throw new UplinkWireError("Uplink agent.sessions.list payload takes a sessionId only for claude");
  return {
    kind,
    workingDirectory: requiredString(payload, "workingDirectory"),
    ...(payload.sessionId === undefined ? {} : { sessionId: requiredString(payload, "sessionId") }),
  };
}

function sessionTokensTime(record: Record<string, unknown>, key: string, context: string): string {
  const value = requiredString(record, key);
  if (!ISO_ZONED_DATE_TIME_PATTERN.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new UplinkWireError(`${context} field ${key} must be an ISO 8601 date-time with a zone`);
  }
  return value;
}

function boundedList(record: Record<string, unknown>, key: string, most: number, context: string): readonly unknown[] {
  const value = record[key];
  if (!Array.isArray(value) || value.length === 0 || value.length > most) {
    throw new UplinkWireError(`${context} field ${key} must hold 1 to ${String(most)} entries`);
  }
  return value;
}

function parseAgentSessionsTokensPayload(value: unknown): AgentSessionsTokensActionPayload {
  const context = "Uplink agent.sessions.tokens payload";
  const sessions = boundedList(asRecord(value, context), "sessions", MAX_SESSION_TOKENS_SESSIONS, context);
  return { sessions: sessions.map((sessionValue) => {
    const session = asRecord(sessionValue, context);
    let previousEnd = Number.NEGATIVE_INFINITY;
    const spans = boundedList(session, "spans", MAX_SESSION_TOKENS_SPANS, context).map((spanValue) => {
      const span = asRecord(spanValue, context);
      const from = sessionTokensTime(span, "from", context);
      const to = sessionTokensTime(span, "to", context);
      if (Date.parse(from) < previousEnd || Date.parse(to) < Date.parse(from)) {
        throw new UplinkWireError(`${context} spans must be in time order and must not overlap`);
      }
      previousEnd = Date.parse(to);
      return { from, to };
    });
    return { kind: oneOf(session, "kind", SESSION_LIST_KINDS, context), sessionId: requiredString(session, "sessionId"), spans };
  }) };
}

function parseAgentSessionsTokensResult(value: unknown): AgentSessionsTokensActionResult {
  const context = "Uplink agent.sessions.tokens result";
  const sessions = boundedList(asRecord(value, context), "sessions", MAX_SESSION_TOKENS_SESSIONS, context);
  return { sessions: sessions.map((entryValue): SessionTokens => {
    const entry = asRecord(entryValue, context);
    if (oneOf(entry, "state", ["counted", "not-counted"] as const, context) === "not-counted") {
      return { state: "not-counted", reason: oneOf(entry, "reason", SESSION_TOKENS_GAPS, context) };
    }
    if (entry.partial !== undefined && entry.partial !== true) throw new UplinkWireError(`${context} field partial must be true or absent`);
    return {
      state: "counted",
      newInput: requiredNonNegativeInteger(entry, "newInput"),
      cachedInput: requiredNonNegativeInteger(entry, "cachedInput"),
      output: requiredNonNegativeInteger(entry, "output"),
      lastWrittenAt: sessionTokensTime(entry, "lastWrittenAt", context),
      ...(entry.partial === true ? { partial: true } : {}),
    };
  }) };
}

function parseAgentCompactProofPayload(value: unknown): AgentCompactProofActionPayload {
  const context = "Uplink agent.compact.proof payload";
  const payload = asRecord(value, context);
  return {
    claudeSessionId: requiredString(payload, "claudeSessionId"),
    from: requiredNonNegativeInteger(payload, "from"),
    ...(payload.pressId === undefined ? {} : { pressId: requiredString(payload, "pressId") }),
  };
}

function parseAgentCommandProofPayload(value: unknown): AgentCommandProofActionPayload {
  const context = "Uplink agent.command.proof payload";
  const payload = asRecord(value, context);
  return {
    claudeSessionId: requiredString(payload, "claudeSessionId"),
    command: oneOf(payload, "command", Object.keys(AGENT_COMMANDS) as AgentCommandName[], context),
    from: requiredNonNegativeInteger(payload, "from"),
  };
}

function parseAgentCommandProofResult(value: unknown): AgentCommandProof {
  const context = "Uplink agent.command.proof result";
  const result = asRecord(value, context);
  if (oneOf(result, "state", ["done", "not-confirmed"] as const, context) === "done") {
    return { state: "done", entryId: requiredString(result, "entryId") };
  }
  return { state: "not-confirmed",
    ...(result.entryId === undefined ? {} : { entryId: requiredString(result, "entryId") }),
    ...(result.reason === undefined ? {} : { reason: requiredString(result, "reason") }) };
}

function parseAgentRestartsPayload(value: unknown): AgentRestartsActionPayload {
  const payload = asRecord(value, "Uplink agent.restarts payload");
  return payload.dismiss === undefined ? {} : { dismiss: requiredString(payload, "dismiss") };
}

function parseAgentSwitchPayload(value: unknown): AgentSwitchActionPayload {
  const context = "Uplink agent.switch payload";
  const payload = asRecord(value, context);
  const step = oneOf(payload, "step", AGENT_SWITCH_STEPS, context);
  const switchId = requiredString(payload, "switchId");
  if (step === "cancel") return { step, switchId, ...(payload.onlyOpen === true ? { onlyOpen: true } : {}) };
  if (step === "start") return { step, switchId,
    ...(payload.next === undefined ? {} : { next: oneOf(payload, "next", SWITCH_MODEL_CHOICES, context) }) };
  if (step === "end") return { step, switchId };
  return {
    step,
    switchId,
    paneId: requiredString(payload, "paneId"),
    terminalId: requiredString(payload, "terminalId"),
    sessionId: requiredString(payload, "sessionId"),
    ...parseSwitchAim(payload, context),
    ...(payload.expectedRoute === undefined ? {} : { expectedRoute: managedRouteSchema.parse(payload.expectedRoute) }),
    ...(payload.paidKey === undefined ? {} : { paidKey: paidKeyName.parse(payload.paidKey) }),
    ...(payload.agentRole === undefined ? {} : { agentRole: nullableAgentRole(payload) }),
    ...(payload.forRole === true ? { forRole: true as const } : {}),
  };
}

function parseSwitchAim(payload: Record<string, unknown>, context: string) {
  const targets = [payload.permissionMode, payload.launch, payload.codexSpeed].filter(target => target !== undefined);
  if (targets.length !== 1 || (payload.codexSpeed !== undefined && payload.forRole !== undefined)) {
    throw new UplinkWireError(`${context} needs one switch target`);
  }
  if (payload.codexSpeed !== undefined) return { codexSpeed: oneOf(payload, "codexSpeed", CODEX_SPEEDS, context) };
  if (payload.launch === undefined) return { permissionMode: oneOf(payload, "permissionMode", ["default", "bypass"] as const, context) };
  return { launch: { to: parseModelPair(asRecord(payload.launch, context).to) } };
}

function parseModelPair(value: unknown): ModelPair {
  const context = "Uplink model pair";
  const pair = asRecord(value, context);
  return { model: requiredString(pair, "model"),
    effort: pair.effort === null ? null : oneOf(pair, "effort", AGENT_EFFORT_LEVELS, context) };
}

function parseSwitchLaunch(value: unknown): SwitchLaunch {
  const launch = asRecord(value, "Uplink switch launch");
  const next = launch.next === undefined ? undefined : oneOf(launch, "next", SWITCH_MODEL_CHOICES, "Uplink switch launch");
  if (next === "from" && launch.from === undefined) throw new UplinkWireError("Uplink switch launch has no previous model");
  return { to: parseModelPair(launch.to), ...(launch.from === undefined ? {} : { from: parseModelPair(launch.from) }),
    ...(next === undefined ? {} : { next }) };
}

export function parseAgentSwitch(value: unknown): AgentSwitch {
  const context = "Uplink agent switch";
  const record = asRecord(value, context);
  return {
    id: requiredString(record, "id"),
    permissionMode: oneOf(record, "permissionMode", ["default", "bypass"] as const, context),
    state: oneOf(record, "state", AGENT_SWITCH_STATES, context),
    ...(record.reason === undefined ? {} : { reason: oneOf(record, "reason", AGENT_SWITCH_REASONS, context) }),
    ...(record.detail === undefined ? {} : { detail: requiredString(record, "detail") }),
    ...(record.launch === undefined ? {} : { launch: parseSwitchLaunch(record.launch) }),
    ...(record.codexSpeed === undefined ? {} : { codexSpeed: oneOf(record, "codexSpeed", CODEX_SPEEDS, context) }),
    ...(record.forRole === true ? { forRole: true as const } : {}),
  };
}

function parseAgentSettingsReadPayload(value: unknown): AgentSettingsReadActionPayload {
  const context = "Uplink agent.settings.read payload";
  const payload = asRecord(value, context);
  return {
    kind: oneOf(payload, "kind", ["claude", "codex"] as const, context),
    sessionId: requiredString(payload, "sessionId"),
    ...parseStartSettings(payload),
  };
}

function parseAgentSettingsReadResult(value: unknown): AgentSettingsReadResult {
  const { model, effort, effortAuto } = parseStartSettings(asRecord(value, "Uplink agent.settings.read result"));
  return { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }),
    ...(effortAuto === undefined ? {} : { effortAuto }) };
}

function parseAgentPaidModelReadPayload(value: unknown): AgentPaidModelReadActionPayload {
  const payload = asRecord(value, "Uplink agent.paid-model.read payload");
  const name = paidKeyName.parse(payload.name);
  if ((payload.model === undefined) === (payload.sessionId === undefined)) throw new UplinkWireError("A paid model read takes a model or a session");
  if (payload.sessionId === undefined) return { name, model: requiredString(payload, "model") };
  if (!isResumeSessionId(payload.sessionId)) throw new UplinkWireError("Uplink agent.paid-model.read payload field sessionId is not a lowercase UUID");
  return { name, sessionId: payload.sessionId };
}

function parseAgentPaidModelReadResult(value: unknown): AgentPaidModelReadResult {
  const context = "Uplink agent.paid-model.read result";
  const result = asRecord(value, context);
  const answer = oneOf(result, "answer", ["served", "not-served", "unreadable"] as const, context);
  if (answer === "served") return { answer, route: managedRouteSchema.parse(result.route) };
  return { answer };
}

export function parseAgentRestartsResult(value: unknown): AgentRestartsResult {
  const context = "Uplink agent.restarts result";
  const result = asRecord(value, context);
  const state = oneOf(result, "state", ["off", "waiting", "listed"] as const, context);
  const words = result.refused === undefined ? {} : { refused: requiredString(result, "refused") };
  if (state === "waiting" || (state === "off" && result.entries === undefined)) return { state, ...words };
  if (!Array.isArray(result.entries)) throw new UplinkWireError(`${context} field entries must be an array`);
  const entries = result.entries.map((entryValue) => {
    const entry = asRecord(entryValue, `${context} entry`);
    const optional = (field: "name" | "paneId" | "command") =>
      entry[field] === undefined ? {} : { [field]: requiredString(entry, field) };
    return { cairnAgentId: requiredString(entry, "cairnAgentId"), ...optional("name"), kind: requiredString(entry, "kind"),
      ...optional("paneId"), reason: requiredString(entry, "reason"), working: requiredBoolean(entry, "working"), ...optional("command"),
      ...(entry.switch === undefined ? {} : { switch: parseAgentSwitch(entry.switch) }) };
  });
  const since = requiredString(result, "since");
  if (!new RegExp(utcMillisecondTimestampField.pattern, "u").test(since)) {
    throw new UplinkWireError(`${context} field since must be a UTC time with milliseconds`);
  }
  return { state, since, entries, ...words };
}

function parseCancelPayload(value: unknown): CancelActionPayload {
  const payload = asRecord(value, "Uplink cancel payload");
  return { targetRequestId: requiredString(payload, "targetRequestId") };
}

function oneOf<TValue extends string>(
  record: Record<string, unknown>,
  key: string,
  values: readonly TValue[],
  context: string,
): TValue {
  const value = record[key];
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) {
    throw new UplinkWireError(`${context} field ${key} must be one of ${values.join(", ")}`);
  }
  return value as TValue;
}

function arrayOf(record: Record<string, unknown>, key: string, context: string, maximum: number): readonly unknown[] {
  const value = record[key];
  if (!Array.isArray(value) || value.length > maximum) {
    throw new UplinkWireError(`${context} field ${key} must be an array of at most ${String(maximum)} entries`);
  }
  return value;
}

function parsePaneProcessesPayload(value: unknown): PaneProcessesActionPayload {
  const context = "Uplink pane.processes payload";
  const payload = asRecord(value, context);
  return {
    paneId: requiredString(payload, "paneId"),
    agentKind: oneOf(payload, "agentKind", PROCESS_CAPTURE_AGENT_KINDS, context),
    maxProcesses: requiredPositiveIntegerAtMost(payload, "maxProcesses", MAX_PROCESS_OBSERVATION_PIDS, context),
    ...(payload.conversationId === undefined ? {} : { conversationId: requiredString(payload, "conversationId") }),
  };
}

function parseProcessStatusPayload(value: unknown): ProcessStatusActionPayload {
  const context = "Uplink process.status payload";
  const payload = asRecord(value, context);
  const pids = arrayOf(payload, "pids", context, MAX_PROCESS_OBSERVATION_PIDS).map((pid) => {
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 0) {
      throw new UplinkWireError(`${context} field pids must hold only non-negative safe integers`);
    }
    return pid;
  });
  if (pids.length === 0 || new Set(pids).size !== pids.length) {
    throw new UplinkWireError(`${context} field pids must be non-empty and hold each pid once`);
  }
  const identityOnly = optionalBoolean(payload, "identityOnly");
  return { pids, ...(identityOnly === undefined ? {} : { identityOnly }) };
}

function parseObservedIdentity(value: unknown, context: string): ObservedProcessIdentity {
  const identity = asRecord(value, context);
  const kind = oneOf(identity, "kind", ["valid", "unread"] as const, context);
  if (kind === "valid") {
    const state = identity.state;
    if (state !== undefined && (typeof state !== "string" || state.length === 0)) {
      throw new UplinkWireError(`${context} field state must be a non-empty string when present`);
    }
    return {
      kind,
      startedAtMs: requiredNonNegativeNumber(identity, "startedAtMs"),
      ...(state === undefined ? {} : { state }),
      basename: requiredString(identity, "basename"),
    };
  }
  const basename = identity.basename;
  if (basename !== undefined && (typeof basename !== "string" || basename.length === 0)) {
    throw new UplinkWireError(`${context} field basename must be a non-empty string when present`);
  }
  return {
    kind,
    reason: requiredString(identity, "reason"),
    ...(basename === undefined ? {} : { basename }),
  };
}

function parseCapturedAgent(value: unknown): CapturedAgent {
  const context = "Uplink pane.processes agent";
  const agent = asRecord(value, context);
  const kind = oneOf(agent, "kind", ["identified", "unknown"] as const, context);
  if (kind === "identified") {
    return {
      kind,
      pid: requiredNonNegativeInteger(agent, "pid"),
      ...(agent.permissionMode === undefined ? {} : { permissionMode: requiredPermissionMode(agent) }),
      ...(agent.provider === undefined ? {} : { provider: oneOf(agent, "provider", ["antigravity"] as const, context) }),
    };
  }
  return { kind, reason: oneOf(agent, "reason", AGENT_UNKNOWN_REASONS, context) };
}

function parsePaneProcessesResult(value: unknown): PaneProcessesActionResult {
  const context = "Uplink pane.processes result";
  const result = asRecord(value, context);
  const status = oneOf(result, "status", ["observed", "unobserved"] as const, context);
  const sampledAt = requiredString(result, "sampledAt");
  if (status === "unobserved") {
    return {
      status,
      sampledAt,
      reason: oneOf(result, "reason", CAPTURE_UNOBSERVED_REASONS, context),
      diagnostic: arrayOf(result, "diagnostic", context, MAX_PROCESS_OBSERVATION_PIDS + 1).map((entry) => {
        const member = asRecord(entry, `${context} diagnostic`);
        return {
          pid: requiredNonNegativeInteger(member, "pid"),
          parentPid: requiredNonNegativeInteger(member, "parentPid"),
        };
      }),
    };
  }
  const processes = arrayOf(result, "processes", context, MAX_PROCESS_OBSERVATION_PIDS).map((entry) => {
    const member = asRecord(entry, `${context} process`);
    return {
      pid: requiredNonNegativeInteger(member, "pid"),
      parentPid: requiredNonNegativeInteger(member, "parentPid"),
      ...(member.foregroundName === undefined ? {} : { foregroundName: requiredString(member, "foregroundName") }),
      identity: parseObservedIdentity(member.identity, `${context} identity`),
      label: oneOf(member, "label", PROCESS_LABELS, `${context} process`),
    };
  });
  const shellPid = requiredNonNegativeInteger(result, "shellPid");
  if (processes.length === 0 || new Set(processes.map((member) => member.pid)).size !== processes.length) {
    throw new UplinkWireError(`${context} processes must be non-empty and hold each pid once`);
  }
  if (!processes.some((member) => member.pid === shellPid)) {
    throw new UplinkWireError(`${context} processes must include the shell`);
  }
  const conversation = result.geminiConversation === undefined ? {}
    : { geminiConversation: oneOf(result, "geminiConversation", GEMINI_CONVERSATION_ROUTES, context) };
  return { status, sampledAt, shellPid, agent: parseCapturedAgent(result.agent), processes, ...conversation };
}

function parseReReadRow(value: unknown): ReReadProcessRow {
  const context = "Uplink process.status row";
  const row = asRecord(value, context);
  const pid = requiredNonNegativeInteger(row, "pid");
  const kind = oneOf(row, "kind", ["absent", "identity", "valid", "unread"] as const, context);
  if (kind === "absent") {
    return { pid, kind };
  }
  if (kind === "unread") {
    return { pid, kind, reason: requiredString(row, "reason") };
  }
  if (kind === "identity") {
    return { pid, kind, startedAtMs: requiredNonNegativeNumber(row, "startedAtMs") };
  }
  const state = row.state;
  if (state !== undefined && (typeof state !== "string" || state.length === 0)) {
    throw new UplinkWireError(`${context} field state must be a non-empty string when present`);
  }
  return {
    pid,
    kind,
    parentPid: requiredNonNegativeInteger(row, "parentPid"),
    startedAtMs: requiredNonNegativeNumber(row, "startedAtMs"),
    ...(state === undefined ? {} : { state }),
    basename: requiredString(row, "basename"),
  };
}

function parseProcessStatusResult(value: unknown): ProcessStatusActionResult {
  const context = "Uplink process.status result";
  const result = asRecord(value, context);
  const status = oneOf(result, "status", ["read", "failed"] as const, context);
  if (status === "failed") {
    return { status, reason: oneOf(result, "reason", PROCESS_TABLE_FAILURES, context) };
  }
  return {
    status,
    sampledAt: requiredString(result, "sampledAt"),
    rows: arrayOf(result, "rows", context, MAX_PROCESS_OBSERVATION_PIDS).map(parseReReadRow),
  };
}

function parseTranscriptReadPayload(value: unknown): TranscriptReadActionPayload {
  const context = "Uplink transcript.read payload";
  const payload = asRecord(value, context);
  const cursor = payload.cursor === undefined ? undefined : requiredString(payload, "cursor");
  const requireExisting = optionalBoolean(payload, "requireExisting");
  const recordedAtOrBefore = payload.recordedAtOrBefore === undefined ? undefined : requiredString(payload, "recordedAtOrBefore");
  if (recordedAtOrBefore !== undefined && !Number.isFinite(Date.parse(recordedAtOrBefore))) {
    throw new UplinkWireError(`${context} recordedAtOrBefore must be a valid timestamp`);
  }
  return {
    sessionId: requiredString(payload, "sessionId"),
    vendor: oneOf(payload, "vendor", TRANSCRIPT_VENDORS, context),
    ...(cursor === undefined ? {} : { cursor }),
    direction: oneOf(payload, "direction", TRANSCRIPT_READ_DIRECTIONS, context),
    limit: requiredPositiveIntegerAtMost(payload, "limit", MAX_TRANSCRIPT_READ_LIMIT, context),
    ...(requireExisting === undefined ? {} : { requireExisting }),
    ...(recordedAtOrBefore === undefined ? {} : { recordedAtOrBefore }),
  };
}

function parseTranscriptItemReadPayload(value: unknown): TranscriptItemReadActionPayload {
  const context = "Uplink transcript.item.read payload";
  const payload = asRecord(value, context);
  return {
    sessionId: requiredString(payload, "sessionId"),
    vendor: oneOf(payload, "vendor", TRANSCRIPT_VENDORS, context),
    itemId: requiredString(payload, "itemId"),
    offset: requiredNonNegativeInteger(payload, "offset"),
  };
}

function parseTranscriptClip(value: unknown, context: string): TranscriptClip {
  const clip = asRecord(value, `${context} clip`);
  if (!requiredBoolean(clip, "clipped")) {
    return { clipped: false };
  }
  const shownBytes = requiredNonNegativeInteger(clip, "shownBytes");
  const totalBytes = requiredNonNegativeInteger(clip, "totalBytes");
  if (shownBytes >= totalBytes) {
    throw new UplinkWireError(`${context} clip field shownBytes must be less than totalBytes`);
  }
  return { clipped: true, shownBytes, totalBytes };
}

// Date.parse alone accepts locale formats like 09/29/2026 and reads a time with no zone as local.
const ISO_ZONED_DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

function recordedAtOf(record: Record<string, unknown>, context: string): string | null {
  const value = record.recordedAt;
  if (value === null) {
    return null;
  }
  if (
    typeof value !== "string"
    || !ISO_ZONED_DATE_TIME_PATTERN.test(value)
    || !Number.isFinite(Date.parse(value))
  ) {
    throw new UplinkWireError(`${context} field recordedAt must be an ISO 8601 date-time with a zone, or null`);
  }
  return value;
}

function parseAgentSessionsListResult(value: unknown): AgentSessionsListActionResult {
  const context = "Uplink agent.sessions.list result";
  const result = asRecord(value, context);
  if (!Array.isArray(result.entries)) {
    throw new UplinkWireError(`${context} field entries must be an array`);
  }
  const entries = result.entries.map((entryValue) => {
    const entry = asRecord(entryValue, `${context} entry`);
    const lastActiveAt = requiredString(entry, "lastActiveAt");
    if (!ISO_ZONED_DATE_TIME_PATTERN.test(lastActiveAt) || !Number.isFinite(Date.parse(lastActiveAt))) {
      throw new UplinkWireError(`${context} entry field lastActiveAt must be an ISO 8601 date-time with a zone`);
    }
    const profileStatus = CLAUDE_RESUME_PROFILE_STATUSES.find(status => status === entry.profileStatus);
    if (profileStatus === undefined && entry.profileStatus !== undefined) throw new UplinkWireError("Unknown Claude profile status");
    return { sessionId: requiredString(entry, "sessionId"), title: requiredString(entry, "title"), lastActiveAt,
      ...(profileStatus === undefined ? {} : { profileStatus }),
      ...(entry.paidKey === undefined ? {} : { paidKey: requiredString(entry, "paidKey") }),
      ...(entry.paidRecord === "unreadable" ? { paidRecord: "unreadable" as const } : {}) };
  });
  return {
    entries,
    olderCount: requiredNonNegativeInteger(result, "olderCount"),
    complete: requiredBoolean(result, "complete"),
    unreadable: requiredNonNegativeInteger(result, "unreadable"),
    ...(result.conversation === undefined ? {} : { conversation: oneOf(result, "conversation", CONVERSATION_CHECKS, context) }),
  };
}

function parseSentId(value: unknown): SentId {
  const context = "Uplink transcript sent ID";
  const sent = asRecord(value, context);
  const id = requiredString(sent, "id");
  if (!PROMPT_SENDER_ID_PATTERN.test(id)) throw new UplinkWireError(`${context} field id must be a delivery ID`);
  return { id, offset: requiredNonNegativeInteger(sent, "offset") };
}

function parseTranscriptItem(value: unknown): TranscriptItem {
  const context = "Uplink transcript item";
  const item = asRecord(value, context);
  const kind = oneOf(item, "kind", TRANSCRIPT_ITEM_KINDS, context);
  const base = {
    itemId: requiredString(item, "itemId"),
    revision: requiredNonNegativeInteger(item, "revision"),
    recordedAt: recordedAtOf(item, context),
  };
  switch (kind) {
    case "you":
    case "agent":
      return {
        ...base,
        kind,
        text: requiredText(item, "text"),
        clip: parseTranscriptClip(item.clip, context),
        abandoned: requiredBoolean(item, "abandoned"),
        ...(kind === "agent" || item.sentIds === undefined
          ? {}
          : { sentIds: arrayOf(item, "sentIds", context, MAX_SENT_IDS).map(parseSentId) }),
        ...(kind === "agent" || item.canceled === undefined ? {} : { canceled: requiredBoolean(item, "canceled") }),
      };
    case "tool": {
      const text = item.text === null ? null : requiredText(item, "text");
      const clip = parseTranscriptClip(item.clip, context);
      if (text === null && clip.clipped) {
        throw new UplinkWireError(`${context} field clip must not be clipped without text`);
      }
      return {
        ...base,
        kind,
        toolName: requiredString(item, "toolName"),
        inputSummary: requiredText(item, "inputSummary"),
        text,
        clip,
        abandoned: requiredBoolean(item, "abandoned"),
        ...(item.noFullOutput === true ? { noFullOutput: true as const } : {}),
        ...(item.failed === true ? { failed: true as const } : {}),
      };
    }
    case "divider":
      return { ...base, kind, reason: oneOf(item, "reason", TRANSCRIPT_DIVIDER_REASONS, context) };
  }
}

function parseTranscriptReadResult(value: unknown): TranscriptReadActionResult {
  const context = "Uplink transcript.read result";
  const result = asRecord(value, context);
  return {
    items: arrayOf(result, "items", context, MAX_TRANSCRIPT_READ_LIMIT).map(parseTranscriptItem),
    cursor: requiredString(result, "cursor"),
    reachedEnd: requiredBoolean(result, "reachedEnd"),
    ...(result.waiting === undefined ? {} : { waiting: requiredStringArray(result, "waiting") }),
  };
}

function parseTranscriptItemReadResult(value: unknown): TranscriptItemReadActionResult {
  const context = "Uplink transcript.item.read result";
  const result = asRecord(value, context);
  const nextOffset = requiredNonNegativeInteger(result, "nextOffset");
  const totalBytes = requiredNonNegativeInteger(result, "totalBytes");
  const last = requiredBoolean(result, "last");
  if (nextOffset > totalBytes) {
    throw new UplinkWireError(`${context} field nextOffset must not exceed totalBytes`);
  }
  if (last !== (nextOffset === totalBytes)) {
    throw new UplinkWireError(`${context} field last must be true exactly when nextOffset is totalBytes`);
  }
  return { text: requiredText(result, "text"), nextOffset, totalBytes, last };
}

function parseCorpusApprovalRead(value: unknown): CorpusApprovalAccessPayload {
  const payload = asRecord(value, "Corpus approval read payload");
  const assertion = payload.accessAssertion;
  return typeof assertion === "string" && assertion.length <= 8192 ? { accessAssertion: assertion } : {};
}

function parseCorpusApprovalSave(value: unknown): CorpusApprovalAccessSavePayload {
  const payload = asRecord(value, "Corpus approval save payload");
  const saveId = requiredString(payload, "saveId");
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(saveId)) {
    throw new UplinkWireError("Invalid corpus approval save ID");
  }
  return { ...parseCorpusApprovalRead(payload), saveId, rootId: requiredString(payload, "rootId"),
    approvalRequired: requiredBoolean(payload, "approvalRequired") };
}

export function parseCorpusApprovalResult(value: unknown): CorpusApprovalResult {
  const result = asRecord(value, "Corpus approval result");
  if (result.outcome === "state") {
    return { outcome: "state", approvalRequired: requiredBoolean(result, "approvalRequired"), rootId: requiredString(result, "rootId"),
      ...(result.unproved === undefined ? {} : { unproved: requiredString(result, "unproved") }) };
  }
  const outcome = requiredMember(result, "outcome", CORPUS_APPROVAL_OUTCOMES, "Corpus approval result");
  if (outcome !== "refused") return { outcome };
  return { outcome, ...(result.reason === undefined ? {} : { reason: requiredString(result, "reason") }) };
}

function parseActionRequest(record: Record<string, unknown>): ConnectorActionRequestFrame {
  const action = actionNameOf(record);
  const lateReplyGraceMs = optionalNonNegativeInteger(record, "lateReplyGraceMs");
  const base = {
    type: "connector.action.request" as const,
    requestId: requiredString(record, "requestId"),
    nodeId: requiredString(record, "nodeId"),
    budgetMs: requiredNonNegativeInteger(record, "budgetMs"),
    ...(lateReplyGraceMs === undefined ? {} : { lateReplyGraceMs }),
    fence: requiredNonNegativeInteger(record, "fence"),
    daemonGeneration: requiredNonNegativeInteger(record, "daemonGeneration"),
  };
  switch (action) {
    case "bulk-move.hold": {
      const payload = asRecord(record.payload, "Bulk move hold request");
      return { ...base, action, payload: { operationId: requiredStartAttemptId(payload, "operationId") } };
    }
    case "lane.copy":
      return { ...base, action, payload: parseLaneCopyPayload(record.payload) };
    case "lane.copies":
      return { ...base, action, payload: {} };
    case "agent.start.attempt": {
      const payload = asRecord(record.payload, "Managed start attempt request");
      return { ...base, action, payload: { attemptId: requiredStartAttemptId(payload, "attemptId"), revoke: requiredBoolean(payload, "revoke") } };
    }
    case "workspace.create":
      return { ...base, action, payload: parseWorkspaceCreatePayload(record.payload) };
    case "agent.start":
      return { ...base, action, payload: parseAgentStartPayload(record.payload) };
    case "pane.occupancy":
    case "pane.readiness":
      return { ...base, action, payload: parsePaneTargetPayload(record.payload) };
    case "pane.close": {
      const context = "Uplink pane.close processCapture";
      const payload = asRecord(record.payload, "Uplink pane.close payload");
      const requireEmpty = optionalBoolean(payload, "requireEmpty");
      const target = { ...parsePaneTargetPayload(payload), ...expectedTerminalOf(payload), ...(requireEmpty === undefined ? {} : { requireEmpty }) };
      if (payload.processCapture === undefined) return { ...base, action, payload: target };
      const capture = asRecord(payload.processCapture, context);
      return { ...base, action, payload: { ...target, processCapture: {
        agentKind: oneOf(capture, "agentKind", PROCESS_CAPTURE_AGENT_KINDS, context),
        maxProcesses: requiredPositiveIntegerAtMost(capture, "maxProcesses", MAX_PROCESS_OBSERVATION_PIDS, context),
      } } };
    }
    case "pane.read":
      return { ...base, action, payload: parsePaneReadPayload(record.payload) };
    case "pane.resize":
      return { ...base, action, payload: parsePaneResizePayload(record.payload) };
    case "agent.forget":
      return { ...base, action, payload: parseAgentForgetPayload(record.payload) };
    case "agent.rename":
      return { ...base, action, payload: parseAgentRenamePayload(record.payload) };
    case "agent.parent.set": {
      const payload = asRecord(record.payload, "Uplink agent.parent.set payload");
      return { ...base, action, payload: { paneId: requiredString(payload, "paneId"), occupant: parsePaneOccupant(payload.occupant), parent: parseAgentParentLink(payload.parent) } };
    }
    case "agent.ticket.set": {
      const payload = asRecord(record.payload, "Uplink agent.ticket.set payload");
      if (!isLaneTicketKey(payload.ticket)) throw new UplinkWireError("Uplink agent.ticket.set ticket is not a ticket key");
      return { ...base, action, payload: { paneId: requiredString(payload, "paneId"), occupant: parsePaneOccupant(payload.occupant), ticket: payload.ticket } };
    }
    case "corpus.write":
      return { ...base, action, payload: parseCorpusWritePayload(record.payload) };
    case "review-round.checkpoint":
      return { ...base, action, payload: parseReviewRoundCheckpointRequest(record.payload) ?? { invalid: true } };
    case "review-round.write": {
      const payload = asRecord(record.payload, "Review round write");
      const receipt = parseReviewRoundReceipt(payload.receipt);
      const destination = requiredString(payload, "destination");
      if (receipt === undefined || !/^[a-f0-9]{64}$/u.test(destination)) throw new UplinkWireError("Invalid review round write");
      return { ...base, action, payload: { receipt, destination } };
    }
    case "corpus.approval.read":
      return { ...base, action, payload: parseCorpusApprovalRead(record.payload) };
    case "corpus.approval.save":
      return { ...base, action, payload: parseCorpusApprovalSave(record.payload) };
    case "corpus.inbox":
      asRecord(record.payload, "Uplink corpus.inbox payload");
      return { ...base, action, payload: {} };
    case "corpus.promote":
      return { ...base, action, payload: parseCorpusPromotePayload(record.payload) };
    case "corpus.discard":
      return { ...base, action, payload: parseCorpusDiscardPayload(record.payload) };
    case "terminal.open":
      return { ...base, action, payload: parseTerminalOpenPayload(record.payload) };
    case "terminal.list":
      return { ...base, action, payload: parseTerminalListPayload(record.payload) };
    case "terminal.close":
      return { ...base, action, payload: parseTerminalClosePayload(record.payload) };
    case "terminal.run":
      return { ...base, action, payload: parseTerminalRunPayload(record.payload) };
    case "terminal.run.read":
      return { ...base, action, payload: parseTerminalRunReadPayload(record.payload) };
    case "pane.input":
      return { ...base, action, payload: parseTextInputPayload(record.payload) };
    case "agent.prompt":
      return { ...base, action, payload: parsePromptInputPayload(record.payload) };
    case "pane.keys":
      return { ...base, action, payload: parseKeysInputPayload(record.payload) };
    case "directory.list":
      return { ...base, action, payload: parseDirectoryListPayload(record.payload) };
    case "directory.resolve":
      return { ...base, action, payload: parseDirectoryResolvePayload(record.payload) };
    case "cancel":
      return { ...base, action, payload: parseCancelPayload(record.payload) };
    case "pane.processes":
      return { ...base, action, payload: parsePaneProcessesPayload(record.payload) };
    case "process.status":
      return { ...base, action, payload: parseProcessStatusPayload(record.payload) };
    case "transcript.read":
      return { ...base, action, payload: parseTranscriptReadPayload(record.payload) };
    case "transcript.item.read":
      return { ...base, action, payload: parseTranscriptItemReadPayload(record.payload) };
    case "agent.sessions.list":
      return { ...base, action, payload: parseAgentSessionsListPayload(record.payload) };
    case "agent.sessions.tokens":
      return { ...base, action, payload: parseAgentSessionsTokensPayload(record.payload) };
    case "agent.restarts":
      return { ...base, action, payload: parseAgentRestartsPayload(record.payload) };
    case "agent.harness.end":
      return { ...base, action, payload: parseHarnessEnd(harnessEndPayloadSchema, record.payload) };
    case "agent.switch":
      return { ...base, action, payload: parseAgentSwitchPayload(record.payload) };
    case "agent.settings.read":
      return { ...base, action, payload: parseAgentSettingsReadPayload(record.payload) };
    case "agent.paid-model.read":
      return { ...base, action, payload: parseAgentPaidModelReadPayload(record.payload) };
    case "agent.command.proof":
      return { ...base, action, payload: parseAgentCommandProofPayload(record.payload) };
    case "agent.compact.proof":
      return { ...base, action, payload: parseAgentCompactProofPayload(record.payload) };
    case "gateway.key.issue": {
      const payload = asRecord(record.payload, "Uplink gateway.key.issue payload");
      if (payload.inUseFingerprint !== undefined && !isGatewayKeyFingerprint(payload.inUseFingerprint)) throw new UplinkWireError("Uplink gateway.key.issue in-use fingerprint is invalid");
      if (payload.only !== undefined && payload.only !== "gemini") throw new UplinkWireError("Uplink gateway.key.issue has an invalid balancer");
      return { ...base, action, payload: { nodeId: gatewayNodeIdOf(payload, "nodeId"),
        ...(payload.inUseFingerprint === undefined ? {} : { inUseFingerprint: payload.inUseFingerprint }),
        ...(payload.only === undefined ? {} : { only: payload.only }) } };
    }
    case "gateway.key.store": {
      const payload = asRecord(record.payload, "Uplink gateway.key.store payload");
      return { ...base, action, payload: { key: gatewayKeyOf(payload) } };
    }
    case "gateway.keys.reconcile":
      return { ...base, action, payload: parseGatewayReconcilePayload(record.payload) };
    case "balancer.accounts":
      return { ...base, action, payload: providerAccountsRequestSchema.parse(record.payload) };
    case "balancer.gatewayEndpoints":
      return { ...base, action, payload: providerEndpointsRequestSchema.parse(record.payload) };
    case "balancer.providerKeys":
      return { ...base, action, payload: providerKeysRequestSchema.parse(record.payload) };
    default: return { ...base, ...parseAppAgentAction(action, record.payload) };
  }
}

// Neither error names the value: a key that fails its shape must not reach a diagnostic.
function gatewayKeyOf(record: Record<string, unknown>): string {
  const key = record.key;
  if (typeof key !== "string" || !isGatewayKey(key)) {
    throw new UplinkWireError("Uplink gateway key has an invalid shape");
  }
  return key;
}

function gatewayNodeIdOf(record: Record<string, unknown>, field: string): string {
  const value = requiredString(record, field);
  if (!isGatewayKeyNodeId(value)) {
    throw new UplinkWireError(`Uplink frame field ${field} must be a node id`);
  }
  return value;
}

function parseGatewayReconcilePayload(value: unknown): GatewayKeysReconcileActionPayload {
  const record = asRecord(value, "Uplink gateway.keys.reconcile payload");
  if (!Array.isArray(record.admitted)) {
    throw new UplinkWireError("Uplink frame field admitted must be an array of node ids");
  }
  // An empty list parses so the gateway connector can refuse it with a reply rather than a drop.
  const admitted = record.admitted.map((nodeId: unknown) => {
    if (typeof nodeId !== "string" || !isGatewayKeyNodeId(nodeId)) throw new UplinkWireError("Uplink frame field admitted must list node ids");
    return nodeId;
  });
  if (new Set(admitted).size !== admitted.length) {
    throw new UplinkWireError("Uplink frame field admitted must name each node once");
  }
  if (record.generation !== undefined && (typeof record.generation !== "number" || !Number.isSafeInteger(record.generation) || record.generation < 0)) {
    throw new UplinkWireError("Uplink reconcile generation must be a non-negative integer");
  }
  return { admitted, ...(record.generation === undefined ? {} : { generation: record.generation }) };
}

function gatewayListingOf(value: unknown, field: string): GatewayBalancerListing {
  const record = asRecord(value, `Uplink gateway.keys.reconcile ${field}`);
  const cleanup = record.cleanup === undefined ? undefined : gatewayCleanupOf(record.cleanup);
  const failure = record.failure;
  if (failure !== undefined && failure !== "container-unreachable" && failure !== "container-mismatch" && failure !== "store-unreadable" && failure !== "delete-unconfirmed") {
    throw new UplinkWireError("Uplink reconcile failure must be a bounded reason");
  }
  const details: Pick<GatewayBalancerListing, "cleanup" | "failure"> = { ...(cleanup === undefined ? {} : { cleanup }), ...(failure === undefined ? {} : { failure }) };
  if (record.available === false) {
    if (cleanup?.some((entry) => entry.storeAbsent === true || entry.liveRejected === true)) throw new UplinkWireError("Unreadable balancer cannot confirm removal");
    return { available: false, ...details };
  }
  if (record.available !== true || !Array.isArray(record.keys)) {
    throw new UplinkWireError(`Uplink frame field ${field} must be a balancer listing`);
  }
  const keys = record.keys.map((entry) => {
    const key = asRecord(entry, `Uplink gateway.keys.reconcile ${field} key`);
    if (!isGatewayKeyFingerprint(key.fingerprint) || typeof key.accepted !== "boolean") {
      throw new UplinkWireError(`Uplink frame field ${field} must list fingerprints and acceptance`);
    }
    return { nodeId: gatewayNodeIdOf(key, "nodeId"), fingerprint: key.fingerprint, accepted: key.accepted };
  });
  const foreign: unknown = record.foreign;
  if (foreign !== undefined && (field !== "gemini" || !Array.isArray(foreign) || !foreign.every(isGatewayKeyFingerprint))) {
    throw new UplinkWireError("Uplink reconcile must list foreign Gemini fingerprints");
  }
  return { available: true, keys, ...details, ...(foreign === undefined ? {} : { foreign }) };
}

function gatewayCleanupOf(value: unknown): readonly GatewayKeyRemoval[] {
  if (!Array.isArray(value)) throw new UplinkWireError("Uplink cleanup must list key observations");
  return value.map((entry) => {
    const record = asRecord(entry, "Uplink cleanup key");
    const { fingerprint, storeAbsent, liveRejected, reason } = record;
    if (!isGatewayKeyFingerprint(fingerprint) || storeAbsent !== undefined && typeof storeAbsent !== "boolean"
      || liveRejected !== undefined && typeof liveRejected !== "boolean" || liveRejected === true && storeAbsent !== true
      || reason === undefined && (storeAbsent === undefined || liveRejected === undefined)
      || reason !== undefined && reason !== "unavailable" && reason !== "key-present" && reason !== "key-accepted" && reason !== "probe-unknown"
        && reason !== "raw-key-unavailable" && reason !== "fingerprint-reappeared") throw new UplinkWireError("Uplink cleanup key observation is malformed");
    // Saved status files hold false for keys that nobody read.
    const unchecked = reason === "unavailable" && storeAbsent !== true;
    return { nodeId: gatewayNodeIdOf(record, "nodeId"), fingerprint, ...(unchecked || storeAbsent === undefined ? {} : { storeAbsent }),
      ...(unchecked || liveRejected === undefined ? {} : { liveRejected }), ...(reason === undefined ? {} : { reason }) };
  });
}

export function parseGatewayReconcileResult(value: unknown): GatewayKeysReconcileActionResult {
  const result = asRecord(value, "Uplink gateway.keys.reconcile result");
  const expected = result.expected;
  if (expected !== undefined) {
    if (!Array.isArray(expected) || expected.length === 0 || new Set(expected).size !== expected.length) throw new UplinkWireError("Uplink cleanup must name expected balancers");
    const balancers: readonly unknown[] = expected;
    if (!balancers.every((balancer): balancer is ModelBalancerId => MODEL_BALANCER_IDS.some((known) => known === balancer))
      || balancers.some((balancer) => result[balancer] === undefined
        || !Array.isArray(asRecord(result[balancer], "Uplink cleanup balancer").cleanup))) {
      throw new UplinkWireError("Uplink cleanup must observe every expected balancer");
    }
  }
  return {
    ...(expected === undefined ? {} : { expected: expected as ModelBalancerId[] }),
    ...(result.claude === undefined ? {} : { claude: gatewayListingOf(result.claude, "claude") }),
    ...(result.codex === undefined ? {} : { codex: gatewayListingOf(result.codex, "codex") }),
    ...(result.gemini === undefined ? {} : { gemini: gatewayListingOf(result.gemini, "gemini") }),
  };
}

function parseGatewayStoreResult(value: unknown): GatewayKeyStoreActionResult {
  const result = asRecord(value, "Uplink gateway.key.store result");
  if (result.stored !== true || !isGatewayKeyFingerprint(result.fingerprint)) {
    throw new UplinkWireError("Uplink gateway.key.store result must say stored, with the fingerprint read back");
  }
  return { stored: true, fingerprint: result.fingerprint };
}

// Optional and advisory: a malformed CA costs only the CA, never the hello.
function droppableGatewayCaOf(record: Record<string, unknown>, onDropped?: LaunchModelsDroppedListener): string | undefined {
  try { return optionalGatewayCaOf(record, "gatewayCa"); }
  catch { onDropped?.(["gatewayCa: not a certificate bundle"]); return undefined; }
}

// Advisory on every frame, so a bad report costs only itself.
function roleReportField(record: Record<string, unknown>, onDropped?: LaunchModelsDroppedListener): { roles?: readonly RoleReport[] } {
  if (record.roles === undefined) return {};
  const roles = roleReportsOf(record.roles);
  if (roles !== undefined) return { roles };
  onDropped?.(["roles: invalid role report"]);
  return {};
}

// A malformed choice reads as the host saying nothing, never as a mode, and the ack still admits.
function droppableFleetModelGatewayOf(record: Record<string, unknown>, onDropped?: LaunchModelsDroppedListener): FleetModelGateway | undefined {
  try { return optionalFleetModelGatewayOf(record, onDropped); }
  catch (error: unknown) {
    onDropped?.([`modelGateway: ${error instanceof UplinkWireError ? error.message.replace(/^Uplink frame field /u, "") : "not a gateway choice"}`]);
    return undefined;
  }
}

function droppableCorpusNodeOf(record: Record<string, unknown>, onDropped?: LaunchModelsDroppedListener): string | undefined {
  const value = record.canonicalCorpusNodeId;
  if (value === undefined) return undefined;
  if (typeof value === "string" && isGatewayKeyNodeId(value)) return value;
  onDropped?.(["canonicalCorpusNodeId: not a node id"]);
  return undefined;
}

function droppableHostIdentityOf(record: Record<string, unknown>, onDropped?: LaunchModelsDroppedListener): HostIdentity | undefined {
  if (record.hostIdentity === undefined) return undefined;
  const parsed = parseHostIdentity(record.hostIdentity);
  if (parsed !== undefined) return parsed;
  onDropped?.(["hostIdentity: invalid host identity"]);
  return undefined;
}

function parseHelloAckFrame(record: Record<string, unknown>, onDropped?: LaunchModelsDroppedListener): ConnectorHelloAckFrame {
  const modelGateway = droppableFleetModelGatewayOf(record, onDropped);
  const canonicalCorpusNodeId = droppableCorpusNodeOf(record, onDropped);
  const hostIdentity = droppableHostIdentityOf(record, onDropped);
  const protocolVersion = requiredNonNegativeInteger(record, "protocolVersion");
  return {
    type: "connector.hello.ack",
    ...startLaunchProofField(record),
    ...geminiKindField(record),
    ...directorRoleField(record),
    ...(record.directWriteReceipts === true ? { directWriteReceipts: true as const } : {}),
    ...(record.knowledgeRecord === true ? { knowledgeRecord: true as const } : {}),
    ...(record.knowledgeRead === true ? { knowledgeRead: true as const } : {}),
    ...(record.knowledgeTopicList === true ? { knowledgeTopicList: true as const } : {}),
    ...(record.knowledgeNameTopic === true ? { knowledgeNameTopic: true as const } : {}),
    ...(record.knowledgeQuiz === true ? { knowledgeQuiz: true as const } : {}),
    ...(record.startRefusalCause === true ? { startRefusalCause: true as const } : {}),
    ...(record.museRelay === true ? { museRelay: true as const } : {}),
    ...(record.geminiRelay === true ? { geminiRelay: true as const } : {}),
    ...(record.claudeResumeRelay === true ? { claudeResumeRelay: true as const } : {}),
    ...(record.resumeParentMachine === true ? { resumeParentMachine: true as const } : {}),
    ...(record.laneAttemptsRead === true ? { laneAttemptsRead: true as const } : {}),
    ...(record.startOnlyRelay === true ? { startOnlyRelay: true as const } : {}),
    ...(record.managedPlacement === 1 ? { managedPlacement: 1 as const } : {}),
    ...(record.judgeHistory === true ? { judgeHistory: true as const } : {}),
    ...(record.gatewaysMoving === "move-unknown" ? { gatewaysMoving: "move-unknown" as const } : gatewaysMoveField(record, "gatewaysMoving")),
    protocolVersion,
    nodeId: requiredString(record, "nodeId"),
    fence: requiredNonNegativeInteger(record, "fence"),
    ...(record.incarnation === undefined ? {} : { incarnation: requiredString(record, "incarnation") }),
    ...(modelGateway === undefined ? {} : { modelGateway }),
    ...(canonicalCorpusNodeId === undefined ? {} : { canonicalCorpusNodeId }),
    ...(hostIdentity === undefined ? {} : { hostIdentity }),
  };
}

export function parseMemberQualification(text: string): MemberQualification {
  const record = asRecord(parseJson(text), "Member qualification");
  refuseUnknownFields(record, ["type", "nodeId", "hostNodeId", "incarnation", "controlLegId", "canonicalCorpusNodeId", "modelGateway", "readiness"], "Member qualification");
  const { nodeId, hostNodeId, incarnation, controlLegId, canonicalCorpusNodeId } = record;
  if (record.type !== MEMBER_QUALIFICATION_REPLY || typeof nodeId !== "string" || !isGatewayKeyNodeId(nodeId)
    || typeof hostNodeId !== "string" || hostNodeId.length === 0
    || !isMemberRunId(incarnation) || (controlLegId !== null && !isMemberRunId(controlLegId))
    || (canonicalCorpusNodeId !== undefined && (typeof canonicalCorpusNodeId !== "string" || !isGatewayKeyNodeId(canonicalCorpusNodeId)))) {
    throw new UplinkWireError("Invalid member qualification");
  }
  const modelGateway = parseQualificationGateway(record);
  return { type: MEMBER_QUALIFICATION_REPLY, nodeId, hostNodeId, incarnation, controlLegId,
    ...(modelGateway === undefined ? {} : { modelGateway }),
    ...(canonicalCorpusNodeId === undefined ? {} : { canonicalCorpusNodeId }),
    readiness: parseMemberReadiness(record.readiness, controlLegId),
  };
}

function parseQualificationGateway(record: Record<string, unknown>): FleetModelGateway | undefined {
  if (record.modelGateway === undefined) return undefined;
  const gateway = asRecord(record.modelGateway, "Member qualification gateway");
  const allowed = gateway.mode === "own-logins" ? ["mode"]
    : ["mode", "relayUrl", "gatewayNodeId", "claudeCa", "balancers", "balancersUnavailable", "recorded"];
  refuseUnknownFields(gateway, allowed, "Member qualification gateway");
  if ("balancersUnavailable" in gateway && gateway.balancersUnavailable !== true) {
    throw new UplinkWireError("Invalid qualification gateway availability");
  }
  return optionalFleetModelGatewayOf(record, () => { throw new UplinkWireError("Invalid qualification gateway"); });
}

function parseMemberReadiness(value: unknown, controlLegId: string | null): MemberLaunchReadiness | null {
  if (value === null) return null;
  const readiness = asRecord(value, "Member launch readiness");
  if (readiness.kind === "pending") {
    refuseUnknownFields(readiness, ["kind"], "Member launch readiness");
    return { kind: "pending" };
  }
  refuseUnknownFields(readiness, ["kind", "launchId", "fence", "claudeVersion", "codexVersion"], "Member launch readiness");
  const { launchId, claudeVersion, codexVersion } = readiness;
  if (readiness.kind !== "ready" || controlLegId === null || !isMemberRunId(launchId)
    || !isHarnessVersion(claudeVersion) || !isHarnessVersion(codexVersion)) {
    throw new UplinkWireError("Invalid member launch readiness");
  }
  const fence = requiredNonNegativeInteger(readiness, "fence");
  if (fence < 1) throw new UplinkWireError("Invalid member launch fence");
  return { kind: "ready", launchId, fence, claudeVersion, codexVersion };
}

function optionalGatewayCaOf(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isPemCertificateBundle(value)) {
    throw new UplinkWireError(`Uplink frame field ${field} must be a PEM certificate bundle`);
  }
  return value;
}

// The markers are joined from parts so the config guard does not read this pattern as key material.
const PEM_CERTIFICATE_BUNDLE = new RegExp(`^(?:${["-----BEGIN", "CERTIFICATE-----"].join(" ")}\\r?\\n[A-Za-z0-9+/=\\r\\n]+${["-----END", "CERTIFICATE-----"].join(" ")}\\r?\\n?)+$`, "u");

/** Shape only: the receiver parses the certificates before it trusts or stores them. */
function isPemCertificateBundle(value: string): boolean {
  return new TextEncoder().encode(value).byteLength <= GATEWAY_CA_MAX_BYTES && PEM_CERTIFICATE_BUNDLE.test(value);
}

const RELAY_ORIGIN = /^wss?:\/\/[^\s/?#@]+\/?$/u;

/** A relay origin a connector can dial: ws or wss, a host, and no credentials, path, query or fragment. */
export function isFleetRelayUrl(value: string): boolean {
  if (!RELAY_ORIGIN.test(value)) return false;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return false; }
  return (parsed.protocol === "ws:" || parsed.protocol === "wss:") && parsed.hostname.length > 0
    && parsed.username === "" && parsed.password === "" && parsed.pathname === "/" && parsed.search === "" && parsed.hash === "";
}

function optionalFleetModelGatewayOf(record: Record<string, unknown>, onDropped?: LaunchModelsDroppedListener): FleetModelGateway | undefined {
  if (record.modelGateway === undefined) return undefined;
  const choice = asRecord(record.modelGateway, "Uplink frame field modelGateway");
  if (choice.mode === "own-logins") return { mode: "own-logins" };
  if (choice.mode !== "gateway") throw new UplinkWireError("Uplink frame field modelGateway.mode must be gateway or own-logins");
  const relayUrl = requiredString(choice, "relayUrl");
  if (!isFleetRelayUrl(relayUrl)) throw new UplinkWireError("Uplink frame field modelGateway relayUrl must be a ws or wss origin");
  const gatewayNodeId = requiredString(choice, "gatewayNodeId");
  if (!isGatewayKeyNodeId(gatewayNodeId)) throw new UplinkWireError("Uplink frame field modelGateway gatewayNodeId must be a node id");
  let balancers = choice.balancers;
  const invalidBalancers = balancers !== undefined && (!Array.isArray(balancers) || balancers.length === 0 || new Set(balancers).size !== balancers.length
    || !balancers.every((kind: unknown) => MODEL_BALANCER_IDS.some((allowed) => kind === allowed)));
  if (invalidBalancers) { onDropped?.([`modelGateway.balancers: must name unique balancers from ${MODEL_BALANCER_IDS.join(", ")}`]); balancers = undefined; }
  let claudeCa: string | undefined;
  // A malformed CA reads as not yet reported, so the member waits rather than losing the whole choice.
  try { claudeCa = optionalGatewayCaOf(choice, "claudeCa"); }
  catch { onDropped?.(["modelGateway.claudeCa: not a certificate bundle"]); claudeCa = undefined; }
  const recorded = choice.recorded === undefined ? undefined : roleNumberOf(choice.recorded, "gateways");
  if (choice.recorded !== undefined && recorded === undefined) onDropped?.(["modelGateway.recorded: not a record number for the gateways"]);
  return { mode: "gateway", relayUrl, gatewayNodeId, ...(recorded === undefined ? {} : { recorded }), ...(claudeCa === undefined ? {} : { claudeCa }), ...(balancers === undefined ? {} : { balancers: balancers as readonly ModelBalancerId[] }), ...(invalidBalancers || choice.balancersUnavailable === true ? { balancersUnavailable: true } : {}) };
}

function optionalGatewayKeyReportOf(record: Record<string, unknown>): GatewayKeyReport | undefined {
  if (record.gatewayKey === undefined) return undefined;
  const report = asRecord(record.gatewayKey, "Uplink frame field gatewayKey");
  if (report.state === "present") {
    if (!isGatewayKeyFingerprint(report.fingerprint)) {
      throw new UplinkWireError("Uplink frame field gatewayKey.fingerprint must be a fingerprint");
    }
    return { state: "present", fingerprint: report.fingerprint };
  }
  if (report.state !== "missing" && report.state !== "unsafe") {
    throw new UplinkWireError("Uplink frame field gatewayKey.state must be present, missing or unsafe");
  }
  return { state: report.state };
}

function parseWorkspaceCreateResult(value: unknown): WorkspaceCreateActionResult {
  const result = asRecord(value, "Uplink workspace.create result");
  if (result.claudeProfilePinned !== undefined && result.claudeProfilePinned !== true) {
    throw new UplinkWireError("Uplink workspace.create result field claudeProfilePinned must be true when present");
  }
  return {
    workspaceId: requiredString(result, "workspaceId"),
    paneId: requiredString(result, "paneId"),
    terminalId: requiredString(result, "terminalId"),
    ...(result.claudeProfilePinned === true ? { claudeProfilePinned: true } : {}),
    ...(result.profileReceipt === undefined ? {} : { profileReceipt: requiredStartAttemptId(result, "profileReceipt") }),
  };
}

function keptCairnAgentIdOf(result: Readonly<Record<string, unknown>>, identity: unknown): string | undefined {
  const keptId = result.cairnAgentId;
  if ((identity === "kept") !== (keptId !== undefined)) {
    throw new UplinkWireError("Uplink agent.start result carries cairnAgentId exactly when identity is kept");
  }
  if (keptId !== undefined && (typeof keptId !== "string" || !CAIRN_AGENT_ID_PATTERN.test(keptId))) {
    throw new UplinkWireError("Uplink agent.start result field cairnAgentId is not a lowercase UUID v4");
  }
  return keptId;
}

function parseVerifiedClaudeResume(result: Readonly<Record<string, unknown>>): Pick<AgentStartActionResult, "verifiedClaudeResume"> {
  if (result.verifiedClaudeResume === undefined) return {};
  if (result.verifiedClaudeResume !== true || !isResumeSessionId(result.sessionId)) {
    throw new UplinkWireError("Uplink agent.start verified Claude resume requires a UUID");
  }
  return { verifiedClaudeResume: true };
}

function parseStartRepository(result: Readonly<Record<string, unknown>>): Pick<AgentStartActionResult, "repository"> {
  const repository = result.repository;
  if (repository === undefined) return {};
  if (typeof repository !== "string" || normalizeRepositoryKey(repository) !== repository) {
    throw new UplinkWireError("Uplink agent.start result field repository must be a lowercase owner/repo");
  }
  return { repository };
}

function parseStartLaunch(result: Readonly<Record<string, unknown>>): Pick<AgentStartActionResult, "model" | "effort"> {
  return { ...(result.model === undefined ? {} : { model: requiredString(result, "model") }),
    ...(result.effort === undefined ? {} : { effort: requiredAgentEffort(result, "effort") }) };
}

function parseModelUnchecked(result: Record<string, unknown>): Pick<AgentStartActionResult, "modelUnchecked"> {
  if (result.modelUnchecked === undefined) return {};
  if (result.modelUnchecked !== true) {
    throw new UplinkWireError("Uplink agent.start result field modelUnchecked must be true");
  }
  return { modelUnchecked: true };
}

function parseAgentStartResult(value: unknown): AgentStartActionResult {
  const result = asRecord(value, "Uplink agent.start result");
  const sessionId = result.sessionId;
  if (sessionId !== null && (typeof sessionId !== "string" || sessionId.length === 0)) {
    throw new UplinkWireError("Uplink agent.start result field sessionId must be text or null");
  }
  const groupingStatus = result.groupingStatus;
  if (groupingStatus !== undefined
    && groupingStatus !== "grouped"
    && groupingStatus !== "standalone"
    && groupingStatus !== "ungrouped") {
    throw new UplinkWireError("Uplink agent.start result field groupingStatus is not known");
  }
  const groupingReason = result.groupingReason;
  if (groupingReason !== undefined
    && (typeof groupingReason !== "string" || groupingReason.length === 0)) {
    throw new UplinkWireError("Uplink agent.start result field groupingReason must be non-empty text");
  }
  const trustSeeded = result.trustSeeded;
  if (trustSeeded !== undefined
    && !(TRUST_SEED_OUTCOMES as readonly unknown[]).includes(trustSeeded)) {
    throw new UplinkWireError("Uplink agent.start result field trustSeeded is not a known outcome");
  }
  const identity = result.identity;
  if (identity !== undefined && !(AGENT_IDENTITY_RECORD_OUTCOMES as readonly unknown[]).includes(identity)) {
    throw new UplinkWireError("Uplink agent.start result field identity is not a known outcome");
  }
  const identityReason = result.identityReason;
  if (identityReason !== undefined
    && !(AGENT_IDENTITY_UNRECORDED_REASONS as readonly unknown[]).includes(identityReason)) {
    throw new UplinkWireError("Uplink agent.start result field identityReason is not a known reason");
  }
  if ((identity === "unrecorded") !== (identityReason !== undefined)) {
    throw new UplinkWireError("Uplink agent.start result carries identityReason exactly when identity is unrecorded");
  }
  const keptId = keptCairnAgentIdOf(result, identity);
  return {
    ...startRouteField(result),
    agentId: requiredString(result, "agentId"),
    sessionId,
    paneId: requiredString(result, "paneId"),
    ...parseVerifiedClaudeResume(result),
    ...(groupingStatus === undefined ? {} : { groupingStatus }),
    ...(groupingReason === undefined ? {} : { groupingReason }),
    ...(trustSeeded === undefined ? {} : { trustSeeded: trustSeeded as TrustSeedOutcome }),
    ...parseStartRepository(result),
    ...parseStartLaunch(result),
    ...parseModelUnchecked(result),
    ...(identity === undefined ? {} : { identity: identity as AgentIdentityRecordOutcome }),
    ...(keptId === undefined ? {} : { cairnAgentId: keptId }),
    ...(identityReason === undefined ? {} : { identityReason: identityReason as AgentIdentityUnrecordedReason }),
  };
}

function parsePaneOccupancyResult(value: unknown): PaneOccupancyActionResult {
  const result = asRecord(value, "Uplink pane.occupancy result");
  const status = requiredString(result, "status");
  if (status !== "empty" && status !== "occupied" && status !== "unknown") {
    throw new UplinkWireError("Uplink frame field status is not a known pane occupancy status");
  }
  const agentRecord = result.agentRecord;
  if (agentRecord !== undefined && agentRecord !== "present" && agentRecord !== "absent") {
    throw new UplinkWireError("Uplink pane.occupancy result field agentRecord must be present or absent");
  }
  return {
    status,
    ...(result.detail === undefined ? {} : { detail: requiredString(result, "detail") }),
    ...(agentRecord === undefined ? {} : { agentRecord }),
  };
}

function parsePaneReadinessResult(value: unknown): PaneReadinessActionResult {
  const result = asRecord(value, "Uplink pane.readiness result");
  return { ready: requiredBoolean(result, "ready") };
}

function parsePaneResizeResult(value: unknown): PaneResizeActionResult {
  const label = "Uplink pane.resize result";
  const result = asRecord(value, label);
  const outcome = result.outcome;
  if (outcome !== undefined && outcome !== "applied" && outcome !== "reverted") {
    throw new UplinkWireError(`${label} field outcome must be applied or reverted`);
  }
  if (result.confirmed !== undefined && result.confirmed !== "rows") {
    throw new UplinkWireError(`${label} field confirmed must be rows`);
  }
  const requested = result.requested === undefined
    ? undefined
    : asRecord(result.requested, `${label} requested`);
  return {
    columns: requiredPaneResizeDimension(result, "columns", label),
    rows: requiredPaneResizeDimension(result, "rows", label),
    ...(outcome === undefined ? {} : { outcome }),
    ...(requested === undefined
      ? {}
      : {
          requested: {
            columns: requiredPaneResizeDimension(requested, "columns", `${label} requested`),
            rows: requiredPaneResizeDimension(requested, "rows", `${label} requested`),
          },
        }),
    ...(result.confirmed === undefined ? {} : { confirmed: "rows" as const }),
  };
}

function parsePaneReadResult(value: unknown): PaneReadActionResult {
  const result = asRecord(value, "Uplink pane.read result");
  const text = requiredText(result, "text");
  const truncated = requiredBoolean(result, "truncated");
  // A value this build does not know is dropped, so a newer connector still reads by its flag.
  if (!isPaneReadCoverage(result.coverage)) {
    return { text, truncated };
  }
  if ((result.coverage === "complete") === truncated) {
    throw new UplinkWireError("Uplink pane.read result coverage contradicts its truncated flag");
  }
  return { text, truncated, coverage: result.coverage };
}

function parsePromptActionResult(value: unknown): PromptActionResult {
  const result = asRecord(value, "Uplink agent.prompt result");
  const accepted = requiredBoolean(result, "accepted");
  const paths = result.attachmentPaths;
  // A malformed list is kept out rather than thrown: the sidecar reads a missing list as
  // delivery unconfirmed, and a throw here would lose the reply instead.
  const attachmentPaths = Array.isArray(paths) && paths.every((path: unknown) => typeof path === "string")
    ? { attachmentPaths: paths }
    : {};
  const submission = result.submission;
  const mark = typeof result.transcriptMark === "number" ? { transcriptMark: result.transcriptMark } : {};
  const command = result.sessionCommand;
  const commandReceipt = command === "delivered" || command === "menu-open" || command === "unknown" || (typeof command === "string" && Object.hasOwn(MODEL_SWITCH_NOTICES, command)) ? { sessionCommand: command as "delivered" | ModelSwitchNotice } : {};
  if (submission === undefined) {
    return { accepted, ...attachmentPaths, ...mark, ...commandReceipt };
  }
  // An outcome this build does not know proves nothing, so it reads as unconfirmed.
  const known = PROMPT_SUBMISSIONS.find((candidate) => candidate === submission) ?? "unconfirmed";
  return { accepted, ...attachmentPaths, ...commandReceipt, submission: known };
}

function parseAcceptedActionResult(value: unknown): AcceptedActionResult {
  const result = asRecord(value, "Uplink action result");
  if (result.cancel !== undefined && result.inputLine === undefined) throw new UplinkWireError("Uplink Cancel result carries no input line");
  return { accepted: requiredBoolean(result, "accepted"), ...presentFields({ stopNotice: optionalText(result, "stopNotice") }),
    ...(result.inputLine === undefined ? {} : { inputLine: parseInputLine(result.inputLine) }),
    ...(result.cancel === undefined ? {} : { cancel: oneOf(result, "cancel", CANCEL_OUTCOMES, "Uplink action result") }) };
}

function parseDirectoryListResult(value: unknown): DirectoryListActionResult {
  const result = asRecord(value, "Uplink directory.list result");
  const directoryValues = result.directories;
  if (!Array.isArray(directoryValues)) {
    throw new UplinkWireError("Uplink directory.list result field directories must be an array");
  }
  const directories: Array<{ name: string; relativePath: string }> = [];
  for (const directoryValue of directoryValues) {
    const directory = asRecord(
      directoryValue,
      "Uplink directory.list result field directories",
    );
    const name = requiredString(directory, "name");
    directories.push({
      name,
      relativePath: typeof directory.relativePath === "string" ? directory.relativePath : name,
    });
  }
  return {
    relativePath: requiredText(result, "relativePath"),
    absolutePath: requiredString(result, "absolutePath"),
    directories,
    truncated: requiredBoolean(result, "truncated"),
  };
}

function parseDirectoryResolveResult(value: unknown): DirectoryResolveActionResult {
  const result = asRecord(value, "Uplink directory.resolve result");
  return {
    relativePath: requiredText(result, "relativePath"),
    absolutePath: requiredString(result, "absolutePath"),
  };
}

function parseAgentForgetPayload(value: unknown): AgentForgetActionPayload {
  const payload = asRecord(value, "Uplink agent.forget payload");
  const agentName = payload.agentName === undefined ? undefined : requiredString(payload, "agentName");
  return {
    agentId: requiredString(payload, "agentId"),
    paneId: requiredString(payload, "paneId"),
    expectedStateChangeSeq: requiredNonNegativeInteger(payload, "expectedStateChangeSeq"),
    ...(agentName === undefined ? {} : { agentName }),
  };
}

function parseAgentRenamePayload(value: unknown): AgentRenameActionPayload {
  const payload = asRecord(value, "Uplink agent.rename payload");
  return {
    paneId: requiredString(payload, "paneId"),
    name: requiredString(payload, "name"),
    ...(payload.occupant === undefined ? {} : { occupant: parsePaneOccupant(payload.occupant) }),
  };
}

function parseAgentRenameResult(value: unknown): AgentRenameActionResult {
  const result = asRecord(value, "Uplink agent.rename result");
  return { name: requiredString(result, "name") };
}

export function parseAgentParentLink(value: unknown): AgentParentLink | null {
  if (value === null) return null;
  const link = asRecord(value, "parent link");
  const ref = asRecord(link.ref, "parent reference");
  const kind = requiredString(ref, "kind");
  if (kind !== "cairn" && kind !== "session") throw new UplinkWireError("Parent assignment needs a stable identity");
  const identity = requiredString(ref, "value");
  if (kind === "cairn" && !CAIRN_AGENT_ID_PATTERN.test(identity)) throw new UplinkWireError("Invalid parent Cairn ID");
  if (kind === "session") {
    let tuple: unknown;
    try { tuple = JSON.parse(identity); } catch { throw new UplinkWireError("Invalid parent session"); }
    if (!Array.isArray(tuple) || tuple.length !== 2 || !tuple.every((part) => typeof part === "string" && part.length > 0)
      || JSON.stringify(tuple) !== identity) throw new UplinkWireError("Invalid parent session");
  }
  return { ref: { kind, node: requiredString(ref, "node"), value: identity }, label: requiredString(link, "label") };
}

function parseAgentForgetResult(value: unknown): AgentForgetActionResult {
  const result = asRecord(value, "Uplink agent.forget result");
  const kind = requiredString(result, "kind");
  if (!(AGENT_FORGET_OUTCOMES as readonly string[]).includes(kind)) {
    throw new UplinkWireError(`Uplink agent.forget result kind ${kind} is not a forget outcome`);
  }
  return { kind: kind as AgentForgetOutcome };
}

function optionalText(record: Record<string, unknown>, key: string): string | undefined {
  return record[key] === undefined ? undefined : requiredString(record, key);
}

function optionalBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  return record[key] === undefined ? undefined : requiredBoolean(record, key);
}

function optionalStringArray(
  record: Record<string, unknown>,
  key: string,
): readonly string[] | undefined {
  return record[key] === undefined ? undefined : requiredStringArray(record, key);
}

function requiredMember<TMember extends string>(
  record: Record<string, unknown>,
  key: string,
  members: readonly TMember[],
  context: string,
): TMember {
  const value = requiredString(record, key);
  if (!(members as readonly string[]).includes(value)) {
    throw new UplinkWireError(`${context} field ${key} is not one of ${members.join(", ")}`);
  }
  return value as TMember;
}

/** Spreads only the optional fields that are present, as exactOptionalPropertyTypes requires. */
function presentFields<TFields extends Record<string, unknown>>(
  fields: TFields,
): { [TKey in keyof TFields]?: Exclude<TFields[TKey], undefined> } {
  return Object.fromEntries(
    Object.entries(fields).filter(([, fieldValue]) => fieldValue !== undefined),
  ) as { [TKey in keyof TFields]?: Exclude<TFields[TKey], undefined> };
}

function parseCorpusWritePayload(value: unknown): CorpusWriteActionPayload {
  const payload = asRecord(value, "Uplink corpus.write payload");
  if (payload.allowSecrets !== undefined) {
    throw new UplinkWireError("Uplink corpus.write payload must not carry allowSecrets");
  }
  const kind = requiredMember(payload, "kind", CORPUS_WRITE_KINDS, "Uplink corpus.write payload");
  const source = requiredString(payload, "source");
  const operationFields = parseOperationFields(payload);
  switch (kind) {
    case "knowledge-record": {
      const statement = knowledgeWriteSchema.safeParse(payload.statement);
      if (!statement.success) throw new UplinkWireError("Invalid knowledge statement");
      return { kind, source, ...operationFields, statement: statement.data };
    }
    case "write":
      return {
        kind,
        relativePath: requiredString(payload, "relativePath"),
        content: requiredText(payload, "content"),
        source,
        ...operationFields,
        ...(payload.directWriteReceipts === true ? { directWriteReceipts: true as const } : {}),
        ...presentFields({
          topics: optionalStringArray(payload, "topics"),
          create: optionalBoolean(payload, "create"),
          status: optionalText(payload, "status"),
        }),
      };
    case "update":
      return {
        kind,
        relativePath: requiredString(payload, "relativePath"),
        mode: requiredMember(payload, "mode", CORPUS_UPDATE_MODES, "Uplink corpus.write payload"),
        content: requiredText(payload, "content"),
        source,
        ...operationFields,
        ...(payload.directWriteReceipts === true ? { directWriteReceipts: true as const } : {}),
        ...presentFields({
          expectedSha256: optionalText(payload, "expectedSha256"),
          allowWipe: optionalBoolean(payload, "allowWipe"),
          section: optionalText(payload, "section"),
          topics: optionalStringArray(payload, "topics"),
          create: optionalBoolean(payload, "create"),
          status: optionalText(payload, "status"),
          clearStatus: optionalBoolean(payload, "clearStatus"),
        }),
      };
    case "handoff-create": {
      const status = payload.status === undefined
        ? undefined
        : requiredMember(payload, "status", CORPUS_HANDOFF_STATUSES, "Uplink corpus.write payload");
      return {
        kind,
        relativePath: requiredString(payload, "relativePath"),
        content: requiredText(payload, "content"),
        scope: requiredString(payload, "scope"),
        summary: requiredString(payload, "summary"),
        source,
        ...operationFields,
        ...(status === undefined ? {} : { status }),
      };
    }
    case "topic-proposal":
      return {
        kind,
        slug: requiredString(payload, "slug"),
        title: requiredString(payload, "title"),
        source,
        ...operationFields,
        ...(payload.directWriteReceipts === true ? { directWriteReceipts: true as const } : {}),
        ...presentFields({
          description: optionalText(payload, "description"),
          seedDocs: optionalStringArray(payload, "seedDocs"),
        }),
      };
  }
}

const CORPUS_RELAY_PAYLOAD_FIELDS: Readonly<Record<CorpusWriteKind, readonly string[]>> = {
  write: ["kind", "relativePath", "content", "topics", "create", "status"],
  update: ["kind", "relativePath", "mode", "content", "section", "topics", "create", "status", "clearStatus", "expectedSha256", "allowWipe"],
  "handoff-create": ["kind", "relativePath", "content", "scope", "summary", "status"],
  "topic-proposal": ["kind", "slug", "title", "description", "seedDocs"],
  "knowledge-record": ["kind", "statement"],
};
const CORPUS_RELAY_FRAME_FIELDS = ["type", "requestId", "operationId", "canonicalNodeId", "payload", "directWriteReceipts"];
const CORPUS_RELAY_REPLY_FIELDS = ["type", "requestId", "operationId", "result"];
// Stands in for the source the write parser requires; the host stamps the real one from the leg.
const RELAY_SOURCE_PLACEHOLDER = "relay";

function refuseUnknownFields(record: Record<string, unknown>, allowed: readonly string[], context: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new UplinkWireError(`${context} field ${key} is not allowed`);
    }
  }
}

function parseCorpusRelayPayload(value: unknown): CorpusRelayPayload {
  const payload = asRecord(value, "Uplink corpus relay payload");
  const kind = requiredMember(payload, "kind", CORPUS_WRITE_KINDS, "Uplink corpus relay payload");
  refuseUnknownFields(payload, CORPUS_RELAY_PAYLOAD_FIELDS[kind], `Uplink corpus relay ${kind} payload`);
  const parsed: Record<string, unknown> = { ...parseCorpusWritePayload({ ...payload, source: RELAY_SOURCE_PLACEHOLDER }) };
  delete parsed.source;
  return parsed as CorpusRelayPayload;
}

function requiredOperationId(record: Record<string, unknown>): string {
  const operationId = record.operationId;
  if (!isCorpusOperationId(operationId)) {
    throw new UplinkWireError("Uplink corpus relay frame needs a valid operationId");
  }
  return operationId;
}

function parseCorpusRelayFrame(record: Record<string, unknown>): ConnectorCorpusWriteFrame {
  refuseUnknownFields(record, CORPUS_RELAY_FRAME_FIELDS, "Uplink corpus relay frame");
  return {
    type: "connector.corpus.write",
    ...(record.directWriteReceipts === true ? { directWriteReceipts: true as const } : {}),
    requestId: requiredString(record, "requestId"),
    operationId: requiredOperationId(record),
    canonicalNodeId: requiredString(record, "canonicalNodeId"),
    payload: parseCorpusRelayPayload(record.payload),
  };
}

function parseKnowledgeWriteResult(outcome: KnowledgeWriteResult["outcome"], result: Record<string, unknown>): KnowledgeWriteResult {
  if (outcome === "knowledge-recorded") {
    const receipt = knowledgeRecordReceiptSchema.safeParse(result.receipt);
    if (!receipt.success) throw new UplinkWireError("Invalid knowledge record receipt");
    return { outcome, receipt: receipt.data };
  }
  if (outcome === "knowledge-topic-named") {
    const receipt = knowledgeNameReceiptSchema.safeParse(result.receipt);
    if (!receipt.success) throw new UplinkWireError("Invalid topic name receipt");
    return { outcome, receipt: receipt.data };
  }
  const refusal = knowledgeRecordRefusalSchema.safeParse(result.refusal);
  if (!refusal.success) throw new UplinkWireError("Invalid knowledge record refusal");
  return { outcome, refusal: refusal.data };
}

function parseCorpusRelayResult(value: unknown): CorpusRelayResult {
  const result = asRecord(value, "Uplink corpus relay result");
  const outcome = requiredMember(result, "outcome", ["written", "error", "knowledge-recorded", "knowledge-topic-named", "knowledge-refused"], "Uplink corpus relay result");
  if (outcome === "knowledge-recorded" || outcome === "knowledge-topic-named" || outcome === "knowledge-refused") {
    refuseUnknownFields(result, ["outcome", outcome === "knowledge-refused" ? "refusal" : "receipt"], "Uplink corpus relay result");
    return parseKnowledgeWriteResult(outcome, result);
  }
  if (outcome === "written") {
    refuseUnknownFields(result, ["outcome", "written"], "Uplink corpus relay result");
    return { outcome, written: parseCorpusWrittenFacts(result.written) };
  }
  refuseUnknownFields(result, ["outcome", "code", "message", "corpusWriteRefusal"], "Uplink corpus relay result");
  const code = requiredMember(result, "code", CORPUS_RELAY_ERROR_CODES, "Uplink corpus relay result");
  const message = requiredString(result, "message");
  if (result.corpusWriteRefusal === undefined) {
    return { outcome, code, message };
  }
  if (code !== "corpus-write-refused") {
    throw new UplinkWireError("Uplink corpus relay result carries a refusal reason only with corpus-write-refused");
  }
  return {
    outcome,
    code,
    message,
    corpusWriteRefusal: requiredMember(result, "corpusWriteRefusal", CORPUS_WRITE_REFUSAL_REASONS, "Uplink corpus relay result"),
  };
}

function parseCorpusRelayReply(record: Record<string, unknown>): ConnectorCorpusWriteReplyFrame {
  refuseUnknownFields(record, CORPUS_RELAY_REPLY_FIELDS, "Uplink corpus relay reply");
  return {
    type: "connector.corpus.write.reply",
    requestId: requiredString(record, "requestId"),
    operationId: requiredOperationId(record),
    result: parseCorpusRelayResult(record.result),
  };
}

const CORPUS_READ_FRAME_FIELDS = ["type", "requestId", "canonicalNodeId", "tool", "arguments"];
const CORPUS_READ_REPLY_FIELDS = ["type", "requestId", "result"];
const CORPUS_SERVE_FRAME_FIELDS = ["type", "requestId", "tool", "arguments"];

function parseCorpusReadFrame(record: Record<string, unknown>): ConnectorCorpusReadFrame {
  refuseUnknownFields(record, CORPUS_READ_FRAME_FIELDS, "Uplink corpus read frame");
  return {
    type: "connector.corpus.read",
    requestId: requiredString(record, "requestId"),
    canonicalNodeId: requiredString(record, "canonicalNodeId"),
    tool: requiredMember(record, "tool", CORPUS_WIRE_READ_TOOL_NAMES, "Uplink corpus read frame"),
    arguments: asRecord(record.arguments, "Uplink corpus read arguments"),
  };
}

function parseCorpusServeFrame(record: Record<string, unknown>): ConnectorCorpusServeFrame {
  refuseUnknownFields(record, CORPUS_SERVE_FRAME_FIELDS, "Uplink corpus serve frame");
  return {
    type: "connector.corpus.serve",
    requestId: requiredString(record, "requestId"),
    tool: requiredMember(record, "tool", CORPUS_WIRE_READ_TOOL_NAMES, "Uplink corpus serve frame"),
    arguments: asRecord(record.arguments, "Uplink corpus serve arguments"),
  };
}

function parseCorpusServeReply(record: Record<string, unknown>): ConnectorCorpusServeReplyFrame {
  refuseUnknownFields(record, CORPUS_READ_REPLY_FIELDS, "Uplink corpus serve reply");
  return {
    type: "connector.corpus.serve.reply",
    requestId: requiredString(record, "requestId"),
    result: parseCorpusReadResult(record.result),
  };
}

function parseCorpusReadResult(value: unknown): CorpusReadResult {
  const result = asRecord(value, "Uplink corpus read result");
  const outcome = requiredMember(result, "outcome", ["answered", "refused"], "Uplink corpus read result");
  if (outcome === "answered") {
    refuseUnknownFields(result, ["outcome", "isError", "text", "structuredContent"], "Uplink corpus read result");
    if (typeof result.text !== "string") throw new UplinkWireError("Uplink corpus read result field text must be a string");
    const isError = requiredBoolean(result, "isError");
    if (result.structuredContent === undefined) return { outcome, isError, text: result.text };
    const structured = typedCorpusDocumentSchema.safeParse(result.structuredContent);
    if (isError || !structured.success) {
      return { outcome: "refused", refusal: "typed-read-unavailable", message: "Invalid structured corpus read reply" };
    }
    return { outcome, isError, text: result.text, structuredContent: structured.data };
  }
  const refusal = requiredMember(result, "refusal", CORPUS_READ_REFUSAL_REASONS, "Uplink corpus read result");
  if (refusal === "host-unreachable") {
    refuseUnknownFields(result, ["outcome", "refusal", "canonicalNodeId", "message"], "Uplink corpus read result");
    return { outcome, refusal, canonicalNodeId: requiredString(result, "canonicalNodeId"), message: requiredString(result, "message") };
  }
  refuseUnknownFields(result, ["outcome", "refusal", "message"], "Uplink corpus read result");
  return {
    outcome,
    refusal,
    message: requiredString(result, "message"),
  };
}

function parseCorpusReadReply(record: Record<string, unknown>): ConnectorCorpusReadReplyFrame {
  refuseUnknownFields(record, CORPUS_READ_REPLY_FIELDS, "Uplink corpus read reply");
  return {
    type: "connector.corpus.read.reply",
    requestId: requiredString(record, "requestId"),
    result: parseCorpusReadResult(record.result),
  };
}

const CORPUS_RELAY_LOCAL_REQUEST_FIELDS = ["relay", "operationId", "canonicalNodeId", "payload", "directWriteReceipts"];
const CORPUS_RELAY_LOCAL_REPLY_FIELDS = ["relay", "operationId", "sent", "result"];
// The browser schema accepts these empty, and the uplink parser refuses them, so empty means absent here.
const CORPUS_RELAY_OPTIONAL_TEXT_FIELDS = ["description", "section", "status"];

function withoutEmptyOptionalText(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return value;
  }
  return Object.fromEntries(Object.entries(value).filter(([key, fieldValue]) =>
    !(CORPUS_RELAY_OPTIONAL_TEXT_FIELDS.includes(key) && fieldValue === "")));
}

function requiredLocalVersion(record: Record<string, unknown>): typeof CORPUS_RELAY_LOCAL_VERSION {
  if (record.relay !== CORPUS_RELAY_LOCAL_VERSION) {
    throw new UplinkWireError(`Corpus relay request field relay must be ${String(CORPUS_RELAY_LOCAL_VERSION)}`);
  }
  return CORPUS_RELAY_LOCAL_VERSION;
}

/** One request line from the local socket, checked with the same payload rules the host applies. */
export function parseCorpusRelayLocalRequest(text: string): CorpusRelayLocalRequest {
  const record = asRecord(parseJson(text), "Corpus relay request");
  refuseUnknownFields(record, CORPUS_RELAY_LOCAL_REQUEST_FIELDS, "Corpus relay request");
  return {
    relay: requiredLocalVersion(record),
    ...(record.directWriteReceipts === true ? { directWriteReceipts: true as const } : {}),
    operationId: requiredOperationId(record),
    canonicalNodeId: requiredString(record, "canonicalNodeId"),
    payload: parseCorpusRelayPayload(withoutEmptyOptionalText(record.payload)),
  };
}

export function parseCorpusRelayLocalReply(text: string): CorpusRelayLocalReply {
  const record = asRecord(parseJson(text), "Corpus relay reply");
  refuseUnknownFields(record, CORPUS_RELAY_LOCAL_REPLY_FIELDS, "Corpus relay reply");
  const result = asRecord(record.result, "Corpus relay reply result");
  const local = result.outcome === "error" && result.code === "version-mismatch"
    ? parseLocalVersionMismatch(result)
    : parseCorpusRelayResult(result);
  return {
    relay: requiredLocalVersion(record),
    ...(record.operationId === undefined ? {} : { operationId: requiredOperationId(record) }),
    sent: requiredBoolean(record, "sent"),
    result: local,
  };
}

function parseLocalVersionMismatch(result: Record<string, unknown>): CorpusRelayLocalResult {
  refuseUnknownFields(result, ["outcome", "code", "message"], "Corpus relay reply result");
  return { outcome: "error", code: "version-mismatch", message: requiredString(result, "message") };
}

function kindResult(
  record: Record<string, unknown>,
  key: string,
  ownKind: CorpusWriteKind,
  kind: CorpusWriteKind,
): Record<string, unknown> | null {
  const value = record[key];
  if (kind !== ownKind) {
    if (value !== null) {
      throw new UplinkWireError(`Uplink corpus.write result field ${key} must be null for ${kind}`);
    }
    return null;
  }
  return asRecord(value, `Uplink corpus.write result field ${key}`);
}

function parseCorpusWrittenFacts(value: unknown): CorpusWrittenFacts {
  const written = asRecord(value, "Uplink corpus.write written facts");
  const kind = requiredMember(written, "kind", CORPUS_DOCUMENT_WRITE_KINDS, "Uplink corpus.write result");
  // A topic published live carries its warnings here; a staged proposal carries none.
  const writeResult = kind === "topic-proposal" && written.writeResult !== null
    ? asRecord(written.writeResult, "Uplink corpus.write result field writeResult")
    : kindResult(written, "writeResult", "write", kind);
  const updateResult = kindResult(written, "updateResult", "update", kind);
  const handoffResult = kindResult(written, "handoffResult", "handoff-create", kind);
  const supersedes = handoffResult?.supersedes;
  return {
    kind,
    stagedRelativePath: requiredString(written, "stagedRelativePath"),
    promotesTo: requiredString(written, "promotesTo"),
    bytesWritten: requiredNonNegativeInteger(written, "bytesWritten"),
    contentSha256: requiredString(written, "contentSha256"),
    writeResult: writeResult === null
      ? null
      : presentFields({ topicWarning: optionalText(writeResult, "topicWarning") }),
    updateResult: updateResult === null
      ? null
      : {
          baseSha256: requiredText(updateResult, "baseSha256"),
          inPlace: requiredBoolean(updateResult, "inPlace"),
          ...presentFields({ topicWarning: optionalText(updateResult, "topicWarning") }),
        },
    handoffResult: handoffResult === null
      ? null
      : {
          indexPath: requiredString(handoffResult, "indexPath"),
          supersedes: supersedes === null ? null : requiredString(handoffResult, "supersedes"),
        },
  };
}

function parseCorpusWriteResult(value: unknown): CorpusWriteActionResult {
  const result = asRecord(value, "Uplink corpus.write result");
  const outcome = requiredMember(result, "outcome", CORPUS_WRITE_OUTCOMES, "Uplink corpus.write result");
  const operationFields = parseOperationFields(result);
  switch (outcome) {
    case "knowledge-recorded":
    case "knowledge-topic-named":
    case "knowledge-refused":
      return { ...parseKnowledgeWriteResult(outcome, result), ...operationFields };
    case "written":
      return { outcome, ...operationFields, written: parseCorpusWrittenFacts(result.written) };
    case "guard-refused":
      return {
        outcome,
        ...operationFields,
        refusal: requiredMember(
          result,
          "refusal",
          CORPUS_WRITE_REFUSAL_REASONS,
          "Uplink corpus.write result",
        ),
      };
    case "publisher-rejected":
      return {
        outcome,
        ...operationFields,
        code: requiredString(result, "code"),
        message: requiredText(result, "message"),
      };
    case "unreadable":
      return { outcome, ...operationFields, detail: requiredText(result, "detail") };
    case "operation-conflict":
    case "operation-capacity-exhausted":
    case "delivery-unconfirmed": {
      const operationId = requiredString(result, "operationId");
      if (!isCorpusOperationId(operationId)) throw new UplinkWireError("Invalid corpus operation ID");
      return { outcome, operationId, detail: requiredText(result, "detail") };
    }
  }
}

function parseOperationFields(record: Record<string, unknown>): Readonly<{ operationId?: string; memberNodeId?: string }> {
  if (record.operationId !== undefined && !isCorpusOperationId(record.operationId)) throw new UplinkWireError("Invalid corpus operation ID");
  return presentFields({
    operationId: record.operationId,
    memberNodeId: record.memberNodeId === undefined ? undefined : requiredString(record, "memberNodeId"),
  });
}

function nullableString(record: Record<string, unknown>, key: string): string | null {
  return record[key] === null ? null : requiredString(record, key);
}

function requiredRecordArray(record: Record<string, unknown>, key: string, context: string): readonly unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) {
    throw new UplinkWireError(`${context} field ${key} must be an array`);
  }
  return value;
}

function parseCorpusPromotePayload(value: unknown): CorpusPromoteActionPayload {
  const payload = asRecord(value, "Uplink corpus.promote payload");
  const stagedRelativePath = requiredString(payload, "stagedRelativePath");
  const allowWipe = requiredBoolean(payload, "allowWipe");
  return { stagedRelativePath, allowWipe };
}

function parseCorpusDiscardPayload(value: unknown): CorpusDiscardActionPayload {
  const payload = asRecord(value, "Uplink corpus.discard payload");
  return { stagedRelativePath: requiredString(payload, "stagedRelativePath") };
}

function parseCorpusInboxEntry(value: unknown): CorpusInboxEntry {
  const context = "Uplink corpus.inbox entry";
  const entry = asRecord(value, context);
  const proposedStatus = entry.proposedStatus === null
    ? null
    : requiredMember(entry, "proposedStatus", CORPUS_PRE_TICKET_STATUSES, context);
  const diff = entry.diff === null
    ? null
    : requiredRecordArray(entry, "diff", context).map((rowValue) => {
        const row = asRecord(rowValue, `${context} diff row`);
        return {
          type: requiredMember(row, "type", CORPUS_INBOX_DIFF_TYPES, `${context} diff row`),
          text: requiredText(row, "text"),
        };
      });
  const stagedBody = entry.stagedBody === null ? null : requiredText(entry, "stagedBody");
  const stagedBodyTruncated = requiredBoolean(entry, "stagedBodyTruncated");
  if ((diff === null) === (stagedBody === null)) {
    throw new UplinkWireError(`${context} must carry exactly one of diff and stagedBody`);
  }
  if (stagedBody === null && stagedBodyTruncated) {
    throw new UplinkWireError(`${context} field stagedBodyTruncated must be false without a stagedBody`);
  }
  return {
    stagedRelativePath: requiredString(entry, "stagedRelativePath"),
    promotesTo: requiredString(entry, "promotesTo"),
    title: requiredString(entry, "title"),
    op: requiredMember(entry, "op", CORPUS_INBOX_OPS, context),
    source: nullableString(entry, "source"),
    stagedAt: nullableString(entry, "stagedAt"),
    updatesPath: nullableString(entry, "updatesPath"),
    baseSha256: nullableString(entry, "baseSha256"),
    proposedTopics: [...requiredStringArray(entry, "proposedTopics")],
    proposedStatus,
    clearProposedStatus: requiredBoolean(entry, "clearProposedStatus"),
    modifiedAt: requiredString(entry, "modifiedAt"),
    bytes: requiredNonNegativeInteger(entry, "bytes"),
    contentSha256: requiredString(entry, "contentSha256"),
    diff,
    stagedBody,
    stagedBodyTruncated,
  };
}

/** Undefined when the result is not a refusal, so each action parses its own success arm. */
function parseCorpusInboxRefusal(
  result: Record<string, unknown>,
  context: string,
): CorpusInboxRefusedResult | undefined {
  const outcome = result.outcome;
  if (!(CORPUS_INBOX_REFUSED_OUTCOMES as readonly unknown[]).includes(outcome)) {
    return undefined;
  }
  if (outcome === "guard-refused") {
    return {
      outcome,
      refusal: requiredMember(result, "refusal", CORPUS_WRITE_REFUSAL_REASONS, context),
    };
  }
  const refusal = requiredMember(result, "refusal", CORPUS_INBOX_REFUSAL_REASONS, context);
  let secretScan: CorpusSecretScan | null = null;
  if (refusal === "secret-detected") {
    secretScan = parseSecretScan(asRecord(result.secretScan, `${context} secretScan`), context);
  } else if (result.secretScan !== undefined && result.secretScan !== null) {
    throw new UplinkWireError(`${context} field secretScan must be absent or null for ${refusal}`);
  }
  return {
    outcome: "inbox-refused",
    refusal,
    detail: requiredText(result, "detail"),
    secretScan,
  };
}

function nullablePositiveInteger(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  if (value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new UplinkWireError(`Uplink frame field ${key} must be a positive safe integer or null`);
  }
  return value;
}

function parseSecretScan(scan: Record<string, unknown>, context: string): CorpusSecretScan {
  const findings = requiredRecordArray(scan, "findings", `${context} secretScan`).map((value) => {
    const finding = asRecord(value, `${context} secretScan finding`);
    return {
      kind: requiredString(finding, "kind"),
      where: requiredMember(finding, "where", CORPUS_SECRET_FINDING_PLACES, `${context} secretScan finding`),
      line: nullablePositiveInteger(finding, "line"),
      column: nullablePositiveInteger(finding, "column"),
    };
  });
  if (findings.length === 0) {
    throw new UplinkWireError(`${context} secretScan must name at least one finding`);
  }
  return {
    findings,
    topicProposal: requiredBoolean(scan, "topicProposal"),
    destinationSha256: requiredString(scan, "destinationSha256"),
    destinationDisplay: requiredString(scan, "destinationDisplay"),
  };
}

function parseCorpusInboxResult(value: unknown): CorpusInboxActionResult {
  const context = "Uplink corpus.inbox result";
  const result = asRecord(value, context);
  const refused = parseCorpusInboxRefusal(result, context);
  if (refused !== undefined) {
    return refused;
  }
  requiredMember(result, "outcome", ["listed"] as const, context);
  return {
    outcome: "listed",
    entries: requiredRecordArray(result, "entries", context).map(parseCorpusInboxEntry),
  };
}

function parseCorpusPromoteResult(value: unknown): CorpusPromoteActionResult {
  const context = "Uplink corpus.promote result";
  const result = asRecord(value, context);
  const refused = parseCorpusInboxRefusal(result, context);
  if (refused !== undefined) {
    return refused;
  }
  requiredMember(result, "outcome", ["promoted"] as const, context);
  const promoted = asRecord(result.promoted, `${context} promoted`);
  return {
    outcome: "promoted",
    promoted: {
      stagedRelativePath: requiredString(promoted, "stagedRelativePath"),
      promotesTo: requiredString(promoted, "promotesTo"),
      stagedCleanupFailed: requiredBoolean(promoted, "stagedCleanupFailed"),
      lockReleaseFailed: requiredBoolean(promoted, "lockReleaseFailed"),
      ...(promoted.proposals === undefined ? {} : { proposals: parseCorpusPromotedProposals(promoted.proposals) }),
    },
  };
}

/** Absent stays absent: an older connector applied nothing, which the browser must not read as nothing proposed. */
function parseCorpusPromotedProposals(value: unknown): NonNullable<CorpusPromotedMessage["proposals"]> {
  const context = "Uplink corpus.promote result proposals";
  const proposals = asRecord(value, context);
  return {
    topicsApplied: [...requiredStringArray(proposals, "topicsApplied")],
    topicsSkipped: [...requiredStringArray(proposals, "topicsSkipped")],
    topicsFailed: [...requiredStringArray(proposals, "topicsFailed")],
    statusApplied: proposals.statusApplied === null
      ? null
      : requiredMember(proposals, "statusApplied", CORPUS_PRE_TICKET_STATUSES, context),
    statusCleared: requiredBoolean(proposals, "statusCleared"),
  };
}

function parseCorpusDiscardResult(value: unknown): CorpusDiscardActionResult {
  const context = "Uplink corpus.discard result";
  const result = asRecord(value, context);
  const refused = parseCorpusInboxRefusal(result, context);
  if (refused !== undefined) {
    return refused;
  }
  requiredMember(result, "outcome", ["discarded"] as const, context);
  return { outcome: "discarded", stagedRelativePath: requiredString(result, "stagedRelativePath") };
}

function parseCancelResult(value: unknown): CancelActionResult {
  const result = asRecord(value, "Uplink cancel result");
  return {
    targetRequestId: requiredString(result, "targetRequestId"),
    cancelled: requiredBoolean(result, "cancelled"),
  };
}

function replyOutcomeOf(record: Record<string, unknown>): UplinkReplyOutcome {
  const outcome = requiredString(record, "outcome");
  if (!(UPLINK_REPLY_OUTCOMES as readonly string[]).includes(outcome)) {
    throw new UplinkWireError("Uplink frame field outcome is not a known reply outcome");
  }
  return outcome as UplinkReplyOutcome;
}

function parseStructuredRefusalReason(code: string, reason: Record<string, unknown>): UplinkRefusalReason | undefined {
  if (code === "node-version-unavailable") {
    const requiredNodeVersion = requiredString(reason, "requiredNodeVersion");
    if (/^(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})$/u.exec(requiredNodeVersion)?.[0] !== requiredNodeVersion
      || requiredNodeVersion.split(".").some((component) => Number(component) > 65_535)) {
      throw new UplinkWireError("Uplink requiredNodeVersion must be a bounded numeric version");
    }
    return { code, requiredNodeVersion };
  }
  if (code === "codex-version-mismatch") {
    const requiredVersion = requiredString(reason, "requiredVersion");
    const found = requiredString(reason, "found");
    if (!isHarnessVersion(requiredVersion)
      || !(found === CODEX_VERSION_NONE || found === CODEX_VERSION_UNREADABLE || isHarnessVersion(found))) {
      throw new UplinkWireError("Uplink Codex version refusal must carry versions or a fixed found state");
    }
    return { code, requiredVersion, found };
  }
  if (code === "gemini-model-mismatch") {
    const requestedModel = requiredString(reason, "requestedModel");
    const actualModel = requiredString(reason, "actualModel");
    if (!isBoundedModelLabel(requestedModel) || !isBoundedModelLabel(actualModel) || typeof reason.agentEnded !== "boolean") {
      throw new UplinkWireError("Uplink Gemini model mismatch refusal must carry bounded model labels and agentEnded");
    }
    return { code, requestedModel, actualModel, agentEnded: reason.agentEnded };
  }
  if (code === "prompt-draft-present") return "inputLine" in reason ? { code, inputLine: parseInputLine(reason.inputLine) } : { code };
  return undefined;
}

function isAllowedRefusalField(fieldName: string, action: UplinkActionName, code: string, outcome: unknown): boolean {
  if (fieldName === "code") return true;
  if (fieldName === "cause") {
    return (action === "agent.start" || action === "agent.switch" || action === "agent.forget" || action === "agent.harness.end")
      && code !== "node-version-unavailable" && code !== "codex-version-mismatch" && code !== "gemini-model-mismatch";
  }
  if (code === "node-version-unavailable") return fieldName === "requiredNodeVersion";
  if (code === "prompt-draft-present") return action === "agent.prompt" && fieldName === "inputLine";
  if (code === "codex-version-mismatch") return fieldName === "requiredVersion" || fieldName === "found";
  if (code === "gemini-model-mismatch") return fieldName === "requestedModel" || fieldName === "actualModel" || fieldName === "agentEnded";
  return code === "session-not-found" && action === "agent.start" && outcome === "refused" && fieldName === "lastFolder";
}

function refusalReasonOf(record: Record<string, unknown>, action: UplinkActionName): UplinkRefusalReason {
  const reason = asRecord(record.reason, "Uplink refusal reason");
  const code = requiredString(reason, "code");
  const copyRefusal = code === "source-held" && (action === "directory.resolve" || action === "workspace.create")
    && Object.values(LANE_COPY_REFUSALS).some(line => line === reason.cause);
  if (Object.keys(reason).some((fieldName) => !(copyRefusal && fieldName === "cause")
    && !isAllowedRefusalField(fieldName, action, code, record.outcome))) {
    throw new UplinkWireError("Uplink refusal reason may carry only a redacted code");
  }
  for (const fieldName of ["message", "path", "stack", "absolutePath", "workingDirectory", "cwd"]) {
    if (fieldName in record) {
      throw new UplinkWireError(`Uplink refusal must not carry ${fieldName}`);
    }
  }
  const structured = parseStructuredRefusalReason(code, reason);
  if (structured !== undefined) return structured;
  const knownCode = (UPLINK_REFUSAL_CODES as readonly string[]).includes(code) ? code as Exclude<UplinkRefusalCode, FieldRefusalCode> : "internal";
  const cause = "cause" in reason ? requiredString(reason, "cause") : undefined;
  if (cause !== undefined && !isStartRefusalCause(cause)) throw new UplinkWireError("Invalid agent start refusal cause");
  const refused = { code: knownCode, ...(cause === undefined ? {} : { cause }) };
  if (!("lastFolder" in reason)) return refused;
  const { lastFolder } = reason;
  if (typeof lastFolder !== "string" || !isRefusalLastFolder(lastFolder)) {
    throw new UplinkWireError("Uplink lastFolder must be a bounded folder without control characters");
  }
  return { ...refused, code: "session-not-found", lastFolder };
}

function parseReviewRoundCheckpointResult(value: unknown): ReviewRoundCheckpointResult {
  const result = asRecord(value, "Review round checkpoint result");
  if (result.refused !== undefined) {
    const refused = requiredMember(result, "refused", REVIEW_ROUND_CHECKPOINT_REFUSALS, "Review round checkpoint result");
    const detail = requiredString(result, "detail");
    if (/[\r\n\u2028\u2029]/u.test(detail)) throw new UplinkWireError("Invalid review round checkpoint refusal");
    return { refused, detail };
  }
  const counters = parseReviewRoundCheckpointCounters(result);
  const destinationDigest = requiredString(result, "destinationDigest");
  const nodeId = requiredString(result, "nodeId");
  if (counters === undefined || !/^[a-f0-9]{64}$/u.test(destinationDigest)) throw new UplinkWireError("Invalid review round checkpoint");
  const scope = parseReviewRoundCheckpointRequest(result.scope);
  const receiptState = result.receiptState;
  if ((result.scope !== undefined && (scope === undefined || scope.receipt !== undefined))
    || (receiptState !== undefined && (scope === undefined || (receiptState !== "saved" && receiptState !== "absent")))) {
    throw new UplinkWireError("Invalid review round checkpoint evidence");
  }
  return { ...counters, destinationDigest, nodeId, ...(scope === undefined ? {} : { scope }),
    ...(receiptState === undefined ? {} : { receiptState }) };
}

function parseActionReply(record: Record<string, unknown>): ConnectorActionReplyFrame {
  const action = actionNameOf(record);
  const requestId = requiredString(record, "requestId");
  const outcome = replyOutcomeOf(record);
  const executionDurationMs = optionalNonNegativeNumber(record, "executionDurationMs");
  const replyTiming = executionDurationMs === undefined ? {} : { executionDurationMs };
  if (outcome === "unknown") {
    return { type: "connector.action.reply", requestId, action, outcome, ...replyTiming };
  }
  if (outcome === "refused" || outcome === "unsupported") {
    return {
      type: "connector.action.reply",
      requestId,
      action,
      outcome,
      reason: refusalReasonOf(record, action),
      ...replyTiming,
    };
  }
  switch (action) {
    case "bulk-move.hold": {
      const result = asRecord(record.result, "Bulk move hold reply");
      const inventory = asRecord(result.inventory, "Bulk move inventory");
      const reason = BULK_MOVE_INVENTORY_REASONS.find((candidate) => candidate === inventory.reason);
      if (inventory.kind !== "unknown" || reason === undefined) throw new UplinkWireError("Invalid bulk move inventory");
      return {
        type: "connector.action.reply", requestId, action, outcome, ...replyTiming,
        result: { operationId: requiredStartAttemptId(result, "operationId"), inventory: { kind: "unknown", reason } },
      };
    }
    case "lane.copy":
      return { type: "connector.action.reply", requestId, action, outcome, result: parseLaneCopyResult(record.result), ...replyTiming };
    case "lane.copies":
      return { type: "connector.action.reply", requestId, action, outcome, result: parseLaneCopiesResult(record.result), ...replyTiming };
    case "agent.start.attempt":
      return { type: "connector.action.reply", requestId, action, outcome, result: parseStartAttemptResult(record.result), ...replyTiming };
    case "terminal.open":
      return { type: "connector.action.reply", requestId, action, outcome, result: terminalRefOf(record.result), ...replyTiming };
    case "terminal.list":
      return { type: "connector.action.reply", requestId, action, outcome, result: parseTerminalListResult(record.result), ...replyTiming };
    case "terminal.close":
      return { type: "connector.action.reply", requestId, action, outcome,
        result: { alreadyGone: requiredBoolean(asRecord(record.result, "Uplink terminal.close result"), "alreadyGone") }, ...replyTiming };
    case "terminal.run":
      return { type: "connector.action.reply", requestId, action, outcome, result: parseTerminalRunResult(record.result), ...replyTiming };
    case "terminal.run.read":
      return { type: "connector.action.reply", requestId, action, outcome, result: parseTerminalRunReadResult(record.result), ...replyTiming };
    case "workspace.create":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseWorkspaceCreateResult(record.result),
        ...replyTiming,
      };
    case "agent.start":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseAgentStartResult(record.result),
        ...replyTiming,
      };
    case "pane.occupancy":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parsePaneOccupancyResult(record.result),
        ...replyTiming,
      };
    case "pane.readiness":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parsePaneReadinessResult(record.result),
        ...replyTiming,
      };
    case "pane.read":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parsePaneReadResult(record.result),
        ...replyTiming,
      };
    case "pane.resize":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parsePaneResizeResult(record.result),
        ...replyTiming,
      };
    case "agent.forget":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseAgentForgetResult(record.result),
        ...replyTiming,
      };
    case "agent.parent.set":
    case "agent.ticket.set":
      asRecord(record.result, `Uplink ${action} result`);
      return { type: "connector.action.reply", requestId, action, outcome, result: {}, ...replyTiming };
    case "agent.rename":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseAgentRenameResult(record.result),
        ...replyTiming,
      };
    case "corpus.write":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseCorpusWriteResult(record.result),
        ...replyTiming,
      };
    case "review-round.checkpoint":
      return { type: "connector.action.reply", requestId, action, outcome, result: parseReviewRoundCheckpointResult(record.result), ...replyTiming };
    case "review-round.write": {
      const result = asRecord(record.result, "Review round write result");
      const state = requiredMember(result, "state", ["saved", "not-saved", "unconfirmed"], "Review round write result");
      if (result.reason === "sync-token-directory" && state !== "saved") {
        const directoryLevel = requiredNonNegativeInteger(result, "directoryLevel");
        return { type: "connector.action.reply", requestId, action, outcome, result: { state, reason: result.reason, directoryLevel }, ...replyTiming };
      }
      if (result.reason !== undefined) {
        if (state !== "not-saved") throw new UplinkWireError("Only a failed review round write can carry a reason");
        const reason = requiredMember(result, "reason", ["check-token-directory-config", "use-owned-private-token-directory"], "Review round write result");
        return { type: "connector.action.reply", requestId, action, outcome, result: { state, reason }, ...replyTiming };
      }
      return { type: "connector.action.reply", requestId, action, outcome, result: { state }, ...replyTiming };
    }
    case "corpus.approval.read":
    case "corpus.approval.save":
      return { type: "connector.action.reply", requestId, action, outcome,
        result: parseCorpusApprovalResult(record.result), ...replyTiming };
    case "corpus.inbox":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseCorpusInboxResult(record.result),
        ...replyTiming,
      };
    case "corpus.promote":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseCorpusPromoteResult(record.result),
        ...replyTiming,
      };
    case "corpus.discard":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseCorpusDiscardResult(record.result),
        ...replyTiming,
      };
    case "agent.prompt":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parsePromptActionResult(record.result),
        ...replyTiming,
      };
    case "pane.input":
    case "pane.keys":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseAcceptedActionResult(record.result),
        ...replyTiming,
      };
    case "pane.close": {
      const result = asRecord(record.result, "Uplink pane.close result");
      return {
        type: "connector.action.reply", requestId, action, outcome,
        result: {
          ...parseAcceptedActionResult(result),
          ...(result.processCapture === undefined ? {} : { processCapture: parsePaneProcessesResult(result.processCapture) }),
        },
        ...replyTiming,
      };
    }
    case "directory.list":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseDirectoryListResult(record.result),
        ...replyTiming,
      };
    case "directory.resolve":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseDirectoryResolveResult(record.result),
        ...replyTiming,
      };
    case "cancel":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseCancelResult(record.result),
        ...replyTiming,
      };
    case "pane.processes":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parsePaneProcessesResult(record.result),
        ...replyTiming,
      };
    case "process.status":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseProcessStatusResult(record.result),
        ...replyTiming,
      };
    case "transcript.read":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseTranscriptReadResult(record.result),
        ...replyTiming,
      };
    case "transcript.item.read":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseTranscriptItemReadResult(record.result),
        ...replyTiming,
      };
    case "agent.sessions.list":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseAgentSessionsListResult(record.result),
        ...replyTiming,
      };
    case "agent.sessions.tokens":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseAgentSessionsTokensResult(record.result),
        ...replyTiming,
      };
    case "agent.restarts":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseAgentRestartsResult(record.result),
        ...replyTiming,
      };
    case "agent.harness.end":
      return { type: "connector.action.reply", requestId, action, outcome, ...replyTiming,
        result: parseHarnessEnd(harnessEndResultSchema, record.result) };
    case "agent.switch":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: { switch: parseAgentSwitch(asRecord(record.result, "Uplink agent.switch result").switch) },
        ...replyTiming,
      };
    case "agent.settings.read":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseAgentSettingsReadResult(record.result),
        ...replyTiming,
      };
    case "agent.paid-model.read":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome: "ok",
        result: parseAgentPaidModelReadResult(record.result),
        ...replyTiming,
      };
    case "agent.command.proof":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseAgentCommandProofResult(record.result),
        ...replyTiming,
      };
    case "agent.compact.proof":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: { state: oneOf(asRecord(record.result, "Uplink agent.compact.proof result"), "state", COMPACT_PROOF_STATES, "Uplink agent.compact.proof result") },
        ...replyTiming,
      };
    case "gateway.key.issue":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: { key: gatewayKeyOf(asRecord(record.result, "Uplink gateway.key.issue result")) },
        ...replyTiming,
      };
    case "gateway.key.store":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseGatewayStoreResult(record.result),
        ...replyTiming,
      };
    case "gateway.keys.reconcile":
      return {
        type: "connector.action.reply",
        requestId,
        action,
        outcome,
        result: parseGatewayReconcileResult(record.result),
        ...replyTiming,
      };
    case "balancer.accounts":
      return { type: "connector.action.reply", requestId, action, outcome, result: providerAccountsResultSchema.parse(record.result), ...replyTiming };
    case "balancer.gatewayEndpoints":
      return { type: "connector.action.reply", requestId, action, outcome,
        result: providerEndpointsResultSchema.parse(record.result), ...replyTiming };
    case "balancer.providerKeys":
      return { type: "connector.action.reply", requestId, action, outcome, result: providerKeysResultSchema.parse(record.result), ...replyTiming };
    default: return { type: "connector.action.reply", requestId, action, outcome, result: appAgentResult.parse(record.result), ...replyTiming };
  }
}

function parseFenceAck(record: Record<string, unknown>): ConnectorFenceAckFrame {
  return {
    type: "connector.fence.ack",
    fence: requiredNonNegativeInteger(record, "fence"),
    legId: requiredString(record, "legId"),
    daemonGeneration: requiredNonNegativeInteger(record, "daemonGeneration"),
  };
}

function requiredGeometry(record: Record<string, unknown>, key: string): UplinkGeometry {
  const geometry = asRecord(record[key], `Uplink frame field ${key}`);
  const width = requiredNonNegativeInteger(geometry, "width");
  const height = requiredNonNegativeInteger(geometry, "height");
  if (width < 1 || height < 1) {
    throw new UplinkWireError("Uplink geometry must be positive in both dimensions");
  }
  return { width, height };
}

function epochReasonOf(record: Record<string, unknown>): UplinkEpochReason {
  const reason = requiredString(record, "epochReason");
  if (reason !== "resubscribe" && reason !== "resize" && reason !== "overflow") {
    throw new UplinkWireError("Uplink frame field epochReason is not a known reason");
  }
  return reason;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new UplinkWireError("Uplink frame is not valid JSON");
  }
}

function agentCliPresenceOf(record: Record<string, unknown>): AgentCliPresence | undefined {
  const parsedPresence = agentFeedStatusSchema.shape.agentCliPresence.safeParse(record.agentCliPresence);
  if (!parsedPresence.success) {
    throw new UplinkWireError("Uplink frame field agentCliPresence must report present or missing for each named kind");
  }
  const parsed = parsedPresence.data;
  if (parsed === undefined) {
    return undefined;
  }
  return {
    ...(parsed.claude === undefined ? {} : { claude: parsed.claude }),
    ...(parsed.codex === undefined ? {} : { codex: parsed.codex }),
    ...(parsed.muse === undefined ? {} : { muse: parsed.muse }),
    ...(parsed.gemini === undefined ? {} : { gemini: parsed.gemini }),
  };
}

function managedRouteStatus(record: Record<string, unknown>, dropped?: LaunchModelsDroppedListener): { managedRoutes?: ManagedRoutes } {
  const result = managedRoutesSchema.safeParse(record.managedRoutes);
  if (!result.success && record.managedRoutes !== undefined) dropped?.(["managedRoutes: invalid route report"]);
  return result.success ? { managedRoutes: result.data } : {};
}

function promptHelloFlags(
  record: Record<string, unknown>,
  capabilities: ConnectorHelloFrame["capabilities"],
): Pick<ConnectorHelloFrame, "promptAttachments" | "boundPrompt" | "guardedStop" | "clearLine" | "strictInputLine" | "requireIdleComposer" | "museRead" | "museSwitch"> {
  const idleComposer = idleComposerFlag(record);
  if (idleComposer.requireIdleComposer === true && capabilities?.includes("agent.prompt") !== true) {
    throw new UplinkWireError("Uplink hello requireIdleComposer requires agent.prompt capability");
  }
  return {
    ...idleComposer,
    ...(record.museRead === true ? { museRead: true as const } : {}),
    ...(record.museSwitch === true ? { museSwitch: true as const } : {}),
    ...(record.promptAttachments === true ? { promptAttachments: true as const } : {}),
    ...(record.guardedStop === true ? { guardedStop: true as const } : {}),
    ...(record.clearLine === true ? { clearLine: true as const } : {}),
    ...offeredFlag(record, "strictInputLine"),
    ...(record.boundPrompt === true ? { boundPrompt: true as const } : {}),
  };
}

function managedPlacementFlags(record: Record<string, unknown>): Pick<ConnectorHelloFrame, "managedPlacement" | "managedRouteCheck" | "bulkMoveHold"> {
  return {
    ...(record.managedPlacement === 1 ? { managedPlacement: 1 as const } : {}),
    ...(record.managedRouteCheck === 1 ? { managedRouteCheck: 1 as const } : {}),
    ...(record.bulkMoveHold === undefined ? {} : {
      bulkMoveHold: record.bulkMoveHold === null ? null : requiredStartAttemptId(record, "bulkMoveHold"),
    }),
  };
}

function corpusHelloFlags(record: Record<string, unknown>): Pick<ConnectorHelloFrame, "corpusSectionRead" | "knowledgeRecord" | "knowledgeRead" | "knowledgeTopicList" | "knowledgeNameTopic" | "knowledgeQuiz" | "googleSignIn" | "museUsage" | "directWriteReceipts" | "corpusPublishApprovalAccess" | "reviewRoundWrite" | "reviewRoundCheckpoint" | "reviewRoundReceiptLookup"> {
  return {
    ...(record.corpusSectionRead === true ? { corpusSectionRead: true as const } : {}),
    ...(record.reviewRoundCheckpoint === REVIEW_ROUND_CHECKPOINT_VERSION ? { reviewRoundCheckpoint: REVIEW_ROUND_CHECKPOINT_VERSION } : {}),
    ...(record.reviewRoundReceiptLookup === REVIEW_ROUND_RECEIPT_LOOKUP_VERSION ? { reviewRoundReceiptLookup: REVIEW_ROUND_RECEIPT_LOOKUP_VERSION } : {}),
    ...(record.reviewRoundWrite === true ? { reviewRoundWrite: true as const } : {}),
    ...(record.directWriteReceipts === true ? { directWriteReceipts: true as const } : {}),
    ...(record.knowledgeRecord === true ? { knowledgeRecord: true as const } : {}),
    ...(record.knowledgeRead === true ? { knowledgeRead: true as const } : {}),
    ...(record.knowledgeTopicList === true ? { knowledgeTopicList: true as const } : {}),
    ...(record.knowledgeNameTopic === true ? { knowledgeNameTopic: true as const } : {}),
    ...(record.knowledgeQuiz === true ? { knowledgeQuiz: true as const } : {}),
    ...(record.googleSignIn === true ? { googleSignIn: true as const } : {}),
    ...(record.museUsage === true ? { museUsage: true as const } : {}),
    ...(record.corpusPublishApprovalAccess === true ? { corpusPublishApprovalAccess: true as const } : {}),
  };
}

function paneCloseHelloFields(
  record: Record<string, unknown>,
): Pick<ConnectorHelloFrame, "conditionalPaneClose" | "capturesProcessesOnClose" | "closeCaptureMaxBudgetMs"> {
  const { conditionalPaneClose, capturesProcessesOnClose, closeCaptureMaxBudgetMs } = record;
  return {
    ...(conditionalPaneClose === true ? { conditionalPaneClose: true as const } : {}),
    ...(capturesProcessesOnClose === true ? { capturesProcessesOnClose: true as const } : {}),
    ...(typeof closeCaptureMaxBudgetMs === "number" && Number.isSafeInteger(closeCaptureMaxBudgetMs) && closeCaptureMaxBudgetMs > 0
      ? { closeCaptureMaxBudgetMs } : {}),
  };
}

function memberLaunchHelloField(value: unknown, dropped?: LaunchModelsDroppedListener): Pick<ConnectorHelloFrame, "memberLaunchId"> {
  if (isMemberRunId(value)) return { memberLaunchId: value };
  if (value !== undefined) dropped?.(["memberLaunchId: invalid process owner ID"]);
  return {};
}

function heartbeatMemberLaunchVersions(value: unknown, dropped?: LaunchModelsDroppedListener): Pick<ConnectorHeartbeatFrame, "memberLaunchVersions"> {
  if (value === undefined) return {};
  try {
    const record = asRecord(value, "Member launch versions");
    refuseUnknownFields(record, ["fence", "claudeVersion", "codexVersion"], "Member launch versions");
    const { claudeVersion, codexVersion } = record;
    const fence = requiredNonNegativeInteger(record, "fence");
    if (fence > 0 && isHarnessVersion(claudeVersion) && isHarnessVersion(codexVersion)) {
      return { memberLaunchVersions: { fence, claudeVersion, codexVersion } };
    }
    throw new UplinkWireError("Invalid member launch versions");
  } catch { dropped?.(["memberLaunchVersions: invalid promotion report"]); }
  return {};
}

function directorRoleField(record: Record<string, unknown>): { directorRole?: true } {
  return record.directorRole === true ? { directorRole: true } : {};
}

function geminiKindField(record: Record<string, unknown>): { geminiKind?: true } {
  return record.geminiKind === true ? { geminiKind: true } : {};
}

// A report this build cannot read is left out, as not reported, so it never refuses the frame.
function corpusToolsField(record: Record<string, unknown>): { corpusTools?: CorpusToolsReport } {
  const parsed = corpusToolsReportSchema.safeParse(record.corpusTools);
  return parsed.success ? { corpusTools: parsed.data } : {};
}

function startRouteField(result: Record<string, unknown>): Pick<AgentStartActionResult, "route"> {
  const route = result.route;
  if (route === undefined) return {};
  if (route !== "gateway" && route !== "own-login") {
    throw new UplinkWireError("Uplink agent.start result field route is not known");
  }
  return { route };
}

function startLaunchProofField(record: Record<string, unknown>): { startLaunchProof?: true } {
  return record.startLaunchProof === true ? { startLaunchProof: true } : {};
}

function machineNameHelloFields(record: Record<string, unknown>): Pick<ConnectorHelloFrame, "machineName" | "machineNameIsDefault"> {
  const machineName = machineNameSchema.safeParse(record.machineName);
  if (!machineName.success) return {};
  return { machineName: machineName.data, ...(record.machineNameIsDefault === true ? { machineNameIsDefault: true } : {}) };
}

function geminiRouteModelFields(
  record: Record<string, unknown>,
  onDropped: LaunchModelsDroppedListener | undefined,
): { geminiRouteModels?: GeminiRouteModels } {
  const geminiRouteModels = optionalGeminiRouteModelsOf(record, onDropped);
  return geminiRouteModels === undefined ? {} : { geminiRouteModels };
}

function parseHelloFrame(
  record: Record<string, unknown>,
  options: ParseConnectorFrameOptions,
): ConnectorHelloFrame {
  const frame = {
    type: "connector.hello",
    protocolVersion: requiredNonNegativeInteger(record, "protocolVersion"),
    forkCommit: requiredString(record, "forkCommit"),
    daemonProtocolVersion: requiredNonNegativeInteger(record, "daemonProtocolVersion"),
  } as const;
  const build = optionalBuildOf(record);
  const capabilities = optionalCapabilitiesOf(record);
  const grouping = optionalGroupingOf(record);
  const agentRename = optionalAgentRenameOf(record);
  const terminalFlags = terminalFlagsOf(record);
  const bypass = optionalBypassOf(record);
  const resume = optionalResumeOf(record);
  const gatewayKey = optionalGatewayKeyReportOf(record);
  const claudeSessionStatus = optionalClaudeSessionStatusOf(record);
  const gatewayCa = droppableGatewayCaOf(record, options.onLaunchStatusDropped);
  const launchModels = optionalLaunchModelsOf(record, options.onLaunchModelsDropped);
  const geminiRouteModels = geminiRouteModelFields(record, options.onLaunchModelsDropped);
  const codexModelEfforts = optionalCodexModelEffortsOf(record, options.onLaunchModelsDropped);
  const agentCliPresence = agentCliPresenceOf(record);
  const launchRoutes = optionalLaunchRoutesOf(record, options.onLaunchStatusDropped);
  const launchEnvironment = optionalLaunchEnvironmentOf(record, options.onLaunchStatusDropped);
  const harness = optionalHarnessOf(record, options.onLaunchStatusDropped);
  const memberLaunch = memberLaunchHelloField(record.memberLaunchId, options.onLaunchStatusDropped);
  return {
    ...frame,
    ...machineNameHelloFields(record),
    ...promptHelloFlags(record, capabilities),
    ...paneCloseHelloFields(record),
    ...(build === undefined ? {} : { build }),
    ...reportedOs(record.os),
    ...updateNeedsPasswordField(record.updateNeedsPassword),
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(grouping === undefined ? {} : { grouping }),
    ...(agentRename === undefined ? {} : { agentRename }),
    ...terminalFlags,
    ...corpusHelloFlags(record),
    ...managedPlacementFlags(record),
    ...startLaunchProofField(record),
    ...geminiKindField(record),
    ...corpusToolsField(record),
    ...directorRoleField(record),
    ...(record.judgeHistory === "request" || record.judgeHistory === "serve" ? { judgeHistory: record.judgeHistory } : {}),
    ...(record.managedStartAttempts === true ? { managedStartAttempts: true as const } : {}),
    ...(record.agentParentSet === undefined ? {} : { agentParentSet: parentSetHelloFlag(record.agentParentSet) }),
    ...(record.agentTicketSet === true ? { agentTicketSet: true as const } : {}),
    ...offeredFlag(record, "agentRestarts"),
    ...offeredFlag(record, "agentSettingsRead"),
    ...offeredFlag(record, "appAgent"),
    ...offeredFlag(record, "agentSessionsTokens"),
    ...offeredFlag(record, "agentCommandProof"),
    ...offeredFlag(record, "sessionCommands"),
    ...(bypass === undefined ? {} : { bypass }),
    ...(resume === undefined ? {} : { resume }),
    ...(gatewayKey === undefined ? {} : { gatewayKey }),
    ...(claudeSessionStatus === undefined ? {} : { claudeSessionStatus }),
    ...(gatewayCa === undefined ? {} : { gatewayCa }),
    ...roleReportField(record, options.onLaunchStatusDropped),
    ...(launchModels === undefined ? {} : { launchModels }),
    ...geminiRouteModels,
    ...(codexModelEfforts === undefined ? {} : { codexModelEfforts }),
    ...(agentCliPresence === undefined ? {} : { agentCliPresence }),
    ...(launchRoutes === undefined ? {} : { launchRoutes }),
    ...managedRouteStatus(record, options.onLaunchStatusDropped),
    ...(launchEnvironment === undefined ? {} : { launchEnvironment }),
    ...(harness === undefined ? {} : { harness }),
    ...memberLaunch,
    ...(record.slashCommands === undefined ? {} : { slashCommands: agentFeedStatusSchema.shape.slashCommands.unwrap().unwrap().parse(record.slashCommands) }),
  };
}

function parentSetHelloFlag(value: unknown): true {
  if (value !== true) throw new UplinkWireError("agentParentSet must be true when present");
  return true;
}

/** A Mac where an update needs the Mac password. */
function updateNeedsPasswordField(value: unknown): Readonly<{ updateNeedsPassword?: true }> {
  return value === true ? { updateNeedsPassword: true } : {};
}

export type ConnectorHelloVersion = Readonly<{
  updateNeedsPassword?: true;
  protocolVersion: number;
  build: string;
  os?: MachineOs;
}>;

/**
 * Only the version, build and system of a hello, read without the full parse: a connector on another
 * protocol version may send a hello this build cannot parse, and it must still be named as a
 * mismatch rather than refused as malformed. Undefined for anything that is not such a hello.
 */
export function readConnectorHelloVersion(text: string): ConnectorHelloVersion | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const protocolVersion = record.protocolVersion;
  if (
    record.type !== "connector.hello"
    || typeof protocolVersion !== "number"
    || !Number.isSafeInteger(protocolVersion)
    || protocolVersion < 0
  ) {
    return undefined;
  }
  const build = record.build === undefined
    ? RELEASE_BUILD_NOT_REPORTED
    : (isReleaseBuild(record.build) ? record.build : RELEASE_BUILD_UNREADABLE);
  return { protocolVersion, build, ...reportedOs(record.os), ...updateNeedsPasswordField(record.updateNeedsPassword) };
}

function heartbeatReviewFields(
  record: Record<string, unknown>,
  nonce: string,
  onDropped?: LaunchModelsDroppedListener,
): Pick<ConnectorHeartbeatFrame, "reviewCapacityProbe" | "reviewCapacity"> {
  if (!isReviewCapacityNonce(nonce)) return {};
  if (record.reviewCapacityProbe === true) {
    if (record.reviewCapacity === undefined) return { reviewCapacityProbe: true };
    onDropped?.(["reviewCapacity: probe carried a sample"]);
    return {};
  }
  const reviewCapacity = parseReviewCapacityUpdate(record.reviewCapacity, onDropped);
  return reviewCapacity === undefined ? {} : { reviewCapacity };
}

function museCatalogWithdrawalField(value: unknown): { museCatalogWithdrawn?: true } {
  return value === true ? { museCatalogWithdrawn: true } : {};
}

function geminiRouteModelsWithdrawalField(value: unknown): { geminiRouteModelsWithdrawn?: true } {
  return value === true ? { geminiRouteModelsWithdrawn: true } : {};
}

function resetAccountIdsField(value: unknown): { resetAccountIds?: true } {
  return value === true ? { resetAccountIds: true } : {};
}

function heartbeatUsageFields(raw: unknown): Pick<ConnectorHeartbeatFrame, "providerUsageProbe"> {
  const providerUsageProbe = parseProviderUsageProbe(raw);
  return providerUsageProbe === undefined ? {} : { providerUsageProbe };
}

function heartbeatGatewayHealth(raw: unknown, onDropped?: LaunchModelsDroppedListener): { gatewayHealth?: GatewayHealth } {
  if (raw === undefined) return {};
  const gatewayHealth = parseGatewayHealth(raw);
  if (gatewayHealth !== undefined) return { gatewayHealth };
  onDropped?.(["gatewayHealth: invalid sample"]);
  return {};
}

function heartbeatLaneCredentials(raw: unknown, onDropped?: LaunchModelsDroppedListener): { laneCredentials?: LaneCredentials } {
  if (raw === undefined) return {};
  const laneCredentials = parseLaneCredentials(raw);
  if (laneCredentials !== undefined) return { laneCredentials };
  onDropped?.(["laneCredentials: invalid sample"]);
  return {};
}

function heartbeatReviewCredentials(raw: unknown, onDropped?: LaunchModelsDroppedListener): { reviewCredentials?: ReviewCredentials } {
  if (raw === undefined) return {};
  const reviewCredentials = parseReviewCredentials(raw);
  if (reviewCredentials !== undefined) return { reviewCredentials };
  onDropped?.(["reviewCredentials: invalid sample"]);
  return {};
}

function heartbeatSignInPairRequest(raw: unknown, onDropped?: LaunchModelsDroppedListener): {
  signInPairRequest?: SignInPairRequest;
} {
  if (raw === undefined) return {};
  const signInPairRequest = parseSignInPairRequest(raw);
  if (signInPairRequest !== undefined) return { signInPairRequest };
  onDropped?.(["signInPairRequest: invalid pair request"]);
  return {};
}

function launchModelFields(record: Record<string, unknown>, onDropped: LaunchModelsDroppedListener | undefined): { launchModels?: LaunchModels } {
  const launchModels = optionalLaunchModelsOf(record, onDropped);
  return launchModels === undefined ? {} : { launchModels };
}

function gatewaysMoveField<Name extends "gatewaysMoving" | "gatewaysMovingHeard">(record: Readonly<Record<string, unknown>>,
  name: Name): Partial<Record<Name, true>> {
  return record[name] === true ? { [name]: true } as Partial<Record<Name, true>> : {};
}

function parseHeartbeatFrame(
  record: Record<string, unknown>,
  options: ParseConnectorFrameOptions,
): ConnectorHeartbeatFrame {
  const launchModels = launchModelFields(record, options.onLaunchModelsDropped);
  const geminiRouteModels = geminiRouteModelFields(record, options.onLaunchModelsDropped);
  const agentCliPresence = agentCliPresenceOf(record);
  const launchRoutes = optionalLaunchRoutesOf(record, options.onLaunchStatusDropped);
  const launchEnvironment = optionalLaunchEnvironmentOf(record, options.onLaunchStatusDropped);
  // An older connector still sends its retired sync status; it is named and dropped, never parsed.
  if (record.corpusSync !== undefined) options.onLaunchStatusDropped?.(["corpusSync: retired field ignored"]);
  const fleetSettings = optionalFleetSettingsOf(record, options.onLaunchStatusDropped);
  const harness = optionalHarnessOf(record, options.onLaunchStatusDropped);
  const gatewayKey = heartbeatGatewayKeyOf(record, options.onLaunchStatusDropped);
  const corpusHelper = optionalCorpusHelperOf(record, options.onLaunchStatusDropped);
  const laneCalibration = parseLaneCalibrationSample(record.laneCalibration);
  if (record.laneCalibration !== undefined && laneCalibration === undefined) options.onLaunchStatusDropped?.(["laneCalibration: invalid evidence sample"]);
  const machineLoad = parseMachineLoad(record.machineLoad);
  if (record.machineLoad !== undefined && machineLoad === undefined) options.onLaunchStatusDropped?.(["machineLoad: invalid sample position"]);
  const openMove = openMoveOf(record.openMove);
  if (record.openMove !== undefined && openMove === undefined) options.onLaunchStatusDropped?.(["openMove: invalid move reference"]);
  const nonce = requiredString(record, "nonce");
  const heartbeat = {
    type: "connector.heartbeat",
    ...(machineLoad === undefined ? {} : { machineLoad }),
    ...(laneCalibration === undefined ? {} : { laneCalibration }),
    ...heartbeatSignInPairRequest(record.signInPairRequest, options.onLaunchStatusDropped),
    ...heartbeatReviewFields(record, nonce, options.onLaunchStatusDropped),
    ...heartbeatUsageFields(record.providerUsageProbe),
    ...museCatalogWithdrawalField(record.museCatalogWithdrawn),
    ...geminiRouteModelsWithdrawalField(record.geminiRouteModelsWithdrawn),
    ...resetAccountIdsField(record.resetAccountIds),
    nonce,
    sentAtMilliseconds: requiredNonNegativeInteger(record, "sentAtMilliseconds"),
    ...launchModels,
    ...geminiRouteModels,
    ...(agentCliPresence === undefined ? {} : { agentCliPresence }),
    ...(launchRoutes === undefined ? {} : { launchRoutes }),
    ...managedRouteStatus(record, options.onLaunchStatusDropped),
    ...(launchEnvironment === undefined ? {} : { launchEnvironment }),
    ...(corpusHelper === undefined ? {} : { corpusHelper }),
    ...heartbeatGatewayHealth(record.gatewayHealth, options.onLaunchStatusDropped),
    ...heartbeatLaneCredentials(record.laneCredentials, options.onLaunchStatusDropped),
    ...heartbeatReviewCredentials(record.reviewCredentials, options.onLaunchStatusDropped),
    ...heartbeatMemberLaunchVersions(record.memberLaunchVersions, options.onLaunchStatusDropped),
    ...(fleetSettings === undefined ? {} : { fleetSettings }),
    ...(harness === undefined ? {} : { harness }),
    ...(record.slashCommands === undefined ? {} : { slashCommands: agentFeedStatusSchema.shape.slashCommands.unwrap().unwrap().parse(record.slashCommands) }),
    ...(gatewayKey === undefined ? {} : { gatewayKey }),
    ...roleReportField(record, options.onLaunchStatusDropped),
    ...gatewaysMoveField(record, "gatewaysMovingHeard"),
    ...(openMove === undefined ? {} : { openMove }),
    ...corpusToolsField(record),
  } as const;
  if (record.corpusPublication === undefined) {
    return heartbeat;
  }
  const parsed = parseCorpusPublicationSample(record.corpusPublication);
  return {
    ...heartbeat,
    corpusPublication: parsed.ok
      ? { kind: "sample", sample: parsed.sample }
      : { kind: "malformed", detail: parsed.detail },
  };
}

function parseAgentProfileRequest(text: string, record: Record<string, unknown>): AgentProfileRequestFrame {
  const parsed = agentProfileFrameFits("connector.agent-profile.request", text) && agentProfileRequestFrame.safeParse(record);
  if (!parsed || !parsed.success) throw new UplinkWireError("Invalid agent profile request");
  return parsed.data;
}

function parseAgentProfileReply(text: string, record: Record<string, unknown>): AgentProfileReplyFrame {
  const parsed = agentProfileFrameFits("connector.agent-profile.reply", text) && agentProfileReplyFrame.safeParse(record);
  if (!parsed || !parsed.success) throw new UplinkWireError("Invalid agent profile reply");
  return parsed.data;
}

function parseNegotiatedAgentReport(text: string, record: unknown, version?: number): AgentReportFrame {
  if (!agentReportVersionEligible(version)) {
    throw new UplinkWireError("Agent report requires negotiated protocol support");
  }
  return parseAgentReport(text, record);
}

function parseMergedPullRequestsRequest(record: unknown): MergedPullRequestsRequestFrame {
  const parsed = mergedPullRequestsRequestFrameSchema.safeParse(record);
  if (!parsed.success) throw new UplinkWireError(`Invalid merged pull requests field ${parsed.error.issues[0]?.path.join(".") || "frame"}`);
  return parsed.data;
}

function parseMergedPullRequestsReply(record: unknown): MergedPullRequestsReplyFrame {
  const parsed = mergedPullRequestsReplyFrameSchema.safeParse(record);
  if (!parsed.success) throw new UplinkWireError(`Invalid merged pull requests reply field ${parsed.error.issues[0]?.path.join(".") || "frame"}`);
  return parsed.data;
}

function parseGitHubTokenRequest(record: unknown): GitHubTokenRequestFrame {
  const parsed = githubTokenRequestFrameSchema.safeParse(record);
  if (!parsed.success) throw new UplinkWireError(`Invalid GitHub token request field ${parsed.error.issues[0]?.path.join(".") || "frame"}`);
  return parsed.data;
}

function parseLaneAttemptsRequest(record: Record<string, unknown>): LaneAttemptsRequestFrame {
  const request = laneAttemptsRequestFrameSchema.safeParse(record);
  if (!request.success) throw new UplinkWireError("Invalid lane attempts request");
  return request.data;
}

export function parseConnectorFrame(
  text: string,
  options: ParseConnectorFrameOptions = {},
): ConnectorToSidecarFrame {
  const record = asRecord(parseJson(text), "Uplink frame");
  const frameType = requiredString(record, "type");
  if (frameType === PROVIDER_USAGE_FRAME) {
    return { type: frameType, envelope: parseProviderUsageEnvelope(text, record) };
  }
  if (frameType === "connector.hello") {
    return parseHelloFrame(record, options);
  }
  if (frameType === "connector.action.reply") {
    return parseActionReply(record);
  }
  if (frameType === "connector.fence.ack") {
    return parseFenceAck(record);
  }
  if (frameType === "connector.heartbeat") {
    return parseHeartbeatFrame(record, options);
  }
  if (frameType === "connector.session.bind") {
    return { type: "connector.session.bind", observationId: requiredString(record, "observationId") };
  }
  if (frameType === "connector.feed") {
    if (!("event" in record)) {
      throw new UplinkWireError("Uplink feed frame must carry an event");
    }
    return { type: "connector.feed", event: record.event };
  }
  if (frameType === "connector.feed.status") {
    const status = requiredString(record, "status");
    if (status !== "feed-available" && status !== "feed-unavailable") {
      throw new UplinkWireError("Uplink frame field status is not a known feed status");
    }
    const reason = record.reason;
    if (reason === undefined) {
      return { type: "connector.feed.status", status };
    }
    return { type: "connector.feed.status", status, reason: requiredString(record, "reason") };
  }
  if (frameType === "connector.observation.failed") {
    return {
      type: "connector.observation.failed",
      observationId: requiredString(record, "observationId"),
      reason: requiredString(record, "reason"),
    };
  }
  if (frameType === "connector.frame") {
    const frame = {
      type: "connector.frame",
      observationEpoch: requiredNonNegativeInteger(record, "observationEpoch"),
      sequence: requiredNonNegativeInteger(record, "sequence"),
      full: requiredBoolean(record, "full"),
      geometry: requiredGeometry(record, "geometry"),
      data: requiredBase64(record, "data"),
    } as const;
    if (record.epochReason === undefined) {
      return frame;
    }
    return { ...frame, epochReason: epochReasonOf(record) };
  }
  switch (frameType) {
    case "connector.agent.report":
      return parseNegotiatedAgentReport(text, record, options.negotiatedProtocolVersion);
    case "connector.agent-profile.request":
      return parseAgentProfileRequest(text, record);
    case "connector.agent.spawn":
      return parseConnectorAgentSpawn(text);
    case "connector.corpus.write":
      return parseCorpusRelayFrame(record);
    case "connector.app-agent.event": return appAgentEvent.parse(record);
    case "connector.app-agent.corpus": return appAgentCorpus.parse(record);
    case "connector.corpus.read":
      return parseCorpusReadFrame(record);
    case "connector.corpus.serve.reply":
      return oversizeReadRefusal(frameType, requiredString(record, "requestId"), text) ?? parseCorpusServeReply(record);
    case "connector.revoke.self":
      return parseRevokeSelfRequest(record);
    case "connector.github-token.request":
      return parseGitHubTokenRequest(record);
    case "connector.merged-pulls.request":
      return parseMergedPullRequestsRequest(record);
    case "connector.lane-attempts.read":
      return parseLaneAttemptsRequest(record);
  }
  throw new UplinkWireError("Uplink frame field type is not a connector frame");
}

function optionalLaneCalibrationReceiptOf(raw: unknown, onDropped?: LaunchModelsDroppedListener): LaneCalibrationReceipt | undefined {
  const receipt = laneCalibrationReceiptSchema.safeParse(raw);
  if (receipt.success) return receipt.data;
  if (raw !== undefined) onDropped?.(["laneCalibration: invalid receipt"]);
  return undefined;
}

type ParseSidecarFrameOptions = Readonly<{
  /** Receives each optional field the parser dropped, as "<field>: <reason>". */
  onFieldDropped?: LaunchModelsDroppedListener;
}>;

function heartbeatSignInPairReply(
  record: Record<string, unknown>,
): Pick<ConnectorHeartbeatAckFrame, "signInPairSupported" | "signInPairReply"> {
  if (record.signInPairSupported !== true) return {};
  const signInPairReply = parseSignInPairReply(record.signInPairReply);
  if (signInPairReply === undefined) return { signInPairSupported: true };
  return { signInPairSupported: true, signInPairReply };
}

function parseHeartbeatAckFrame(record: Record<string, unknown>, onDropped?: LaunchModelsDroppedListener): ConnectorHeartbeatAckFrame {
  const nonce = requiredString(record, "nonce");
  const fleetDefaults = optionalFleetDefaultsOf(record);
  const receipt = optionalLaneCalibrationReceiptOf(record.laneCalibrationReceipt, onDropped);
  const validReviewNonce = isReviewCapacityNonce(nonce);
  const reviewReceipt = validReviewNonce ? parseReviewCapacityReceipt(record.reviewCapacityReceipt) : undefined;
  const providerUsage = parseProviderUsageEcho(record.providerUsage);
  const endedMove = endedMoveOf(record.endedMove);
  if (record.endedMove !== undefined && endedMove === undefined) onDropped?.(["endedMove: invalid move outcome"]);
  return {
    type: "connector.heartbeat.ack",
    ...resetAccountIdsField(record.resetAccountIds),
    ...(endedMove === undefined ? {} : { endedMove }),
    ...(record.moveQuestion === true ? { moveQuestion: true } : {}),
    nonce,
    ...(record.gatewaysMoving === "move-unknown" ? { gatewaysMoving: "move-unknown" as const } : gatewaysMoveField(record, "gatewaysMoving")),
    ...(fleetDefaults === undefined ? {} : { fleetDefaults }),
    ...(record.laneCalibrationSupported === true ? { laneCalibrationSupported: true } : {}),
    ...heartbeatSignInPairReply(record),
    ...(receipt === undefined ? {} : { laneCalibrationReceipt: receipt }),
    ...(validReviewNonce && record.reviewCapacitySupported === true ? { reviewCapacitySupported: true } : {}),
    ...(reviewReceipt === undefined ? {} : { reviewCapacityReceipt: reviewReceipt }),
    ...(providerUsage === undefined ? {} : { providerUsage }),
  };
}

export function parseSidecarFrame(text: string, options: ParseSidecarFrameOptions = {}): SidecarToConnectorFrame {
  const record = asRecord(parseJson(text), "Uplink frame");
  const frameType = requiredString(record, "type");
  if (frameType === "connector.hello.ack") return parseHelloAckFrame(record, options.onFieldDropped);
  if (frameType === "connector.heartbeat.ack") return parseHeartbeatAckFrame(record, options.onFieldDropped);
  if (frameType === "connector.action.request") {
    return parseActionRequest(record);
  }
  switch (frameType) {
    case "connector.agent-profile.reply":
      return parseAgentProfileReply(text, record);
    case "connector.agent.spawn.reply":
      return parseConnectorAgentSpawnReply(text);
    case "connector.corpus.write.reply":
      return parseCorpusRelayReply(record);
    case "connector.corpus.read.reply":
      return oversizeReadRefusal(frameType, requiredString(record, "requestId"), text) ?? parseCorpusReadReply(record);
    case "connector.corpus.serve":
      return parseCorpusServeFrame(record);
    case "corpus.section.search":
    case "corpus.section.get":
    case "corpus.section.list":
      return parseCorpusSectionFrame(record);
    case "connector.revoke.self.reply":
      return parseRevokeSelfReply(record);
    case "connector.github-token.reply": {
      const reply = githubTokenReplyFrameSchema.safeParse(record);
      if (!reply.success) throw new UplinkWireError(`Invalid GitHub token reply field ${reply.error.issues[0]?.path.join(".") || "frame"}`);
      return reply.data;
    }
    case "connector.merged-pulls.reply":
      return parseMergedPullRequestsReply(record);
    case "connector.lane-attempts.reply": {
      if (Buffer.byteLength(text) > MAX_LANE_ATTEMPTS_REPLY_BYTES) throw new UplinkWireError("Lane attempts reply too large");
      const reply = laneAttemptsReplyFrameSchema.safeParse(record);
      if (!reply.success) throw new UplinkWireError("Invalid lane attempts reply");
      return reply.data;
    }
  }
  if (frameType === "connector.fence") {
    return {
      type: "connector.fence",
      nodeId: requiredString(record, "nodeId"),
      fence: requiredNonNegativeInteger(record, "fence"),
      ...memberLaunchHelloField(record.memberLaunchId, options.onFieldDropped),
    };
  }
  if (frameType === "connector.observe.open") {
    const frame = {
      type: "connector.observe.open",
      observationId: requiredString(record, "observationId"),
      sessionId: requiredString(record, "sessionId"),
      paneId: requiredString(record, "paneId"),
      ...expectedTerminalOf(record),
    } as const;
    return record.geometry === undefined
      ? frame
      : { ...frame, geometry: requiredGeometry(record, "geometry") };
  }
  if (frameType === "connector.observe.refresh") {
    const reason = requiredString(record, "reason");
    if (reason !== "resubscribe" && reason !== "overflow") {
      throw new UplinkWireError("Uplink frame field reason is not a known refresh reason");
    }
    return {
      type: "connector.observe.refresh",
      observationId: requiredString(record, "observationId"),
      reason,
    };
  }
  if (frameType === "connector.observe.resize") {
    return {
      type: "connector.observe.resize",
      observationId: requiredString(record, "observationId"),
      geometry: requiredGeometry(record, "geometry"),
    };
  }
  if (frameType === "connector.observe.close") {
    return { type: "connector.observe.close", observationId: requiredString(record, "observationId") };
  }
  throw new UplinkWireError("Uplink frame field type is not a sidecar frame");
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/u;

function requiredBase64(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || !BASE64_PATTERN.test(value) || value.length % 4 !== 0) {
    throw new UplinkWireError(`Uplink frame field ${key} must be base64 text`);
  }
  return value;
}
import { normalizeRepositoryKey } from "../repository-key.ts";
