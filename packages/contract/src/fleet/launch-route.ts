import { SUPPORTED_AGENT_KINDS, type SupportedAgentKind } from "../agent-kinds.ts";

/** Why a configured launch route cannot be used. A diagnostic names only this code (CAI-2048). */
export const LAUNCH_ROUTE_UNUSABLE_REASONS = [
  "unknown-route-key",
  "missing-route-key",
  "bad-label",
  "route-target-not-absolute",
  "route-target-missing",
  "route-target-not-file",
  "route-target-unreadable",
  "route-target-invalid",
  "bad-provider-name",
  "gateway-key-missing",
  "gateway-key-unsafe",
  "herdr-config-unverified",
  "herdr-native-restore-unverified",
  "gemini-marked-platform-unsupported",
] as const;

export type LaunchRouteUnusableReason = (typeof LAUNCH_ROUTE_UNUSABLE_REASONS)[number];

/**
 * A machine's route for one agent CLI. `none` means no Cairn route is configured, so the machine's
 * own CLI login, settings and shell apply. An unusable route carries no label, so a bad label is
 * never sent. The reason is kept as a string on the wire so a newer connector's code still parses.
 */
export type LaunchRoute =
  | Readonly<{ route: "none" }>
  | Readonly<{ route: "configured"; label: string }>
  | Readonly<{ route: "unusable"; reason: string }>;

/** The label of a machine's Cairn gateway route, which tells it apart from a route the operator configured. */
export const GATEWAY_ROUTE_LABEL = "model gateway";
export const GEMINI_GATEWAY_ROUTE_LABEL = "Gemini gateway";

export type LaunchRoutes = Readonly<Partial<Record<SupportedAgentKind, LaunchRoute>>>;

export const LAUNCH_ROUTE_LABEL_PATTERN = /^[A-Za-z0-9 ._-]{1,40}$/u;
export const LAUNCH_ROUTE_PROVIDER_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

/** Why the ANTHROPIC_API_KEY baseline could not be read. */
export const LAUNCH_ENVIRONMENT_UNCHECKED_REASONS = [
  "probe-pending",
  "probe-timeout",
  "no-frame",
  "workspace-failed",
  "shell-not-qualified",
  "not-qualified",
] as const;

export type LaunchEnvironmentUncheckedReason = (typeof LAUNCH_ENVIRONMENT_UNCHECKED_REASONS)[number];

export type AnthropicApiKeyBaseline =
  | Readonly<{ status: "present" }>
  | Readonly<{ status: "absent" }>
  | Readonly<{ status: "could-not-check"; reason: string }>;

/**
 * Whether `ANTHROPIC_API_KEY` is set in a fresh pane of the machine's herdr server in the home
 * directory. A directory-scoped hook, a route's settings `env` block or `apiKeyHelper`, and a
 * wrapper or shim that removes the key are all outside this check. The age is how long ago the
 * reported result was observed, absent while no probe has produced one.
 */
export type LaunchEnvironment = Readonly<{
  anthropicApiKey: AnthropicApiKeyBaseline;
  observedAgeMilliseconds?: number;
}>;

// danger-full-access is absent: with `-a never` it is bypass without the machine's allowBypass.
const CODEX_SANDBOX_MODES = ["read-only", "workspace-write"] as const;
const CODEX_APPROVAL_POLICIES = ["on-request", "never"] as const;

// The only producer of agent.start args is the sidecar's spawn smoke; any other element could
// end an option list or consume a routing flag, so everything off this table is refused.
const ALLOWED_LAUNCH_ARG_PAIRS: Readonly<Record<SupportedAgentKind, Readonly<Record<string, readonly string[]>>>> = {
  claude: {},
  muse: {},
  gemini: {},
  codex: {
    "--sandbox": CODEX_SANDBOX_MODES,
    "-s": CODEX_SANDBOX_MODES,
    "-a": CODEX_APPROVAL_POLICIES,
    "--ask-for-approval": CODEX_APPROVAL_POLICIES,
  },
};

/** The permission mode a spawn asks for. Bypass is Claude's bypass permissions or Codex's yolo mode. */
export const AGENT_PERMISSION_MODES = ["default", "bypass"] as const;
export type AgentPermissionMode = (typeof AGENT_PERMISSION_MODES)[number];

export function isAgentPermissionMode(value: unknown): value is AgentPermissionMode {
  return typeof value === "string" && (AGENT_PERMISSION_MODES as readonly string[]).includes(value);
}

/** Claude Code session ids are UUID v4 and Codex thread ids v7; only the lowercase form is accepted. */
export const RESUME_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export function isResumeSessionId(value: unknown): value is string {
  return typeof value === "string" && RESUME_SESSION_ID_PATTERN.test(value);
}

export type LaunchArgsCheck =
  | Readonly<{ accepted: true }>
  | Readonly<{ accepted: false; reason: string }>;

/**
 * agent.start args must be empty or whole option and value pairs from a fixed table, so the
 * launch route and the connector's own flags can never be consumed, ended or overridden by them.
 */
export function checkAgentLaunchArgs(
  kind: string,
  args: readonly string[],
  permissionMode: AgentPermissionMode = "default",
): LaunchArgsCheck {
  if (args.length === 0) {
    return { accepted: true };
  }
  // Bypass sets approvals and sandbox itself; a sandbox or approval pair beside it would contradict it.
  if (permissionMode === "bypass") {
    return { accepted: false, reason: "agent.start takes no extra args with bypass permissions" };
  }
  const agentKind = SUPPORTED_AGENT_KINDS.find((candidate) => candidate === kind);
  const allowedPairs = agentKind === undefined ? {} : ALLOWED_LAUNCH_ARG_PAIRS[agentKind];
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index] ?? "";
    const values = Object.hasOwn(allowedPairs, option) ? allowedPairs[option] : undefined;
    if (values === undefined) {
      return { accepted: false, reason: `agent.start arg ${index} is not an option ${kind} launches accept` };
    }
    const value = args[index + 1];
    if (value === undefined || !values.includes(value)) {
      return { accepted: false, reason: `agent.start arg ${index} has no accepted value` };
    }
  }
  return { accepted: true };
}

/**
 * The connector reruns the key probe hourly, so a result older than two runs means at least one
 * run produced nothing; the web shows its age from then on (CAI-2049).
 */
export const LAUNCH_ENVIRONMENT_STALE_AFTER_MILLISECONDS = 2 * 60 * 60 * 1000;
