import { githubAccessRowSchema, githubOwnerSchema, githubTokenSchema, type GitHubAccessChange } from "./github-access.ts";
import { APP_SURFACE_MAX_BODY_BYTES } from "./app-surface.ts";
export { GITHUB_FINE_GRAINED_TOKEN_PREFIX } from "./github-access.ts";
import { inspect } from "node:util";
import { isAbsolute, relative } from "node:path";
import { z as zod } from "zod";
import {
  DEFAULT_CONNECTOR_RESTART_TIMEOUT_MILLISECONDS,
  HOST_INSTALL_MODES,
  SYSTEMD_UNIT_TYPE_SUFFIX_PATTERN,
  SYSTEMD_USER_UNIT_NAME_MAX_LENGTH,
  SYSTEMD_USER_UNIT_NAME_PATTERN,
} from "./config-values.ts";
import {
  HERDR_DEFAULT_SESSION_LABEL,
  HERDR_SESSION_NAME_PATTERN,
  herdrSessionSocketMismatch,
} from "./herdr-session.ts";
import { REVIEW_COMPANIES } from "./review-panel.ts";
import { MAX_PROCESS_OBSERVATION_PIDS } from "./process-observation.ts";
import { REVIEW_ROUND_TOKEN_DIRECTORY_RULE, reviewRoundTokenDirectoryAllowed } from "./review-round-token-directory.ts";
import { isGatewayKeyNodeId } from "./fleet/gateway-keys.ts";
import { IMAGE_ID } from "./install-receipt.ts";
import { fleetCrewIdSchema, fleetNodeRoleSchema, fleetRoleMatchesCrew } from "./fleet/registry-role.ts";
import { askLabelField } from "./message-table.ts";
import { DEFAULT_LOW_DISK_LIMIT } from "./machine-disk.ts";
import { LINEAR_CONNECTION_NAME_MAX, LINEAR_WORKSPACE_PATTERN } from "./linear-connections.ts";
import { TRACKED_STATES } from "./tracked-work.ts";
import { DEFAULT_MODEL_BALANCER_IDS, MODEL_BALANCER_IDS, type ModelBalancerId } from "./model-balancer-ids.ts";
import { isSafeLaneSkillName } from "./lane-skills.ts";
import { isLoopbackBind } from "./protocol.ts";

export { DEFAULT_MODEL_BALANCER_IDS, MODEL_BALANCER_IDS, type ModelBalancerId } from "./model-balancer-ids.ts";

export { HOST_INSTALL_MODES };
export type HostInstallMode = (typeof HOST_INSTALL_MODES)[number];

/**
 * The projects whose tracked state Cairn writes back to Linear, by the project ref each item stores, and the Linear
 * project status ID each tracked state maps to. A listed project with no mapping for its state is not synchronized.
 */
const linearMirrorSchema = zod.object({
  projects: zod.array(zod.string().trim().min(1)).refine((projects) => new Set(projects).size === projects.length, "List each project once"),
  statuses: zod.partialRecord(zod.enum(TRACKED_STATES), zod.string().trim().min(1)),
}).strict();

/** The GitHub owner/repo whose checkout holds the review runtime. */
export const scheduledReviewRepositorySchema = zod.string().regex(/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/iu)
  .refine(repository => !/\/(?:\.|\.\.)$|\.git$/iu.test(repository), "Use the GitHub owner/repo without .git")
  .transform(repository => repository.toLowerCase());

export const REDACTED_CONFIG_VALUE = "[REDACTED]";
const operatorEmailSchema = zod.email();
/** True when the value is a non-blank email the config schema accepts for `sidecar.access.operatorEmail`. */
export function isOperatorEmail(value: unknown): boolean {
  return operatorEmailSchema.safeParse(value).success;
}

/** The one read window: the feed and the answer handler both fall back to it, so neither can drift. */
export const DEFAULT_PANE_READ_LINES = 80;
export const DEFAULT_CORPUS_FRESHNESS_WINDOW_MILLISECONDS = 900_000;
export const DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS = 60_000;
// A publisher child starts, stages and exits in about a second on the Mac; the rest is headroom
// for a cold start, and it stays under the connector's budget ceiling above.
export const DEFAULT_CORPUS_WRITE_TIMEOUT_MILLISECONDS = 30_000;
// The corpus publisher's own config, relative to the user's home. Deliberately not a config key: the
// publisher's write guard decides from that file alone and must not read the Cairn config.
export const DEFAULT_CORPUS_PUBLISHER_CONFIG_RELATIVE_PATH = ".config/aidb-corpus/config.json";

const CORPUS_SECTION_SEGMENT = /^[\p{L}\p{M}\p{N}_][\p{L}\p{M}\p{N}._-]*$/u;
export function isCorpusSectionPrefix(prefix: string): boolean {
  return prefix.normalize("NFC").split("/").every((part) => CORPUS_SECTION_SEGMENT.test(part) && !part.endsWith("."));
}
const sectionPrefix = zod.string().refine(isCorpusSectionPrefix);
export const APP_SETTINGS_SCHEMAS = {
  maxBodyBytes: APP_SURFACE_MAX_BODY_BYTES,
  section: zod.strictObject({ name: zod.string().min(1), allowedPrefixes: zod.array(sectionPrefix),
    includedPaths: zod.array(sectionPrefix.refine(path => path.endsWith(".md"))).default([]), excludedPrefixes: zod.array(sectionPrefix).default([]),
  }).refine(section => section.allowedPrefixes.length + section.includedPaths.length > 0),
  key: zod.strictObject({ label: zod.string().trim().min(1), expiresAt: zod.iso.datetime().optional() }),
  managedKey: zod.strictObject({
    name: zod.string().trim().min(1),
    agent: zod.boolean().default(false),
    corpus: zod.enum(["none", "read", "read-write"]).default("none"),
    topics: zod.array(zod.string().trim().min(1)).default([]),
    models: zod.array(zod.string().trim().min(1)).default([]),
    expiresAt: zod.iso.datetime().nullable().default(null),
  }),
};
export const DEFAULT_CONNECTOR_UPLINK_MAX_OUTSTANDING_ACTIONS = 64;
export const DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS = 25_000;
export const DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_TIMEOUT_MILLISECONDS = 10_000;
export const DEFAULT_CONNECTOR_SESSION_MAX_PENDING_FRAMES = 256;
export const DEFAULT_CONNECTOR_SESSION_MAX_PENDING_BYTES = 1_048_576;

/**
 * How long a lease is held for a browser whose last connection just closed, so a page refresh or
 * a socket redial can take it back. The browser redials on a fixed one second delay with no
 * attempt cap, and the reproduction measured a reattached page at 1.4 to 1.8 seconds, so twenty
 * seconds covers roughly twenty redials. It also sits below the thirty second lease TTL, which
 * keeps the window from being the reason a lease outlives its own liveness contract.
 */
export const DEFAULT_LEASE_RESUME_WINDOW_MILLISECONDS = 20_000;

/** Shell startup is bursty, so readiness requires every sample in a stable window (decision-49). */
export {
  MAX_PANE_RESIZE_DIMENSION,
  MIN_PANE_RESIZE_DIMENSION,
  PANE_RESIZE_CONFIRM_INTERVAL_MS,
  PANE_RESIZE_CONFIRM_WINDOW_MS,
  PANE_RESIZE_DEBOUNCE_MS,
} from "./pane-geometry.ts";

export const READINESS_STABLE_WINDOW_MS = 1_000;
export const READINESS_SAMPLE_INTERVAL_MS = 250;

/** The extra sample keeps a non-advancing timer seam from spinning forever. */
export const MAX_WINDOW_SAMPLES = Math.ceil(
  READINESS_STABLE_WINDOW_MS / READINESS_SAMPLE_INTERVAL_MS,
) + 1;
// A recent-history read of a long agent pane took 1.4 to 13.9 s on the Mac under load, so it gets
// its own deadline rather than the input path's (CAI-2134).
export const DEFAULT_RECENT_READ_DEADLINE_MILLISECONDS = 15_000;
export const DEFAULT_UPLINK_INITIAL_TRANSIT_ALLOWANCE_MS = 500;
export const DEFAULT_UPLINK_MAXIMUM_TRANSIT_ALLOWANCE_MS = 1_000;
export const DEFAULT_UPLINK_MINIMUM_ACTION_BUDGET_MS = 750;
export const DEFAULT_UPLINK_LATE_REPLY_GRACE_MS = 250;
export const DEFAULT_UPLINK_MAX_PENDING_ACTIONS = 64;
/** A kill's capture and its re-read at most, per machine; they never use a close's slot. */
export const DEFAULT_UPLINK_MAX_OBSERVATION_ACTIONS = 2;
export const DEFAULT_CONNECTOR_UPLINK_MAX_OBSERVATION_ACTIONS = 2;
// A whole table was 1,061 rows (about 100 KB) on the Mac and 417 rows on the Windows host.
export const DEFAULT_CONNECTOR_PROCESS_TABLE_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
// The most a capture adds to a kill before its close is sent (CAI-2039 lane acceptance P1).
export const DEFAULT_KILL_CAPTURE_CAP_MILLISECONDS = 1_000;
// Each process-table read's own deadline. It must clear the uplink's transit allowance plus its
// minimum action budget (500 + 750 ms by default), or every read is refused before it is sent.
export const DEFAULT_KILL_OBSERVATION_BUDGET_MILLISECONDS = 3_000;
export const DEFAULT_KILL_MAX_CAPTURED_PROCESSES = 256;

// The chat view's transcript reads (CAI-2173). One Codex item measured 1,033,893 characters, so
// inline text is clipped, and a reply stays small enough not to monopolize the control connection.
export const MIN_TRANSCRIPT_INLINE_CLIP_BYTES = 16 * 1024;
export const MAX_TRANSCRIPT_INLINE_CLIP_BYTES = 64 * 1024;
export const DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES = 32 * 1024;
// The reply frame's ceiling is also its default.
export const MAX_TRANSCRIPT_REPLY_FRAME_BYTES = 128 * 1024;
export const DEFAULT_CODEX_APP_SERVER_IDLE_STOP_MILLISECONDS = 300_000;
export const DEFAULT_TRANSCRIPT_DEPARTED_SESSION_GRACE_MILLISECONDS = 300_000;
// Where each CLI keeps its sessions, relative to the user's home, when the config names none.
export const DEFAULT_CLAUDE_HOME_RELATIVE_PATH = ".claude";
export const DEFAULT_CODEX_HOME_RELATIVE_PATH = ".codex";
export const DEFAULT_GEMINI_HOME_RELATIVE_PATH = ".gemini/antigravity-cli";

/** A secret that remains redacted when coerced to text or JSON. */
export class SecretValue {
  readonly #value: string;

  public constructor(value: string) {
    this.#value = value;
  }

  public reveal(): string {
    return this.#value;
  }

  public isConfigured(): boolean {
    return this.#value.length > 0;
  }

  public toString(): string {
    return REDACTED_CONFIG_VALUE;
  }

  public toJSON(): string {
    return REDACTED_CONFIG_VALUE;
  }

  public [inspect.custom](): string {
    return REDACTED_CONFIG_VALUE;
  }
}

// A bare hostname, because the issuer and the JWKS URL are both built by prefixing https:// to it.
// A scheme or a path here would silently move both to an origin Cloudflare never signed for.
const ACCESS_TEAM_DOMAIN_PATTERN =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/iu;
/** The shape of every audience tag returned by the Cloudflare Access API. */
const ACCESS_AUDIENCE_TAG_PATTERN = /^[0-9a-f]{64}$/u;

/** Node clamps a setTimeout delay above this to 1 ms, so a larger value fires at once. */
export const MAXIMUM_TIMER_DELAY_MILLISECONDS = 2_147_483_647;
const timerDelayMillisecondsSchema = zod
  .number()
  .int()
  .min(1)
  .max(MAXIMUM_TIMER_DELAY_MILLISECONDS);

const secretConfigValueSchema = zod
  .string()
  .refine((secretValue) => Buffer.byteLength(secretValue, "utf8") >= 16, {
    message: "Secret must contain at least 16 bytes",
  });
const nullableSecretConfigValueSchema = secretConfigValueSchema
  .nullable()
  .transform((secretValue) => new SecretValue(secretValue ?? ""));

// The settings both placements share. Source entries live here once, so a new source reaches
// the plane block and the standalone file together.
const notificationSettingsSchema = zod.object({
  bindHost: zod.ipv4().refine((address) => {
    const octets = address.split(".").map(Number);
    return octets[0] === 10 || (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31)
      || (octets[0] === 192 && octets[1] === 168);
  }, "Must be a private LAN IPv4 address"),
  port: zod.number().int().min(1024).max(65535),
  ntfy: zod.object({
    serverUrl: zod.url().refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return url.protocol === "https:" && url.username === "" && url.password === ""
        && url.pathname === "/" && url.search === "" && url.hash === "";
    }, "Must be an HTTPS origin without credentials"),
    topic: zod.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u),
    token: secretConfigValueSchema.transform((value) => new SecretValue(value)),
  }).strict(),
  sources: zod.object({
    email: secretConfigValueSchema.transform((value) => new SecretValue(value)),
    slack: secretConfigValueSchema.transform((value) => new SecretValue(value)).optional(),
    discord: secretConfigValueSchema.transform((value) => new SecretValue(value)).optional(),
  }).strict(),
  stateDirectory: zod.string().refine(isAbsolute, "Must be an absolute path"),
  keywords: zod.array(zod.string().min(1).max(100)).max(100).default([]),
});

function requireDistinctCredentials(config: zod.output<typeof notificationSettingsSchema>, context: zod.RefinementCtx): void {
  const secrets = [config.ntfy.token, config.sources.email, config.sources.slack, config.sources.discord]
    .filter((value) => value instanceof SecretValue).map((value) => value.reveal());
  if (new Set(secrets).size !== secrets.length) {
    context.addIssue({ code: "custom", path: ["sources"], message: "Credentials must be distinct" });
  }
}

export const notificationConfigSchema = notificationSettingsSchema.extend({ hostNodeId: zod.string().min(1) })
  .strict().superRefine(requireDistinctCredentials);

/** The standalone router's whole file: the shared settings with no fleet placement field. */
export const standaloneNotificationConfigSchema = notificationSettingsSchema.strict().superRefine(requireDistinctCredentials);

export type NotificationConfig = zod.output<typeof notificationConfigSchema>;
export type NotificationSettings = zod.output<typeof standaloneNotificationConfigSchema>;
export type NotificationConfigResult =
  | Readonly<{ kind: "configured"; config: NotificationConfig }>
  | Readonly<{ kind: "invalid"; reason: "invalid-notification-config"; paths: readonly string[] }>;

// Invalid notification settings cannot prevent the browser's server authority from starting.
export function readNotificationConfig(value: unknown): NotificationConfigResult {
  const reading = notificationConfigSchema.safeParse(value);
  return reading.success ? { kind: "configured", config: reading.data }
    : { kind: "invalid", reason: "invalid-notification-config", paths: reading.error.issues.map((issue) => issue.path.map(String).join(".")) };
}

/**
 * The fleet registry: one row per machine the sidecar admits, naming that machine's credential file
 * rather than its secret, so a secret never lives in a config file the operator reads or copies.
 * Adding machine N+1 is a row here plus that machine's credential file.
 */
const fleetRegistrySchema = zod
  .object({
    machines: zod.array(
      zod
        .object({
          nodeId: zod.string().min(1),
          credentialPath: zod.string().min(1),
          role: fleetNodeRoleSchema.optional(),
          crew: fleetCrewIdSchema.optional(),
        })
        .strict()
        .refine((row) => fleetRoleMatchesCrew({ ...row, role: row.role ?? "member" }), { path: ["crew"], message: "Crew is required only for director and orchestrator rows" }),
    ),
    crews: zod.array(zod.object({
      id: fleetCrewIdSchema,
      repositories: zod.array(zod.string().trim().min(1)).min(1)
        .refine((repositories) => new Set(repositories).size === repositories.length, "Repositories must be unique"),
    }).strict()).refine((crews) => new Set(crews.map((crew) => crew.id)).size === crews.length, "Crew ids must be unique").optional(),
    uplink: zod
      .object({
        bindHost: zod.string().min(1),
        port: zod.number().int().min(0).max(65535),
      })
      .strict()
      .optional(),
    // Where revocation memory is kept between runs. Absent means the documented default under the
    // state home, so an operator who never names it still gets a durable store rather than none.
    statePath: zod.string().min(1).optional(),
    laneCeilings: zod.record(zod.string().min(1), zod.number().int().min(0).max(Number.MAX_SAFE_INTEGER)).optional(),
    laneCapacityMode: zod.enum(["configured", "measured"]).optional(),
  })
  .strict()
  .superRefine((fleet, context) => {
    const crewIds = new Set(fleet.crews?.map((crew) => crew.id));
    for (const [index, row] of fleet.machines.entries()) {
      if (row.crew !== undefined && !crewIds.has(row.crew)) {
        context.addIssue({ code: "custom", path: ["machines", index, "crew"], message: "Crew must exist in the fleet" });
      }
    }
  })
  // Optional so a sidecar with only its own connector credential keeps working unchanged, and an
  // empty machines array stays distinguishable from an absent registry: it is an empty fleet.
  .optional();

/**
 * The review route's own pool: one provider, named clients, and limits that never draw on model
 * traffic. Absent means the relay serves no review route. Node ids have no defaults.
 */
const modelRelayReviewSchema = zod
  .object({
    providerNodeId: zod.string().min(1),
    clientNodeIds: zod.array(zod.string().min(1)).min(1).refine((ids) => new Set(ids).size === ids.length, "clientNodeIds must be unique"),
    idleTarget: zod.number().int().min(1).max(64).default(8),
    // Five machines x five reviewers = 25, plus model lists: 32 paired or pending; pool = 8 idle + 32; one machine, two reviews: 16.
    maxPoolSockets: zod.number().int().min(1).max(256).default(40),
    maxPairedStreams: zod.number().int().min(1).max(256).default(32),
    maxStreamsPerClient: zod.number().int().min(1).max(256).default(16),
    maxPendingHandshakes: zod.number().int().min(1).max(256).default(32),
  })
  .strict()
  .superRefine((review, context) => {
    if (review.maxPoolSockets < review.idleTarget + review.maxPairedStreams) {
      context.addIssue({ code: "custom", path: ["maxPoolSockets"], message: "maxPoolSockets must be at least idleTarget plus maxPairedStreams" });
    }
    if (review.maxPairedStreams < review.maxStreamsPerClient) {
      context.addIssue({ code: "custom", path: ["maxPairedStreams"], message: "maxPairedStreams must be at least maxStreamsPerClient" });
    }
  });

/**
 * The host's model relay (CAI-2409). Absent means the host runs no relay. The gateway machine is the
 * one node whose credential may hold idle pool sockets; every other admitted machine opens streams.
 */
const modelRelaySchema = zod
  .object({
    bindHost: zod.string().min(1),
    port: zod.number().int().min(1).max(65535),
    gatewayNodeId: zod.string().min(1),
    balancers: zod.array(zod.enum(MODEL_BALANCER_IDS)).min(1).refine((kinds) => new Set(kinds).size === kinds.length, "balancers must be unique").default([...DEFAULT_MODEL_BALANCER_IDS]),
    poolTarget: zod.number().int().min(1).max(64).default(4),
    maxPoolSockets: zod.number().int().min(1).max(256).default(16),
    maxStreamsPerMachine: zod.number().int().min(1).max(1024).default(32),
    maxStreams: zod.number().int().min(1).max(4096).default(128),
    review: modelRelayReviewSchema.optional(),
  })
  .strict()
  .superRefine((relay, context) => {
    if (relay.maxPoolSockets < relay.poolTarget) {
      context.addIssue({ code: "custom", path: ["maxPoolSockets"], message: "maxPoolSockets must be at least poolTarget" });
    }
    if (relay.maxStreams < relay.maxStreamsPerMachine) {
      context.addIssue({ code: "custom", path: ["maxStreams"], message: "maxStreams must be at least maxStreamsPerMachine" });
    }
  })
  .optional();

const accessVerifierConfigSchema = zod.object({
  teamDomain: zod.string().regex(ACCESS_TEAM_DOMAIN_PATTERN),
  audienceTag: zod.string().regex(ACCESS_AUDIENCE_TAG_PATTERN),
}).strict().optional();

const loopbackPortSchema = zod.number().int().min(1).max(65535);

const providerUsageSourceSchema = zod.discriminatedUnion("mode", [
  zod.strictObject({ mode: zod.literal("off") }),
  zod.strictObject({ mode: zod.literal("managed") }),
  zod.strictObject({
    mode: zod.literal("explicit"),
    nodeId: zod.string().refine(isGatewayKeyNodeId, "Must be a fleet node ID"),
  }),
]);

const providerUsageSourcesSchema = zod.partialRecord(zod.enum(DEFAULT_MODEL_BALANCER_IDS), providerUsageSourceSchema);

const usageCredentialPathSchema = zod.string().refine(
  isAbsoluteLocalFilePath,
  "Must be an absolute local file path",
);

const localProviderUsageSchema = zod.strictObject({
  claude: zod.strictObject({
    port: loopbackPortSchema,
    keyPath: usageCredentialPathSchema.optional(),
  }).optional(),
  codex: zod.strictObject({
    port: loopbackPortSchema,
    guestPasswordPath: usageCredentialPathSchema,
    /** A codex-lb dashboard user with the Operator role, for Settings. Its reader can create proxy API keys and write settings. */
    adminLoginPath: usageCredentialPathSchema.optional(),
  }).optional(),
});

const gatewayRelayUrlSchema = zod.url().refine((value) => {
  const url = URL.parse(value);
  return url !== null && (url.protocol === "wss:" || url.protocol === "ws:") && url.username === "" && url.password === ""
    && url.search === "" && url.hash === "";
}, "Must be a ws or wss URL without credentials or query");

const reviewGatewaySchema = zod.discriminatedUnion("role", [
  zod.strictObject({ role: zod.literal("provider"), relayUrl: gatewayRelayUrlSchema, adapterPort: loopbackPortSchema }),
  zod.strictObject({ role: zod.literal("client"), relayUrl: gatewayRelayUrlSchema, listenPort: loopbackPortSchema }),
]).optional();

/**
 * The one Docker endpoint the gateway's key admin and setup use, as `ssh://user@host[:port]`.
 * SSH carries the authentication; a tcp:// endpoint would give every local process root there.
 */
export const gatewayDockerEndpointSchema = zod.string().refine((value) => {
  const url = URL.parse(value);
  return url !== null && url.protocol === "ssh:" && /^[A-Za-z_][\w.-]*$/u.test(url.username) && url.password === ""
    && /^[A-Za-z0-9[]/u.test(url.hostname) && url.pathname === "" && url.search === "" && url.hash === "";
}, "Must be an ssh://user@host[:port] URL without a password, path or query");

/**
 * This machine's side of the model relay (CAI-2410). `client` listens on each balancer's port and
 * carries every connection to the relay; `gateway` keeps idle sockets at the relay and serves each
 * stream into the balancer on that port. Absent, the connector does neither and adds no route.
 */
const modelGatewaySchema = zod
  .object({
    mode: zod.enum(["client", "gateway"]),
    relayUrl: gatewayRelayUrlSchema,
    // A file holding this machine's gateway client key, never the key itself.
    clientKeyPath: zod.string().refine(isAbsolute, "Must be an absolute path"),
    claude: zod
      .object({
        port: loopbackPortSchema,
        caCertPath: zod.string().refine(isAbsolute, "Must be an absolute path"),
      })
      .strict().optional(),
    codex: zod.object({ port: loopbackPortSchema }).strict().optional(),
    gemini: zod.object({ port: loopbackPortSchema }).strict().optional(),
    dockerHost: gatewayDockerEndpointSchema.optional(),
  })
  .strict()
  .refine((gateway) => MODEL_BALANCER_IDS.some(kind => gateway[kind] !== undefined), "At least one balancer is required")
  .refine((gateway) => gateway.dockerHost === undefined || gateway.mode === "gateway", "Only the gateway machine names a Docker endpoint")
  .refine((gateway) => {
    const ports = MODEL_BALANCER_IDS.flatMap(kind => gateway[kind]?.port ?? []);
    return new Set(ports).size === ports.length;
  }, "Each balancer needs its own port")
  .optional();

const fleetDefaultsSchema = zod
  .object({
    path: zod.string().min(1),
  })
  .strict()
  .optional();

function isAbsoluteLocalFilePath(path: string): boolean {
  return !path.includes("\0") && (process.platform === "win32" ? /^[A-Za-z]:[\\/][^:]*$/u.test(path) : isAbsolute(path));
}

const appTlsPathSchema = zod.string().refine(isAbsoluteLocalFilePath, "Must be an absolute local file path");
const appListenerSchema = zod.strictObject({
  bindHost: zod.string().trim().min(1),
  port: zod.number().int().min(0).max(65535),
  certPath: appTlsPathSchema,
  keyPath: appTlsPathSchema,
}).optional();
export type AppListenerConfig = NonNullable<zod.output<typeof appListenerSchema>>;

export function isReviewHistoryDatabasePath(path: string): boolean {
  return isAbsoluteLocalFilePath(path);
}

/** Signed deliveries from outside senders reach a listener on the loopback address only; each sender's secret lives in a file. */
export const webhookSettingsSchema = zod.object({
  port: notificationSettingsSchema.shape.port,
  linear: zod.object({
    // The webhook gate requires a key of sidecar.linear.connections, whose schema owns the name's form.
    connectionId: zod.string(),
    organizationId: zod.uuid(),
    secretPath: zod.string().refine(isAbsolute, "Must be an absolute path"),
  }).strict().optional(),
}).strict();

function validateReviewJudges(judges: { subscriptionJudge?: { account?: string | undefined; organization?: string | undefined } | undefined;
  codexJudge?: unknown; claudeJudge?: unknown }, isDataHost: boolean,
  context: zod.RefinementCtx): void {
  const set = (["subscriptionJudge", "codexJudge", "claudeJudge"] as const).filter((key) => judges[key] !== undefined);
  for (const key of isDataHost ? set : []) {
    context.addIssue({ code: "custom", path: ["reviewHistory", key], message: "Subscription judging requires a separate executor" });
  }
  // The two gateway judges may be set together: each round takes the one with more room.
  if (judges.subscriptionJudge !== undefined && set.length > 1) {
    const rule = "reviewHistory.subscriptionJudge stands alone: remove it, or remove the other review judge settings";
    context.addIssue({ code: "custom", path: ["reviewHistory", "subscriptionJudge"], message: rule, params: { rule } });
  }
  if (judges.subscriptionJudge?.organization !== undefined && judges.subscriptionJudge.account === undefined) {
    const rule = "reviewHistory.subscriptionJudge.organization needs reviewHistory.subscriptionJudge.account";
    context.addIssue({ code: "custom", path: ["reviewHistory", "subscriptionJudge", "organization"], message: rule, params: { rule } });
  }
}

export const configSchemaForHome = (home?: string) => zod
  .object({
    notifications: zod.unknown().transform(readNotificationConfig).optional(),
    modelRelay: modelRelaySchema,
    /** Store the measured local task capacity at machine.capacity.maxConcurrentTasks. */
    machine: zod
      .object({
        capacity: zod
          .object({
            maxConcurrentTasks: zod.number().int().min(0),
          })
          .strict(),
      })
      .strict()
      .optional(),
    sidecar: zod
      .object({
        providerUsage: providerUsageSourcesSchema.optional(),
        resetNews: zod.boolean().optional(),
        resetPosts: zod.unknown().optional(),
        // "local" serves only http://localhost:<port> without a domain or tunnel; absent means "web-address".
        hostMode: zod.enum(HOST_INSTALL_MODES).optional(),
        localPersonCheckWithoutAuthenticator: zod.boolean().optional(),
        // Retired: accepted so an older config file still loads, and never read.
        laneAutoClose: zod.unknown().optional(),
        bindHost: zod.string().min(1),
        port: zod.number().int().min(0).max(65535),
        helloTimeoutMilliseconds: timerDelayMillisecondsSchema,
        allowedOrigins: zod.array(zod.string().url()).min(1),
        authToken: nullableSecretConfigValueSchema,
        // The list until the operator first changes it on the asks page; not read after that.
        directorCopyCrews: zod.array(zod.string()
          .refine((crew) => crew.trim().length > 0, { abort: true, params: { rule: "Crew name must not be empty" } })
          .refine((crew) => crew === crew.trim(), { abort: true, params: { rule: "Use one line without leading or trailing whitespace" } })
          .regex(new RegExp(askLabelField.pattern, "u"))).optional(),
        // Notices about ready tickets with nobody on them: only in the host's log until set to "send". Read at start.
        readyTicketNotices: zod.enum(["log", "send"]).optional(),
        // Below the larger of the two, a machine's disk counts as low.
        lowDisk: zod.object({
          freeGigabytes: zod.number().min(0).default(DEFAULT_LOW_DISK_LIMIT.freeGigabytes),
          freePercent: zod.number().min(0).max(100).default(DEFAULT_LOW_DISK_LIMIT.freePercent),
        }).strict().optional(),
        // An agent stopped on an API error is prompted to go on. Off unless true. Read at start.
        continueAfterApiError: zod.boolean().optional(),
        // Omitted on machines without a web build; HTTP then names the missing configuration.
        webBuildDirectory: zod.string().min(1).optional(),
        // Absent on a sidecar that is not behind Cloudflare Access, which verifies no assertion and
        // authenticates by token alone. The JWKS URL and the expected issuer both derive from
        // teamDomain, so the two cannot drift out of sync.
        access: accessVerifierConfigSchema.unwrap().extend({
          // Blank operator config must reach the sidecar's health check.
          operatorEmail: zod.union([operatorEmailSchema, zod.string().trim().length(0).transform(() => undefined)]).optional(),
        }).optional(),
        appAccess: accessVerifierConfigSchema,
        appListener: appListenerSchema,
        fleet: fleetRegistrySchema,
        fleetDefaults: fleetDefaultsSchema,
        githubActions: zod.object({
          repository: zod.string().regex(/^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/iu)
            .refine((repository) => !repository.endsWith("/.") && !repository.endsWith("/..")),
          token: secretConfigValueSchema.transform((value) => new SecretValue(value)),
          runnerToNode: zod.record(
            zod.string().regex(/^[1-9]\d*$/u).refine((id) => Number.isSafeInteger(Number(id))),
            zod.string().trim().min(1).nullable(),
          ),
        }).strict().optional(),
        // Each connection names the Linear driver by sitting in this section; its key lives in a file, never here.
        linear: zod.object({
          connections: zod.record(zod.string().trim().min(1).max(LINEAR_CONNECTION_NAME_MAX), zod.object({
            tokenPath: zod.string().refine(isAbsolute, "Must be an absolute path"),
            reviewStates: zod.record(zod.string().trim().min(1), zod.array(zod.string().trim().min(1))).default({}),
            pullRequestConnectionId: zod.string().trim().min(1).max(200),
            refreshIntervalSeconds: zod.number().int().min(60).max(Math.floor(MAXIMUM_TIMER_DELAY_MILLISECONDS / 1000)).default(3600),
            // The workspace segment of this connection's linear.app URLs; the form uses it to pick the connection.
            workspace: zod.string().regex(LINEAR_WORKSPACE_PATTERN, "Use the lowercase workspace name from linear.app URLs").optional(),
            mirror: linearMirrorSchema.optional(),
          }).strict()).superRefine((connections, context) => {
            const entries = Object.entries(connections);
            if (entries.length < 2) return;
            const seen = new Set<string>();
            for (const [connectionId, { workspace }] of entries) {
              if (workspace === undefined || seen.has(workspace)) {
                context.addIssue({ code: "custom", path: [connectionId, "workspace"], message: "With two or more connections, each needs its own workspace" });
              }
              if (workspace !== undefined) seen.add(workspace);
            }
          }),
        }).strict().optional(),
        // Read on its own by the sidecar's webhook gate (webhookSettingsSchema), so a bad block turns off only webhooks.
        webhooks: zod.unknown().optional(),
        uplink: zod
          .object({
            initialTransitAllowanceMs: zod.number().int().min(0)
              .default(DEFAULT_UPLINK_INITIAL_TRANSIT_ALLOWANCE_MS),
            maximumTransitAllowanceMs: zod.number().int().min(1)
              .default(DEFAULT_UPLINK_MAXIMUM_TRANSIT_ALLOWANCE_MS),
            minimumActionBudgetMs: zod.number().int().min(1)
              .default(DEFAULT_UPLINK_MINIMUM_ACTION_BUDGET_MS),
            lateReplyGraceMs: zod.number().int().min(1)
              .default(DEFAULT_UPLINK_LATE_REPLY_GRACE_MS),
            maxPendingActions: zod.number().int().min(1)
              .default(DEFAULT_UPLINK_MAX_PENDING_ACTIONS),
            maxObservationActions: zod.number().int().min(1)
              .default(DEFAULT_UPLINK_MAX_OBSERVATION_ACTIONS),
          })
          .strict()
          .superRefine((uplink, context) => {
            if (uplink.initialTransitAllowanceMs > uplink.maximumTransitAllowanceMs) {
              context.addIssue({
                code: "custom",
                path: ["maximumTransitAllowanceMs"],
                message: "maximumTransitAllowanceMs must be at least initialTransitAllowanceMs",
              });
            }
          })
          .default({
            initialTransitAllowanceMs: DEFAULT_UPLINK_INITIAL_TRANSIT_ALLOWANCE_MS,
            maximumTransitAllowanceMs: DEFAULT_UPLINK_MAXIMUM_TRANSIT_ALLOWANCE_MS,
            minimumActionBudgetMs: DEFAULT_UPLINK_MINIMUM_ACTION_BUDGET_MS,
            lateReplyGraceMs: DEFAULT_UPLINK_LATE_REPLY_GRACE_MS,
            maxPendingActions: DEFAULT_UPLINK_MAX_PENDING_ACTIONS,
            maxObservationActions: DEFAULT_UPLINK_MAX_OBSERVATION_ACTIONS,
          }),
        transcript: zod
          .object({
            // How long a pane's last-known session stays readable after its agent departs.
            departedSessionGraceMilliseconds: timerDelayMillisecondsSchema.default(
              DEFAULT_TRANSCRIPT_DEPARTED_SESSION_GRACE_MILLISECONDS,
            ),
          })
          .strict()
          .default({
            departedSessionGraceMilliseconds: DEFAULT_TRANSCRIPT_DEPARTED_SESSION_GRACE_MILLISECONDS,
          }),
      })
      .strict()
      .superRefine(({ hostMode, bindHost }, context) => {
        if (hostMode === "local") validateLocalLoopbackBind(bindHost, ["bindHost"], "sidecar.bindHost", context);
      })
      .refine(({ access, appAccess, hostMode }) => appAccess === undefined ||
        (hostMode !== "local" && access !== undefined && access.audienceTag !== appAccess.audienceTag),
      { path: ["appAccess"], message: "App Access requires a separate audience on an Access host" }),
    daemon: zod
      .object({
        baseUrl: zod.string().url(),
        stateFeedUrl: zod.string().url(),
        nodeId: zod.string().min(1),
        // The headless herdr session every Cairn agent on this machine runs in. Unset selects
        // herdr's default session; the daemon sockets must belong to whichever is selected.
        session: zod
          .string()
          .regex(HERDR_SESSION_NAME_PATTERN, "daemon.session must be a herdr session name")
          .refine(
            (session) => session !== HERDR_DEFAULT_SESSION_LABEL,
            "leave daemon.session unset to select herdr's default session",
          )
          .optional(),
      })
      .strict(),
    fleet: zod
      .object({
        dispatchRosterPath: zod.string().min(1).optional(),
        reviewResearchHostNodeId: zod.string().min(1).optional(),
      })
      .strict()
      .default({}),
    // Retired by CAI-3531 and never read; accepted so a config that still holds it loads on every path.
    researchReview: zod.unknown().optional(),
    lease: zod
      .object({
        ttlMilliseconds: timerDelayMillisecondsSchema,
        resumeWindowMilliseconds: timerDelayMillisecondsSchema
          .default(DEFAULT_LEASE_RESUME_WINDOW_MILLISECONDS),
      })
      .strict(),
    attach: zod
      .object({
        maxQueueBytes: zod.number().int().min(1),
        stalledSendTimeoutMilliseconds: timerDelayMillisecondsSchema,
        maxFrameRingBytes: zod.number().int().min(1),
        rebaselineTimeoutMilliseconds: timerDelayMillisecondsSchema,
      })
      .strict(),
    input: zod
      .object({
        daemonCallDeadlineMilliseconds: timerDelayMillisecondsSchema,
        recentReadDeadlineMilliseconds: timerDelayMillisecondsSchema.default(
          DEFAULT_RECENT_READ_DEADLINE_MILLISECONDS,
        ),
        maxReplyFrameBytes: zod.number().int().min(1),
        deliveryTimeoutMilliseconds: timerDelayMillisecondsSchema,
        pollIntervalMilliseconds: timerDelayMillisecondsSchema,
        observationLines: zod.number().int().min(1),
      })
      .strict(),
    spawn: zod
      .object({
        startTimeoutMilliseconds: timerDelayMillisecondsSchema,
        readinessTimeoutMilliseconds: timerDelayMillisecondsSchema,
        daemonCallTimeoutMilliseconds: timerDelayMillisecondsSchema,
      })
      .strict()
      .superRefine((spawn, context) => {
        if (spawn.readinessTimeoutMilliseconds > spawn.startTimeoutMilliseconds) {
          context.addIssue({
            code: "custom",
            message: "readinessTimeoutMilliseconds must not exceed startTimeoutMilliseconds",
            path: ["readinessTimeoutMilliseconds"],
          });
        }
      }),
    kill: zod
      .object({
        // How long a kill waits for the feed to confirm a departure before it reports that the
        // kill did not take. It bounds an observation, not a daemon call: the daemon's own
        // signal ladder is at most 750ms, so this is the feed's budget, not the close's.
        deadlineMilliseconds: timerDelayMillisecondsSchema,
        // The close RPC's own bound. Kept apart from the observation deadline above because they
        // measure different things, and borrowing the input path's number would label a kill's
        // daemon call as an input call.
        daemonCallTimeoutMilliseconds: timerDelayMillisecondsSchema,
        // The kill report (CAI-2039). The cap bounds how long the close waits for the capture;
        // the observation budget is each process-table read's own deadline; retention is how
        // long a report that could not confirm a departure keeps listening for one, and is the
        // departure deadline when unset.
        captureCapMilliseconds: timerDelayMillisecondsSchema.default(DEFAULT_KILL_CAPTURE_CAP_MILLISECONDS),
        observationBudgetMilliseconds: timerDelayMillisecondsSchema.default(
          DEFAULT_KILL_OBSERVATION_BUDGET_MILLISECONDS,
        ),
        reportRetentionMilliseconds: timerDelayMillisecondsSchema.optional(),
        maxCapturedProcesses: zod.number().int().min(1).max(MAX_PROCESS_OBSERVATION_PIDS)
          .default(DEFAULT_KILL_MAX_CAPTURED_PROCESSES),
      })
      .strict(),
    feed: zod
      .object({
        heartbeatSilenceMilliseconds: timerDelayMillisecondsSchema,
        heartbeatIntervalMilliseconds: timerDelayMillisecondsSchema,
        reconnectAttempts: zod.number().int().min(0).optional(),
      })
      .strict()
      .superRefine((feed, context) => {
        if (feed.heartbeatIntervalMilliseconds >= feed.heartbeatSilenceMilliseconds) {
          context.addIssue({
            code: "custom",
            message: "heartbeatIntervalMilliseconds must be less than heartbeatSilenceMilliseconds",
            path: ["heartbeatIntervalMilliseconds"],
          });
        }
      }),
    connector: zod
      .object({
        scheduledReviewRepository: scheduledReviewRepositorySchema.optional(),
        paths: zod
          .object({
            spawnRoot: zod.string().min(1).optional(),
            reviewRoundTokenDirectory: zod.string().refine(
              (path) => isAbsoluteLocalFilePath(path) && !path.split(/[\\/]/u).includes(".."),
              { message: "Must be an absolute path without parent segments", abort: true },
            ).refine(
              (path) => reviewRoundTokenDirectoryAllowed(path, home),
              { message: REVIEW_ROUND_TOKEN_DIRECTORY_RULE, params: { rule: REVIEW_ROUND_TOKEN_DIRECTORY_RULE } },
            ).optional(),
            // The single-writer lock the uplink acknowledgement's meaning rests on lives here, so
            // a connector with nowhere to put it must refuse to start rather than run unlocked.
            stateRoot: zod.string().min(1),
          })
          .strict(),
        supervisor: zod
          .discriminatedUnion("kind", [
            zod.object({
              kind: zod.literal("launchd"),
              label: zod.string().regex(/^[A-Za-z0-9_.-]+$/u),
            }).strict(),
            zod.object({
              kind: zod.literal("windows-task"),
              taskName: zod.string().regex(/^[A-Za-z0-9_.-]+$/u),
            }).strict(),
            zod.object({
              kind: zod.literal("systemd-user"),
              unitName: zod
                .string()
                .regex(SYSTEMD_USER_UNIT_NAME_PATTERN)
                .max(SYSTEMD_USER_UNIT_NAME_MAX_LENGTH)
                .refine((unitName) => !SYSTEMD_UNIT_TYPE_SUFFIX_PATTERN.test(unitName), "unitName must not carry a unit type suffix such as .service"),
            }).strict(),
          ])
          .nullable()
          .optional(),
        restartTimeoutMilliseconds: timerDelayMillisecondsSchema.default(
          DEFAULT_CONNECTOR_RESTART_TIMEOUT_MILLISECONDS,
        ),
        // Missing fields default to false for legacy configs; new installs write true unless --no-allow-bypass is given.
        allowBypass: zod.boolean().default(false),
        // Skills hidden from "lane" sessions unless the lane starts in a listed repository; absent or empty keeps all skills.
        laneHiddenSkills: zod
          .object({
            skills: zod
              .array(
                zod
                  .string()
                  .trim()
                  .min(1)
                  .refine(
                    isSafeLaneSkillName,
                    "Skill names cannot contain quotes or control characters",
                  ),
              )
              .default([]),
            keepInRepositories: zod.array(scheduledReviewRepositorySchema).default([]),
          })
          .strict()
          .optional(),
        // Written by an install to turn on starting agents again after a Herdr restart; absent is off.
        restartResume: zod
          .object({
            executable: zod.string().min(1),
            configPath: zod.string().min(1),
            installConfigDirectory: zod.string().min(1),
          })
          .strict()
          .optional(),
        uplink: zod
          .object({
            url: zod.string().url(),
            browserOrigin: zod.string().optional(),
            bindHost: zod.string().min(1),
            port: zod.number().int().min(0).max(65535),
            credentialPath: zod.string().min(1),
            helloTimeoutMilliseconds: timerDelayMillisecondsSchema,
            keepaliveIntervalMilliseconds: timerDelayMillisecondsSchema,
            keepaliveTimeoutMilliseconds: timerDelayMillisecondsSchema,
            reconnectInitialDelayMilliseconds: timerDelayMillisecondsSchema,
            reconnectMaxDelayMilliseconds: timerDelayMillisecondsSchema,
            maxBudgetMilliseconds: zod.number().int().min(1).default(
              DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS,
            ),
            maxOutstandingActions: zod.number().int().min(1).default(
              DEFAULT_CONNECTOR_UPLINK_MAX_OUTSTANDING_ACTIONS,
            ),
            maxObservationActions: zod.number().int().min(1).default(
              DEFAULT_CONNECTOR_UPLINK_MAX_OBSERVATION_ACTIONS,
            ),
            processTableMaxBufferBytes: zod.number().int().min(1).default(
              DEFAULT_CONNECTOR_PROCESS_TABLE_MAX_BUFFER_BYTES,
            ),
          })
          .strict()
          .superRefine((uplink, context) => {
            if (uplink.keepaliveTimeoutMilliseconds >= uplink.keepaliveIntervalMilliseconds) {
              context.addIssue({
                code: "custom",
                message:
                  "keepaliveTimeoutMilliseconds must be less than keepaliveIntervalMilliseconds",
                path: ["keepaliveTimeoutMilliseconds"],
              });
            }
            if (uplink.reconnectInitialDelayMilliseconds > uplink.reconnectMaxDelayMilliseconds) {
              context.addIssue({
                code: "custom",
                message:
                  "reconnectInitialDelayMilliseconds must not exceed reconnectMaxDelayMilliseconds",
                path: ["reconnectInitialDelayMilliseconds"],
              });
            }
          }),
        daemon: zod
          .object({
            clientSocketUrl: zod.string().url(),
            // The configured version selects the daemon wire layout.
            protocolVersion: zod.number().int().min(1),
            forkCommit: zod.string().min(7),
            helloTimeoutMilliseconds: timerDelayMillisecondsSchema,
            maxFrameBytes: zod.number().int().min(1),
          })
          .strict(),
        corpusApprovalAccess: accessVerifierConfigSchema,
        // The installed publisher bundle the connector runs per corpus write. Absent, the
        // connector does not offer corpus.write, so only the canonical machine configures it.
        corpusPublisher: zod
          .object({
            nodePath: zod.string().min(1),
            serverPath: zod.string().min(1),
          })
          .strict()
          .optional(),
        // The Cairn MCP host a codex lane runs as its cairn-corpus server. If absent, codex lanes are
        // refused at launch rather than started without it.
        corpusMcpHost: zod
          .object({
            nodePath: zod.string().min(1),
            serverPath: zod.string().min(1),
          })
          .strict()
          .optional(),
        // Older releases keep this retired key in shared configs.
        fileRead: zod.unknown().optional(),
        // Per-CLI launch routes: claude {label, settingsFile}, codex {label, modelProvider}. Typed
        // loosely so a misspelled key makes that route unusable at connector start instead of making
        // the whole file unreadable. Add it only once every binary on the machine that reads this
        // strict config (connector, sidecar, installer) runs a release that knows the key (CAI-2048).
        agentRoutes: zod.record(zod.string(), zod.record(zod.string(), zod.string())).optional(),
        // "machine" (also when absent) or "cairn". Any text, so a typing error refuses starts, not the whole file.
        githubForAgentsWithoutRepository: zod.string().optional(),
        modelGateway: modelGatewaySchema,
        // Beside modelGateway, not inside it: a reinstall can replace that whole block.
        reviewSeatsUsePool: zod.boolean().optional().describe(
          "Claude and Codex reviewers of pull requests and approach rounds use the gateway account pool for every repository on this machine."),
        reviewPanelSlots: zod.number().int().min(1).max(8).optional().describe(
          "How many review panels may run at once on this machine while no capacity measurement is valid. Without the key, 1."),
        // Retired with the Neon seat's own sign-in; kept so a config that still has it is read.
        reviewNeonSignInFolder: zod.unknown().optional(),
        yoAdapter: reviewGatewaySchema,
        reviewGateway: reviewGatewaySchema,
        providerUsage: localProviderUsageSchema.optional(),
        // Beside modelGateway for the same reason as reviewSeatsUsePool.
        codexGatewayImage: zod.string().regex(IMAGE_ID, "Use the full image ID: sha256: and 64 hex digits").optional().describe(
          "The image ID of the codex-lb build this gateway machine runs in place of Cairn's pin: the container's .Image from docker container inspect."),
        transcript: zod
          .object({
            // Absent, each reader uses its CLI's own home under the user's home directory.
            claudeHome: zod.string().min(1).optional(),
            codexHome: zod.string().min(1).optional(),
            geminiHome: zod.string().min(1).optional(),
            // The npm codex.cmd shim does not start without a shell on Windows, so a machine may
            // name the executable itself. Absent, the connector starts codex from its PATH.
            codexExecutablePath: zod.string().min(1).optional(),
            inlineClipBytes: zod
              .number()
              .int()
              .min(MIN_TRANSCRIPT_INLINE_CLIP_BYTES)
              .max(MAX_TRANSCRIPT_INLINE_CLIP_BYTES)
              .default(DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES),
            replyFrameBytes: zod
              .number()
              .int()
              .min(1)
              .max(MAX_TRANSCRIPT_REPLY_FRAME_BYTES)
              .default(MAX_TRANSCRIPT_REPLY_FRAME_BYTES),
            appServerIdleStopMilliseconds: timerDelayMillisecondsSchema.default(
              DEFAULT_CODEX_APP_SERVER_IDLE_STOP_MILLISECONDS,
            ),
          })
          .strict()
          .superRefine((transcript, context) => {
            if (transcript.replyFrameBytes <= transcript.inlineClipBytes) {
              context.addIssue({
                code: "custom",
                message: "replyFrameBytes must be greater than inlineClipBytes",
                path: ["replyFrameBytes"],
              });
            }
          })
          .default({
            inlineClipBytes: DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES,
            replyFrameBytes: MAX_TRANSCRIPT_REPLY_FRAME_BYTES,
            appServerIdleStopMilliseconds: DEFAULT_CODEX_APP_SERVER_IDLE_STOP_MILLISECONDS,
          }),
        session: zod
          .object({
            defaultGeometryWidth: zod.number().int().min(1).max(65535),
            defaultGeometryHeight: zod.number().int().min(1).max(65535),
            maxPendingFrames: zod.number().int().min(1),
            maxPendingBytes: zod.number().int().min(1),
            reobserveBudget: zod.number().int().min(1),
            reobserveWindowMilliseconds: timerDelayMillisecondsSchema,
            baselineTimeoutMilliseconds: timerDelayMillisecondsSchema,
          })
          .strict(),
      })
      .strict()
      .refine(({ reviewGateway, yoAdapter }) => reviewGateway === undefined || yoAdapter === undefined, {
        path: ["yoAdapter"],
        message: "Set only connector.yoAdapter when both adapter keys are present",
      })
      .transform(({ reviewGateway, ...connector }) =>
        reviewGateway === undefined ? connector : { ...connector, yoAdapter: reviewGateway },
      )
      // Optional because a sidecar serving only its own machine's daemon runs no connector leg.
      // Absence is refused by the connector at startup, never defaulted into a working-looking leg.
      .optional(),
    question: zod
      .object({
        // The feed and the answer handler hash the same visible rows, so the count is one setting
        // rather than a constant each side owns.
        paneReadLines: zod.number().int().min(1).default(DEFAULT_PANE_READ_LINES),
      })
      .strict()
      // Both defaults are needed: zod returns an object default unparsed, so the object default
      // carries the value and the field default covers a section written out but left empty.
      .default({ paneReadLines: DEFAULT_PANE_READ_LINES }),
    corpus: zod
      .object({
        authoringRoot: zod.string().trim().min(1).optional(),
        protectedPrefixes: zod.array(zod.string().refine(isCorpusSectionPrefix, "Use a relative POSIX corpus prefix")).optional(),
        databasePath: zod.string().trim().min(1).optional(),
        freshnessWindowMilliseconds: timerDelayMillisecondsSchema.default(
          DEFAULT_CORPUS_FRESHNESS_WINDOW_MILLISECONDS,
        ),
        // The node whose connector runs the publisher. Absent, the sidecar answers corpus.write
        // not-implemented rather than guessing a machine to write on.
        canonicalNodeId: zod.string().min(1).optional(),
        writeTimeoutMilliseconds: timerDelayMillisecondsSchema.default(
          DEFAULT_CORPUS_WRITE_TIMEOUT_MILLISECONDS,
        ),
      })
      .strict()
      .default({
        freshnessWindowMilliseconds: DEFAULT_CORPUS_FRESHNESS_WINDOW_MILLISECONDS,
        writeTimeoutMilliseconds: DEFAULT_CORPUS_WRITE_TIMEOUT_MILLISECONDS,
      }),
    reviewHistory: zod.strictObject({
      dataHostNodeId: zod.string().refine(isGatewayKeyNodeId, "Must be a fleet node ID"),
      // Older releases keep this retired key in shared configs.
      seatWorkerNodeId: zod.unknown().optional(),
      databasePath: zod.string().refine(isReviewHistoryDatabasePath, "Must be an absolute local path").optional(),
      serveOnDataHost: zod.boolean().optional(),
      judgeWrites: zod.boolean().optional(),
      /** Companies that must have read every file for a review to count; none by default. */
      requiredCompanies: zod.array(zod.enum(REVIEW_COMPANIES)).optional(),
      /** Lets the risk level pick the panel of `--panel auto`; read on the data host, off when absent. */
      riskPicksPanel: zod.boolean().optional(),
      subscriptionJudge: zod.strictObject({
        command: zod.string().refine(isAbsoluteLocalFilePath),
        fingerprint: zod.string().regex(/^[0-9a-f]{64}$/u).optional(),
        profile: zod.string().refine(isAbsoluteLocalFilePath),
        registryPath: zod.string().refine(isAbsoluteLocalFilePath),
        account: zod.string().trim().toLowerCase().pipe(zod.email()).optional(),
        organization: zod.string().trim().toLowerCase().pipe(zod.uuid()).optional(),
      }).optional(),
      codexJudge: zod.strictObject({
        command: zod.string().refine(isAbsoluteLocalFilePath),
        registryPath: zod.string().refine(isAbsoluteLocalFilePath),
      }).optional(),
      claudeJudge: zod.strictObject({
        command: zod.string().refine(isAbsoluteLocalFilePath),
        registryPath: zod.string().refine(isAbsoluteLocalFilePath),
      }).optional(),
    }).optional(),
    paths: zod
      .object({
        sessionRoot: zod.string().min(1),
        corpusRoot: zod.string().min(1),
        spawnRoot: zod.string().min(1).optional(),
      })
      .strict(),
    tunnel: zod
      .object({
        name: zod.string().min(1),
        browserHostname: zod.string().min(1).optional(),
        uplinkHostname: zod.string().min(1).optional(),
        relayHostname: zod.string().min(1).optional(),
        webhookHostname: zod.string().min(1).optional(),
        id: zod.string().uuid().optional(),
        credentialsFile: zod.string().refine(isAbsolute, "Must be an absolute path").optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((config, context) => {
    validateGatewayPorts(config.connector, context);
    validateLocalUsageGateway(config, context);
    validateLocalHostMode(config, context);
    const reviewHistory = config.reviewHistory;
    if (reviewHistory !== undefined) {
      if (!isGatewayKeyNodeId(config.daemon.nodeId)) {
        context.addIssue({ code: "custom", path: ["daemon", "nodeId"], message: "Review history requires a fleet node ID" });
      }
      const isDataHost = reviewHistory.dataHostNodeId === config.daemon.nodeId;
      validateReviewJudges(reviewHistory, isDataHost, context);
      if (reviewHistory.judgeWrites === true && (!isDataHost || reviewHistory.serveOnDataHost !== true)) {
        context.addIssue({ code: "custom", path: ["reviewHistory", "judgeWrites"], message: "Judge writes require the selected review data host" });
      }
      if (isDataHost !== (reviewHistory.databasePath !== undefined)) {
        context.addIssue({
          code: "custom",
          path: ["reviewHistory", "databasePath"],
          message: isDataHost ? "Required on the review data host" : "Only the review data host may set this path",
        });
      }
    }
    const stateFeedMismatch = herdrSessionSocketMismatch(
      config.daemon.session,
      "daemon.stateFeedUrl",
      config.daemon.stateFeedUrl,
    );
    if (stateFeedMismatch !== undefined) {
      context.addIssue({ code: "custom", message: stateFeedMismatch, path: ["daemon", "stateFeedUrl"] });
    }
    if (config.connector !== undefined) {
      const clientSocketMismatch = herdrSessionSocketMismatch(
        config.daemon.session,
        "connector.daemon.clientSocketUrl",
        config.connector.daemon.clientSocketUrl,
      );
      if (clientSocketMismatch !== undefined) {
        context.addIssue({
          code: "custom",
          message: clientSocketMismatch,
          path: ["connector", "daemon", "clientSocketUrl"],
        });
      }
    }
    const connector = config.connector;
    const machineSpawnRoot = config.paths.spawnRoot;
    if (
      connector === undefined
      || connector.paths.spawnRoot !== undefined
      || machineSpawnRoot === undefined
    ) {
      return;
    }
    // One machine config serves both processes, so the connector inherits the local spawn root.
    connector.paths.spawnRoot = machineSpawnRoot;
  });

export const configSchema = configSchemaForHome();

function validateLocalLoopbackBind(value: string | undefined, path: readonly string[], field: string, context: zod.RefinementCtx): void {
  if (value === undefined || isLoopbackBind(value)) return;
  const rule = `sidecar.hostMode "local" requires a loopback ${field} (${value})`;
  context.addIssue({ code: "custom", path: [...path], message: rule, params: { rule } });
}

function validateLocalHostMode(config: CairnConfig, context: zod.RefinementCtx): void {
  if (config.sidecar.hostMode !== "local") return;
  const bindHosts = [
    [["sidecar", "fleet", "uplink", "bindHost"], config.sidecar.fleet?.uplink?.bindHost],
    [["connector", "uplink", "bindHost"], config.connector?.uplink.bindHost],
  ] as const;
  for (const [path, value] of bindHosts) {
    validateLocalLoopbackBind(value, path, path.join("."), context);
  }
  const hostnames = [
    ["tunnel", "browserHostname", config.tunnel.browserHostname],
    ["tunnel", "uplinkHostname", config.tunnel.uplinkHostname],
    ["tunnel", "relayHostname", config.tunnel.relayHostname],
    ["tunnel", "webhookHostname", config.tunnel.webhookHostname],
  ] as const;
  for (const [section, key, value] of hostnames) {
    if (value === undefined) continue;
    const rule = `sidecar.hostMode "local" cannot be combined with ${section}.${key} (${value})`;
    context.addIssue({ code: "custom", path: [section, key], message: rule, params: { rule } });
  }
  const fields = [
    ["tunnel", "id", config.tunnel.id],
    ["tunnel", "credentialsFile", config.tunnel.credentialsFile],
    ["sidecar", "access", config.sidecar.access],
  ] as const;
  for (const [section, key, value] of fields) {
    if (value === undefined) continue;
    const rule = `sidecar.hostMode "local" cannot be combined with ${section}.${key}`;
    context.addIssue({ code: "custom", path: [section, key], message: rule, params: { rule } });
  }
}

function validateGatewayPorts(connector: CairnConfig["connector"], context: zod.RefinementCtx): void {
  const review = connector?.yoAdapter;
  if (review === undefined) return;
  const [portKey, port] = review.role === "provider" ? ["adapterPort", review.adapterPort] : ["listenPort", review.listenPort];
  const model = connector?.modelGateway;
  if (MODEL_BALANCER_IDS.some(balancer => port === model?.[balancer]?.port)) {
    context.addIssue({
      code: "custom", path: ["connector", "yoAdapter", portKey], message: "The yo adapter and model gateway need separate ports",
    });
  }
}

function validateLocalUsageGateway(
  { connector }: CairnConfig,
  context: zod.RefinementCtx,
): void {
  const gateway = connector?.modelGateway;
  const usage = connector?.providerUsage;
  if (usage === undefined) return;
  const review = connector?.yoAdapter;

  const claude = usage.claude;
  const codex = usage.codex;
  if (codex !== undefined && (codex.port === claude?.port || codex.port === getLocalProviderUsage({ connector }).claude?.port)) {
    context.addIssue({
      code: "custom", path: ["connector", "providerUsage", "codex", "port"], message: "Each usage reader needs its own port",
    });
  }
  if (gateway !== undefined && claude?.keyPath !== undefined && relative(gateway.clientKeyPath, claude.keyPath) === ""
    && (gateway.mode !== "gateway" || claude.port !== gateway.claude?.port)) {
    context.addIssue({
      code: "custom",
      path: ["connector", "providerUsage", "claude", "keyPath"],
      message: "The gateway client key may only be used on the managed Claude port",
    });
  }
  const relayPorts = gateway?.mode === "client" ? MODEL_BALANCER_IDS.map((provider) => gateway[provider]?.port) : [];
  for (const provider of DEFAULT_MODEL_BALANCER_IDS) {
    const reader = usage[provider];
    if (reader === undefined) continue;
    if (review?.role === "client" && reader.port === review.listenPort) {
      context.addIssue({
        code: "custom",
        path: ["connector", "yoAdapter", "listenPort"],
        message: "The yo adapter port must differ from local dashboard ports",
      });
    }
    if (relayPorts.includes(reader.port)) {
      context.addIssue({
        code: "custom",
        path: ["connector", "providerUsage", provider, "port"],
        message: "Must be a native dashboard port separate from model relay client ports",
      });
    }
  }
}

type ProviderUsageBalancer = (typeof DEFAULT_MODEL_BALANCER_IDS)[number];
type ProviderUsageSourceConfig = Readonly<{
  sidecar: Pick<CairnConfig["sidecar"], "providerUsage">;
  modelRelay?: Readonly<{ gatewayNodeId: string; balancers: readonly ModelBalancerId[] }> | undefined;
}>;

export function getProviderUsageSource(
  { sidecar, modelRelay }: ProviderUsageSourceConfig,
  provider: ProviderUsageBalancer,
): Readonly<{ nodeId: string; mode: "managed" | "explicit" }> | undefined {
  const source = sidecar.providerUsage?.[provider];
  if (source?.mode === "off") return undefined;

  // Managed Claude lanes share the gateway pool even if an older source still names a member.
  if (modelRelay?.balancers.includes(provider) && (provider === "claude" || source?.mode === "managed")) {
    return { nodeId: modelRelay.gatewayNodeId, mode: "managed" };
  }
  return source?.mode === "explicit" ? source : undefined;
}

export function getProviderUsageSourceNodeId(
  config: ProviderUsageSourceConfig,
  provider: ProviderUsageBalancer,
): string | undefined {
  return getProviderUsageSource(config, provider)?.nodeId;
}

export type LocalProviderUsage = zod.output<typeof localProviderUsageSchema>;

export function getLocalProviderUsage({ connector }: Pick<CairnConfig, "connector">): LocalProviderUsage {
  const usage = connector?.providerUsage;
  const gateway = connector?.modelGateway;
  if (gateway?.mode !== "gateway" || gateway.claude === undefined) return usage ?? {};

  const { port } = gateway.claude;
  const configuredKey = usage?.claude?.port === port ? usage.claude.keyPath : undefined;
  return { ...usage, claude: { port, keyPath: configuredKey ?? gateway.clientKeyPath } };
}

export const identityBearingConfigPaths = [
  "notifications.hostNodeId",
  "notifications.bindHost",
  "notifications.port",
  "notifications.ntfy.serverUrl",
  "notifications.ntfy.topic",
  "notifications.ntfy.token",
  "notifications.sources.email",
  "notifications.sources.slack",
  "notifications.sources.discord",
  "notifications.stateDirectory",
  "sidecar.bindHost",
  "sidecar.port",
  "sidecar.allowedOrigins",
  "sidecar.authToken",
  "sidecar.access.teamDomain",
  "sidecar.access.audienceTag",
  "sidecar.access.operatorEmail",
  "sidecar.appAccess.teamDomain",
  "sidecar.appAccess.audienceTag",
  "sidecar.appListener.bindHost",
  "sidecar.appListener.port",
  "sidecar.appListener.certPath",
  "sidecar.appListener.keyPath",
  "sidecar.fleet.machines",
  "sidecar.fleetDefaults.path",
  "sidecar.githubActions.repository",
  "sidecar.githubActions.token",
  "sidecar.githubActions.runnerToNode",
  "daemon.baseUrl",
  "daemon.stateFeedUrl",
  "daemon.nodeId",
  "paths.sessionRoot",
  "paths.corpusRoot",
  "paths.spawnRoot",
  "corpus.canonicalNodeId",
  "corpus.authoringRoot",
  "corpus.databasePath",
  "reviewHistory.dataHostNodeId",
  "reviewHistory.databasePath",
  "tunnel.name",
  "fleet.reviewResearchHostNodeId",
  "tunnel.browserHostname",
  "tunnel.uplinkHostname",
  "tunnel.relayHostname",
  "modelRelay.bindHost",
  "modelRelay.port",
  "modelRelay.gatewayNodeId",
  "modelRelay.review.providerNodeId",
  "modelRelay.review.clientNodeIds",
  "tunnel.id",
  "tunnel.credentialsFile",
  "connector.uplink.url",
  "connector.uplink.bindHost",
  "connector.uplink.port",
  "connector.uplink.credentialPath",
  "connector.paths.spawnRoot",
  "connector.paths.reviewRoundTokenDirectory",
  "connector.paths.stateRoot",
  "connector.supervisor.label",
  "connector.supervisor.taskName",
  "connector.supervisor.unitName",
  "connector.daemon.clientSocketUrl",
  "connector.daemon.forkCommit",
  "connector.corpusApprovalAccess.teamDomain",
  "connector.corpusApprovalAccess.audienceTag",
  "connector.corpusPublisher.nodePath",
  "connector.corpusPublisher.serverPath",
  "connector.corpusMcpHost.nodePath",
  "connector.corpusMcpHost.serverPath",
  "connector.transcript.claudeHome",
  "connector.transcript.codexHome",
  "connector.transcript.geminiHome",
  "connector.transcript.codexExecutablePath",
  "connector.modelGateway.relayUrl",
  "connector.modelGateway.clientKeyPath",
  "connector.modelGateway.claude.port",
  "connector.modelGateway.claude.caCertPath",
  "connector.modelGateway.codex.port",
  "connector.modelGateway.gemini.port",
  "connector.yoAdapter.relayUrl",
  "connector.yoAdapter.adapterPort",
  "connector.yoAdapter.listenPort",
] as const;

export const externalizedConfigPaths = [
  ...identityBearingConfigPaths,
  "sidecar.providerUsage.claude.nodeId",
  "sidecar.providerUsage.codex.nodeId",
  "connector.providerUsage.claude.port",
  "connector.providerUsage.claude.keyPath",
  "connector.providerUsage.codex.port",
  "connector.providerUsage.codex.guestPasswordPath",
  "connector.providerUsage.codex.adminLoginPath",
  "notifications.keywords",
  "sidecar.webBuildDirectory",
  "connector.uplink.keepaliveIntervalMilliseconds",
  "connector.uplink.keepaliveTimeoutMilliseconds",
  "connector.uplink.maxBudgetMilliseconds",
  "connector.uplink.maxOutstandingActions",
  "connector.restartTimeoutMilliseconds",
  "fleet.dispatchRosterPath",
  "daemon.session",
  "connector.transcript.inlineClipBytes",
  "connector.transcript.replyFrameBytes",
  "connector.transcript.appServerIdleStopMilliseconds",
  "sidecar.transcript.departedSessionGraceMilliseconds",
] as const;

export type CairnConfig = zod.output<typeof configSchema>;
export type CairnConfigInput = zod.input<typeof configSchema>;

const rowReference = { owner: githubOwnerSchema };

export const githubAccessChangeSchema = zod.discriminatedUnion("operation", [
  zod.object({ operation: zod.literal("add"), ...rowReference, token: githubTokenSchema }).strict(),
  zod.object({ operation: zod.literal("replace"), ...rowReference, token: githubTokenSchema }).strict(),
  zod.object({ operation: zod.literal("remove"), ...rowReference }).strict(),
]) satisfies zod.ZodType<GitHubAccessChange>;

export const githubAccessVaultSchema = zod.array(githubAccessRowSchema.extend({ generation: zod.string().uuid(), token: githubTokenSchema })).max(200)
  .refine(rows => new Set(rows.map(row => row.owner)).size === rows.length);
export type GitHubAccessVaultRows = zod.infer<typeof githubAccessVaultSchema>;
