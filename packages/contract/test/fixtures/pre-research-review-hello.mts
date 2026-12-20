import { SUPPORTED_AGENT_KINDS, type AgentCliPresence, type LaunchModels, type SupportedAgentKind } from "../../src/agent-kinds.ts";

import { agentFeedStatusSchema } from "../../src/generated/validators.ts";

import { LAUNCH_ROUTE_LABEL_PATTERN, type AnthropicApiKeyBaseline, type LaunchEnvironment, type LaunchRoute, type LaunchRoutes } from "../../src/fleet/launch-route.ts";

import { isGatewayKeyFingerprint, type GatewayKeyReport } from "../../src/fleet/gateway-keys.ts";

const RELEASE_BUILD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

export function isReleaseBuild(value: unknown): value is string {
  return typeof value === "string" && RELEASE_BUILD_PATTERN.test(value);
}

export const UPLINK_ACTION_NAMES = [
  "workspace.create",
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
  "corpus.inbox",
  "corpus.promote",
  "corpus.discard",
  "pane.processes",
  "process.status",
  "transcript.read",
  "transcript.item.read",
  "file.read",
  "agent.rename",
  "agent.sessions.list",
  "gateway.key.issue",
  "gateway.key.store",
  "gateway.keys.reconcile",
] as const;

export type UplinkActionName = (typeof UPLINK_ACTION_NAMES)[number];

const MAX_FILE_READ_ROOTS = 32;

export type ConnectorHelloFrame = Readonly<{
  type: "connector.hello";
  protocolVersion: number;
  /** The fork commit whose bincode client framing this connector was tested against. */
  forkCommit: string;
  daemonProtocolVersion: number;
  /** The release this connector runs. Absent only from a connector that predates the field. */
  build?: string;
  capabilities?: readonly UplinkActionName[];
  /**
   * Present when this connector persists and re-emits a parent's node, allowing the sidecar to
   * send it a parent living on another machine. Absent means it cannot, so the sidecar refuses
   * such a spawn instead of letting the connector bind a local namesake.
   */
  grouping?: "qualified";
  /** The models this machine offers per agent kind; a kind it could not list is absent. */
  launchModels?: LaunchModels;
  agentCliPresence?: AgentCliPresence;
  /** Each agent CLI's launch route on this machine. Advisory: a bad entry is dropped, never refused. */
  launchRoutes?: LaunchRoutes;
  /** The latest ANTHROPIC_API_KEY baseline, copied from the heartbeat that also carries it. */
  launchEnvironment?: LaunchEnvironment;
  /** Present when agent.prompt writes attached images; absent means it would drop them. */
  promptAttachments?: true;
  /**
   * Present when agent.rename is served. It stays out of capabilities, where an older sidecar
   * would refuse the unknown action name and drop the whole hello.
   */
  agentRename?: true;
  /** Whether this machine's config allows a bypass start. Absent means it cannot start one. */
  bypass?: HelloBypass;
  /** Present when agent.start can resume a past conversation; absent means it cannot. */
  resume?: true;
  /** This machine's key file and the keys its agents use, by fingerprint; absent when it is not a gateway client. */
  gatewayKey?: GatewayKeyReport;
  /** Present when this connector stamps each Claude agent with its session file's status. */
  claudeSessionStatus?: "read";
  /** Present exactly when file.read is advertised: what the browser needs to judge a path advisorily. */
  fileRead?: FileReadHello;
}>;

export type FileReadPath = Readonly<{ configured: string; real?: string }>;

const FILE_READ_PLATFORMS = ["posix", "win32"] as const;

export type FileReadHello = Readonly<{
  platform: (typeof FILE_READ_PLATFORMS)[number];
  roots: readonly FileReadPath[];
  /** The connector user's home, which the browser uses to expand a leading `~`. */
  home: FileReadPath;
}>;

const HELLO_BYPASS_VALUES = ["allowed", "not-allowed"] as const;

export type HelloBypass = (typeof HELLO_BYPASS_VALUES)[number];

export class UplinkWireError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "UplinkWireError";
  }
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UplinkWireError(`${context} must be a JSON object`);
  }
  return value as Record<string, unknown>;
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

function isUplinkActionName(value: string): value is UplinkActionName {
  return (UPLINK_ACTION_NAMES as readonly string[]).includes(value);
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

function fileReadPathOf(value: unknown, context: string): FileReadPath {
  const path = asRecord(value, context);
  const configured = requiredString(path, "configured");
  const real = path.real === undefined ? undefined : requiredString(path, "real");
  return { configured, ...(real === undefined ? {} : { real }) };
}

function optionalFileReadOf(record: Record<string, unknown>): FileReadHello | undefined {
  if (record.fileRead === undefined) {
    return undefined;
  }
  const context = "Uplink frame field fileRead";
  const fileRead = asRecord(record.fileRead, context);
  const roots = arrayOf(fileRead, "roots", context, MAX_FILE_READ_ROOTS);
  if (roots.length === 0) {
    throw new UplinkWireError(`${context} field roots must name at least one root`);
  }
  return {
    platform: oneOf(fileRead, "platform", FILE_READ_PLATFORMS, context),
    roots: roots.map((root) => fileReadPathOf(root, `${context} root`)),
    home: fileReadPathOf(fileRead.home, `${context} home`),
  };
}

function isSupportedAgentKind(value: string): value is SupportedAgentKind {
  return (SUPPORTED_AGENT_KINDS as readonly string[]).includes(value);
}

type LaunchModelsDroppedListener = (dropped: readonly string[]) => void;

type ParseConnectorFrameOptions = Readonly<{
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

const WIRE_REASON_CODE_PATTERN = /^[a-z][a-z-]{0,63}$/u;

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
  const bypass = optionalBypassOf(record);
  const resume = optionalResumeOf(record);
  const gatewayKey = optionalGatewayKeyReportOf(record);
  const claudeSessionStatus = optionalClaudeSessionStatusOf(record);
  const fileRead = optionalFileReadOf(record);
  const launchModels = optionalLaunchModelsOf(record, options.onLaunchModelsDropped);
  const parsedPresence = agentFeedStatusSchema.shape.agentCliPresence.unwrap().required({ claude: true, codex: true }).optional().safeParse(record.agentCliPresence);
  if (!parsedPresence.success) {
    throw new UplinkWireError("Uplink frame field agentCliPresence must name claude and codex present or missing");
  }
  // Test contract corrected because: CAI-2673 adds the optional muse presence field, which this pre-research hello copy now carries through.
  const parsedAgentCliPresence = parsedPresence.data;
  const agentCliPresence: AgentCliPresence | undefined = parsedAgentCliPresence === undefined
    ? undefined
    : {
        claude: parsedAgentCliPresence.claude,
        codex: parsedAgentCliPresence.codex,
        ...(parsedAgentCliPresence.muse === undefined ? {} : { muse: parsedAgentCliPresence.muse }),
      };
  const launchRoutes = optionalLaunchRoutesOf(record, options.onLaunchStatusDropped);
  const launchEnvironment = optionalLaunchEnvironmentOf(record, options.onLaunchStatusDropped);
  return {
    ...frame,
    ...(record.promptAttachments === true ? { promptAttachments: true as const } : {}),
    ...(build === undefined ? {} : { build }),
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(grouping === undefined ? {} : { grouping }),
    ...(agentRename === undefined ? {} : { agentRename }),
    ...(bypass === undefined ? {} : { bypass }),
    ...(resume === undefined ? {} : { resume }),
    ...(gatewayKey === undefined ? {} : { gatewayKey }),
    ...(claudeSessionStatus === undefined ? {} : { claudeSessionStatus }),
    ...(fileRead === undefined ? {} : { fileRead }),
    ...(launchModels === undefined ? {} : { launchModels }),
    ...(agentCliPresence === undefined ? {} : { agentCliPresence }),
    ...(launchRoutes === undefined ? {} : { launchRoutes }),
    ...(launchEnvironment === undefined ? {} : { launchEnvironment }),
  };
}

export function parsePreChangeHello(text: string): ConnectorHelloFrame {
  return parseHelloFrame(asRecord(JSON.parse(text), "Uplink hello"), {});
}
