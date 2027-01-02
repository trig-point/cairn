import type { ModelBalancerId } from "../model-balancer-ids.ts";
import { GEMINI_HELIUM_MODELS } from "../agent-effort.ts";

/**
 * Gateway client keys (CAI-2412): each fleet machine holds a key that both balancers on the gateway
 * machine accept. A key's identity is its fingerprint, the lowercase hex SHA-256 of its value, and
 * Cairn names it `cairn-<nodeId>-<first 12 hex of the fingerprint>`, so a name certifies the key it
 * labels. The gateway machine's connector mints a key, the sidecar carries it once in memory, and
 * the machine's connector stores it.
 */
/** Named data volumes used by the default gateway install plan. */
export const MODEL_GATEWAY_VOLUME_NAMES: Readonly<Record<ModelBalancerId, string>> = Object.freeze({
  claude: "teamclaude-data",
  codex: "codex-lb-data",
  gemini: "cliproxyapi-data",
});
/** Container names reserved for each model gateway balancer. */
export const MODEL_GATEWAY_CONTAINER_NAMES = { claude: "teamclaude", codex: "codex-lb", gemini: "cliproxyapi" } as const;

type GatewayImage = Readonly<{ reference: string; repoDigest: string }>;
export type UpdatableGatewayKind = "claude" | "gemini";

export const gatewayName = (kind: ModelBalancerId): string => kind === "claude" ? "TeamClaude" : MODEL_GATEWAY_CONTAINER_NAMES[kind];

const GATEWAY_MOVE_STEPS = ["draining", "stopping", "renaming", "creating", "starting", "accepted", "returning"] as const;

export type GatewayMoveAccount = Readonly<{ name: string; state: string; disabled: boolean }>;

/** A gateway being replaced. An account's name can be an address, so only its SHA-256 is saved. */
export type GatewayMove = Readonly<{
  /** Absent means TeamClaude; only "gemini" is written for the second kind. */
  kind?: Exclude<UpdatableGatewayKind, "claude">;
  step: (typeof GATEWAY_MOVE_STEPS)[number];
  oldId: string;
  oldImage: string;
  oldDigest: string;
  newId?: string;
  newImage: string;
  newDigest: string;
  accounts: readonly GatewayMoveAccount[];
  /** The old server refused a wrong key, so the one kept must too. */
  keyRequired: boolean;
}>;

export function gatewayMoveKind(move: Pick<GatewayMove, "kind">): UpdatableGatewayKind {
  return move.kind ?? "claude";
}

/** Text and continuation command for an unfinished update of the saved kind. */
export function gatewayMoveOpen(move: Pick<GatewayMove, "kind"> | UpdatableGatewayKind): Readonly<{ command: string; message: string }> {
  const kind = typeof move === "string" ? move : gatewayMoveKind(move);
  const command = kind === "claude" ? "cairn model-gateway update" : `cairn model-gateway update ${kind}`;
  return { command, message: `A ${gatewayName(kind)} update is not finished. Run: ${command}` };
}

/** The move until its new container is accepted; until then nothing else may touch that gateway. */
export function openGatewayMove(gateway: Readonly<{ move?: GatewayMove }> | undefined): GatewayMove | undefined {
  return gateway?.move?.step === "accepted" ? undefined : gateway?.move;
}

export function validGatewayMove(move: unknown): move is GatewayMove {
  if (!moveRecord(move) || (move.kind !== undefined && move.kind !== "gemini") || !GATEWAY_MOVE_STEPS.some((step) => step === move.step)) return false;
  const ids = [move.oldId, ...(move.newId === undefined ? [] : [move.newId])];
  return ids.every((id) => typeof id === "string" && validContainerId(id))
    && [move.oldImage, move.oldDigest, move.newImage, move.newDigest].every((image) => typeof image === "string" && validImage(image))
    && typeof move.keyRequired === "boolean" && Array.isArray(move.accounts) && move.accounts.every((account: unknown) => moveRecord(account)
      && typeof account.name === "string" && /^[0-9a-f]{64}$/u.test(account.name) && typeof account.state === "string" && typeof account.disabled === "boolean");
}

export function validImage(value: string): boolean {
  return value.length > 0 && value.length <= 256 && !/\s/u.test(value)
    && ![...value].some((character) => character.charCodeAt(0) < 32);
}

export function validContainerId(value: string): boolean {
  return /^[a-f0-9]{64}$/u.test(value);
}

function moveRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function gatewayUpdateBlocks(gateway: Readonly<{ move?: GatewayMove }> | undefined, kind: UpdatableGatewayKind): boolean {
  const move = openGatewayMove(gateway);
  return move !== undefined && gatewayMoveKind(move) === kind;
}

/** A pin an earlier release named; `keys` says whether Cairn may still work on machines' client keys there, not on the owner's Gemini keys. */
export type EarlierGatewayPin = GatewayImage & Readonly<{ keys: boolean }>;

/** Registry tags and manifest digests for the model gateway balancers. A release that changes a pin moves the old one to `earlier`. */
export const MODEL_GATEWAY_IMAGES: Readonly<Record<ModelBalancerId, GatewayImage & Readonly<{ earlier: readonly EarlierGatewayPin[] }>>> = {
  claude: {
    reference: "ghcr.io/karpeleslab/teamclaude:1.1.37",
    repoDigest: "ghcr.io/karpeleslab/teamclaude@sha256:af72ebffea5b452614e43a5e09d4c882f3a4669eac7b46e71a4e9bd9a184adf1",
    earlier: [{ reference: "ghcr.io/karpeleslab/teamclaude:1.1.32", repoDigest: "ghcr.io/karpeleslab/teamclaude@sha256:9d25c4a069d5f8828796023949c5782e823dc04b1ebda368067fabab3fc2702b", keys: true }],
  },
  codex: {
    reference: "ghcr.io/soju06/codex-lb:1.25.0-beta.9",
    repoDigest: "ghcr.io/soju06/codex-lb@sha256:093344377e618acab906a36a4ed23d23e4b2f0fd2882e38df545b170d4278832",
    earlier: [],
  },
  gemini: {
    reference: "eceasy/cli-proxy-api:v8.1.23",
    repoDigest: "eceasy/cli-proxy-api@sha256:e62a131cd2921c90d8fee43d75a7100ae3256446fe1ab38b54e0591159fe0cff",
    earlier: [],
  },
};

/**
 * How many seconds each balancer may take to close its data after a stop. codex-lb waits up to 55 seconds for open
 * requests; the rest is margin. Every wait for a gateway to stop is worked out from this table.
 */
export const MODEL_GATEWAY_STOP_SECONDS: Readonly<Record<ModelBalancerId, number>> = { claude: 30, codex: 75, gemini: 40 };

/**
 * The pin, current or earlier, that a reported or recorded image names. Docker records a run of a pin by tag, repo@digest or
 * tag@digest. A local tag can point anywhere, so a caller that reads a live container also checks the pin's digest.
 */
export function findGatewayPin(kind: ModelBalancerId, image: unknown): EarlierGatewayPin | undefined {
  const { earlier, ...current } = MODEL_GATEWAY_IMAGES[kind];
  return [{ ...current, keys: true }, ...earlier].find(({ reference, repoDigest }) =>
    [reference, repoDigest, `${reference}${repoDigest.slice(repoDigest.indexOf("@"))}`].some((form) => form === image));
}

/** What Docker reported about a balancer's container and its image. */
export type ReportedGatewayImage = Readonly<{ reference: unknown; imageId: unknown; repoDigests: readonly unknown[] }>;

/** Whether Cairn may work on a balancer's keys: it runs the image its owner named by ID, or a pin still allowed for keys. */
export function isAcceptedGatewayImage(kind: ModelBalancerId, reported: ReportedGatewayImage, namedImageId?: string): boolean {
  if (namedImageId !== undefined && reported.imageId === namedImageId) return true;
  const pin = findGatewayPin(kind, reported.reference);
  return pin !== undefined && pin.keys && reported.repoDigests.includes(pin.repoDigest);
}

/** Models the Gemini gateway serves. The member listener refuses any other, and each upstream key is written with all of them. */
export const GEMINI_GATEWAY_MODELS = [
  "gemini-4-neon", "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh",
  "gemini-3.1-flash-lite-preview", "gemini-4-hydrogen", "gemini-3.8-flash", ...GEMINI_HELIUM_MODELS,
  "gemini-3.1-flash-lite",
] as const;

const NODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const GATEWAY_KEY_PATTERN = /^[\x21-\x7e]{16,1024}$/u;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/u;
// The fingerprint part is always the last 12 hex, so a node id that itself ends in hex still parses.
const MANAGED_NAME_PATTERN = /^cairn-([A-Za-z0-9][A-Za-z0-9._-]{0,63})-([0-9a-f]{12})$/u;
const NAME_FINGERPRINT_LENGTH = 12;

/**
 * The TeamClaude entry Cairn keeps when the proxy has no shared key, so removing the last client key
 * never opens it. The double dash means it can never parse as a machine's key name.
 */
export const GATEWAY_KEY_PLACEHOLDER_PREFIX = "cairn--placeholder-";

export function isGatewayKeyNodeId(value: string): boolean {
  return NODE_ID_PATTERN.test(value);
}

export function isGatewayKey(value: string): boolean {
  return GATEWAY_KEY_PATTERN.test(value);
}

export function isGatewayKeyFingerprint(value: unknown): value is string {
  return typeof value === "string" && FINGERPRINT_PATTERN.test(value);
}

export function gatewayKeyName(nodeId: string, fingerprint: string): string {
  if (!isGatewayKeyNodeId(nodeId) || !isGatewayKeyFingerprint(fingerprint)) {
    throw new RangeError("not a valid node id and fingerprint for a gateway key name");
  }
  return `cairn-${nodeId}-${fingerprint.slice(0, NAME_FINGERPRINT_LENGTH)}`;
}

/**
 * The machine a key belongs to, when its name certifies the key's own fingerprint; undefined for
 * every other name, including `cairn-<node>-<hex>` names whose hex does not match the key.
 */
export function managedGatewayKeyOwner(name: string, fingerprint: string): string | undefined {
  const match = MANAGED_NAME_PATTERN.exec(name);
  return match !== null && isGatewayKeyFingerprint(fingerprint) && match[2] === fingerprint.slice(0, NAME_FINGERPRINT_LENGTH) ? match[1] : undefined;
}

/**
 * What a connector's hello and heartbeat say about its key file; no key travels in either. The
 * fingerprint is of the file as read at send time. Running agents may still hold older keys,
 * including keys replaced between reports; a report never authorizes their deletion.
 */
export type GatewayKeyReport =
  | Readonly<{ state: "present"; fingerprint: string }>
  | Readonly<{ state: "missing" | "unsafe" }>;

export const GATEWAY_KEY_REFUSAL_CODES = [
  // The connector is not the gateway machine, or serves no balancer.
  "not-gateway",
  // A balancer container is missing or stopped, runs an image Cairn does not accept, or its internals moved.
  "gateway-container-mismatch",
  // Docker or a balancer could not be reached, so nothing was confirmed.
  "gateway-container-unreachable",
  // A balancer did not accept the new key within the time budget.
  "gateway-key-not-accepted",
  // A reconcile named no machines, or not the gateway machine itself.
  "gateway-reconcile-refused",
  // The key file could not be written and read back owner-only.
  "gateway-key-unwritable",
  // A balancer already holds the new key's name under another key, so the issue added nothing.
  "gateway-key-name-taken",
  "gateway-update-open",
] as const;

export type GatewayKeyIssueActionPayload = Readonly<{ nodeId: string; inUseFingerprint?: string; only?: "gemini" }>;
export type GatewayKeyIssueActionResult = Readonly<{ key: string }>;
export type GatewayKeyStoreActionPayload = Readonly<{ key: string }>;
/** The fingerprint of the key file as read back after the write. */
export type GatewayKeyStoreActionResult = Readonly<{ stored: true; fingerprint: string }>;
/** The admitted machines; every Cairn key of any other machine is deleted, and none of theirs.
 * A retained gateway requires generation to be present and at least 1.
 */
export type GatewayKeysReconcileActionPayload = Readonly<{ admitted: readonly string[]; generation?: number }>;
type GatewayListedKey = Readonly<{ nodeId: string; fingerprint: string; accepted: boolean }>;
export type GatewayKeyRemoval = Readonly<{
  nodeId: string; fingerprint: string;
  // Left out when nobody looked: false means the key was seen there, or still accepted.
  storeAbsent?: boolean; liveRejected?: boolean;
  reason?: "unavailable" | "key-present" | "key-accepted" | "probe-unknown" | "raw-key-unavailable" | "fingerprint-reappeared";
}>;
type GatewayCleanupDetails = Readonly<{
  cleanup?: readonly GatewayKeyRemoval[];
  failure?: "container-unreachable" | "container-mismatch" | "store-unreadable" | "delete-unconfirmed";
}>;
/** An unavailable listing carries failure and unchecked cleanup targets, never a confirmed removal. */
export type GatewayBalancerListing =
  | Readonly<{ available: true; keys: readonly GatewayListedKey[]; foreign?: readonly string[] } & GatewayCleanupDetails>
  | Readonly<{ available: false; writeRefusal?: string } & GatewayCleanupDetails>;
/** Why a balancer's keys cannot be managed, as Fleet Health reports it. */
export const GATEWAY_KEY_FAILURE_REASONS = [
  "no-answer", "refused", "unavailable", "install-unreadable", "container-unreachable", "container-mismatch", "store-unreadable", "delete-unconfirmed",
  // The balancer answers, and a removed machine's key is still there.
  "key-left",
  // The balancer answers, and an admitted machine has no key that it accepts.
  "key-not-given",
] as const;

/** Each served balancer's Cairn keys after the cleanup; a balancer not served is absent. */
export type GatewayKeysReconcileActionResult = Readonly<{
  expected?: readonly ModelBalancerId[];
  claude?: GatewayBalancerListing;
  codex?: GatewayBalancerListing;
  gemini?: GatewayBalancerListing;
}>;
