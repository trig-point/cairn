import type { SetupAgent } from "./setup-agent-types.ts";
import type { ConfigPublicationError, ConfigWriteOperations } from "@cairn/contract/config-writer";
import type { MachineCredential, MemberQualification } from "@cairn/contract/fleet";
import type { CairnConfig, ModelBalancerId, ReleaseDigests } from "@cairn/contract/config";
import type { AgentCliResolver, DarwinHerdrVerificationTools, KeyDescriptorReading, NativeFileReading, ServiceManager, ServiceDefinition, ServiceTarget, ToolRunner, UserEnvironmentAnswer, UserEnvironmentChange, VerifiedAntigravityPaths } from "@cairn/host-service";
import type { HostReadiness } from "./host-install-readiness.ts";
import type { AdmissionClock, AdmissionProbeInputs, AdmissionResult, AdmissionSocketFactory } from "./admission-probe.ts";
import type { AdmissionAttempt } from "./admission-record.ts";
import type { OwnedSidecar, AdmissionCommand, TaskProcessReader } from "./admission-service.ts";
import type { ReloadInputs, ReloadReportOutcome } from "./admission-reload-client.ts";
import type { readAdmissionSnapshot, readProtectedText } from "./admission-files.ts";
import type { ModelGatewayInstallRecord, MovedGateway } from "./model-gateway-record.ts";
import type { ModelGatewayDockerAdapter, ModelGatewayRuntime } from "./model-gateway-runtime.ts";
import type { RegistrationRecord } from "./mcp-registration-record.ts";
import type { InstallPhases, InstallProgress } from "./install-progress.ts";
import type { TunnelStraySweeper } from "./tunnel-strays.ts";
import type { ReleaseLinkFlip } from "./release-link.ts";

type PrivatePaths = Readonly<{
  cairnState: string;
  logDirectory: string;
  configPath: string;
  publisherConfigPath?: string;
  credentialPath: string;
  keyPath: string;
  tunnelConfigPath?: string;
  recordPath: string;
  lockPath: string;
}>;

type WindowsPrivatePublication = (paths: PrivatePaths, scope?: "lock" | "all") => Promise<void>;
export type WindowsPipeConnection = (path: string) => Promise<"reachable" | "absent" | "denied" | "unreadable">;

/** Windows-only collaborators a member install reaches through PowerShell, Task Scheduler or named pipes. */
type MemberWindowsOptions = Readonly<{
  tokenRunner?: ToolRunner;
  privatePublication?: WindowsPrivatePublication;
  keyCheck?: WindowsKeyCheck;
  pathProblem?: (path: string | undefined, name: string) => string | undefined;
  connectPipe?: WindowsPipeConnection;
  readDescriptor?: (path: string) => Promise<KeyDescriptorReading>;
  inspectNative?: (path: string, kind: "file" | "directory") => Promise<NativeFileReading>;
  createPrivateDirectories?: (directories: readonly string[]) => Promise<void>;
}>;
export type WindowsKeyCheck = (keyPath: string, environment: NodeJS.ProcessEnv) => Promise<string | undefined>;

export type KeyRunner = (argumentsList: readonly string[]) => Promise<Readonly<{ exitCode: number; stdout: string }>>;

export type GatewayClientPorts = Readonly<Partial<Record<ModelBalancerId, number>>>;
export const keptRetryFields = ["nodeId", "browserOrigin", "uplinkHostname", "reviewResearchHost", "relayHostname", "tunnelName",
  "tunnelId", "tunnelCredentialsFile", "accessTeamDomain", "accessAudienceTag", "accessOperatorEmail", "corpusRepository",
  "webhookHostname", "session", "herdr", "cloudflared", "modelGatewayMachine", "allowBypass", "launchDaemon",
  "sidecarPort", "uplinkPort", "relayPort"] as const;

export function classifyKeptTakeover(digest: string | null | undefined, record: InstallRecord | undefined) {
  const marker = record?.keptGatewayRestore;
  if (digest == null) return marker === undefined ? { kind: "none" as const }
    : marker.phase === "swept" ? { kind: "retiring" as const, marker } : { kind: "conflict" as const, reason: "Gateway takeover is pending." };
  if (marker !== undefined) return marker.digest === digest ? { kind: "in-progress" as const, marker }
    : { kind: "conflict" as const, reason: "Nothing changed. The kept folder differs from the recorded takeover." };
  if (record?.modelGateway !== undefined) return { kind: "conflict" as const, reason: "Nothing changed. The saved gateway record does not match the kept folder." };
  return { kind: "awaiting-takeover" as const };
}

export const isMatchingKeptTakeoverResume = (digest: string | null | undefined, record: InstallRecord) => classifyKeptTakeover(digest, record).kind === "in-progress";

export type HostInstallRequest = Readonly<{
  role: "host";
  /** Host serves only http://localhost:<port> on this computer, without a domain or tunnel. */
  local?: true;
  nodeIdDefaulted?: never;
  registerClaudeCorpus?: boolean;
  claudeExecutable?: string;
  allowBypass?: boolean;
  /** This host runs the balancers; it is then the fleet's gateway machine. */
  modelGateway?: boolean;
  /** The fleet machine that runs the balancers; with it, the whole fleet reaches models through the gateway. */
  modelGatewayMachine?: string;
  modelGatewayKinds?: readonly ModelBalancerId[];
  /** Setup sets it: a host without a review setting serves its own review database. */
  keepReviewHistory?: true;
  /** Setup sets it: leaving a kind out of `modelGatewayKinds` takes it out of the fleet without `overwrite`; its container and data stay. */
  dropGatewayKinds?: true;
  /** The install sets it when `overwrite` comes with `modelGatewayKinds` that omit `gemini`: Gemini's container and keys are deleted. */
  removeGemini?: boolean;
  /** Set by the host install: whether --model-gateway-kinds was given, before the saved kinds or the defaults filled them in. */
  gatewayKindsNamed?: boolean;
  gatewayClientPorts?: GatewayClientPorts;
  relayHostname?: string;
  /** Served by the loopback webhook listener, with no Access login. */
  webhookHostname?: string;
  nodeId: string;
  overwrite: boolean;
  /** Consent to stop or replace Herdr, which ends its panes. It never changes what the install plans. */
  restartHerdr?: boolean;
  launchDaemon?: boolean;
  /** The sidecar starts held for an update: readiness checks the hold, and notify and prune wait. */
  updateHold?: boolean;
  browserOrigin?: string;
  tunnelName?: string;
  uplinkHostname?: string;
  corpusRepository?: string;
  corpus?: Readonly<{ authoringRoot: string; databasePath: string }>;
  snapshotProducerRoot?: string;
  reviewResearchHost?: string;
  tunnelId?: string;
  tunnelCredentialsFile?: string;
  accessTeamDomain?: string;
  accessAudienceTag?: string;
  accessOperatorEmail?: string;
  session?: string;
  herdr?: string;
  cloudflared?: string;
  /** Loopback listening ports; a rerun without one keeps the saved port. */
  sidecarPort?: number;
  uplinkPort?: number;
  relayPort?: number;
  /** Owner-only file written by `--check`; install compares live host inputs against it before writing. */
  expectHostStateFile?: string;
  /** Owner-only file written by `--check` when asked to record the host input snapshot. */
  writeHostStateFile?: string;
}>;

type HostInstallOptions = Readonly<{
  /** A cancel ends the wait for Herdr and resumes nothing more. */
  signal?: AbortSignal;
  /** Receives the agents a restart left out. */
  herdrResume?: HerdrResumeIssue[];
  herdrRead?: MemberHerdrRead;
  runTool?: ToolRunner;
  manager?: ServiceManager;
  resolveCli?: AgentCliResolver;
  readiness?: HostReadiness;
  recordOutage?: typeof import("./host-outage.ts").emitHostOutage;
  sidecarHealth?: (config: CairnConfig, signal: AbortSignal) => Promise<boolean>;
  clock?: AdmissionClock;
  keyRunner?: KeyRunner;
  servicePrefix?: string;
  nodeProgram?: string;
  releaseDigest?: (repositoryRoot: string) => string;
  /** What this run's single read of the release found. */
  release?: ReleaseDigests;
  /** The model relay's runtime digest; a test injects one so it needs no built relay. */
  modelRelayDigest?: (repositoryRoot: string) => string;
  /** The connector's runtime digest; a test injects one so it needs no built connector. */
  connectorDigest?: (repositoryRoot: string) => string;
  privatePublication?: WindowsPrivatePublication;
  windowsKeyCheck?: WindowsKeyCheck;
  windowsTokenRunner?: ToolRunner;
  /** Finds and ends stray tunnel processes on Windows; a test injects one in place of the PowerShell reads. */
  tunnelStrays?: TunnelStraySweeper;
  /** Setup creates the relay DNS record before installing, so readiness requires the relay hostname to resolve. */
  guidedSetup?: boolean;
  deferLauncher?: boolean;
  /** Reads the revision the sidecar serves; a test injects one in place of the loopback request. */
  servedRevision?: (url: string) => Promise<string | undefined>;
  /** Reads the processes in a task's job to find the oldest live start for pruning; a test injects one. */
  releaseProcesses?: import("./admission-service.ts").TaskProcessReader;
  legacySetup?: import("./corpus-older-install.ts").LegacySetup;
}>;
export type HostInstallContext = InstallContext & HostInstallOptions & Readonly<{ servicePrefix: string }>;

export type ParsedHostInstallRequest = Omit<HostInstallRequest, "nodeIdDefaulted"> & Readonly<{ nodeIdDefaulted?: true; check?: true }>;
export type ParsedInstallRequest = ParsedHostInstallRequest | MemberInstallRequest;
export type InstallRequest =
  | HostInstallRequest
  | MemberInstallRequest;

export interface InstallContext {
  /** Reads the version of the Herdr program a recorded job runs. */
  herdrVersion?: (program: string) => Promise<string>;
  readonly environment: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly architecture?: string;
  /** The checkout whose `.nvmrc` pins the Node version this install must run under. */
  readonly repositoryRoot: string;
  readonly checkStagedRelease?: boolean;
  /** A member install calls this once its configuration is written and read back, however it ends afterwards. */
  readonly onMemberConfigured?: () => void;
  readonly runningNodeVersion: string;
  readonly writeOperations?: ConfigWriteOperations;
  readonly host?: HostInstallOptions;
  readonly member?: MemberInstallOptions;
  readonly hostAdmission?: AdmitOptions;
  readonly print?: (line: string) => void;
  readonly warn?: (line: string) => void;
  readonly stdoutIsTerminal?: boolean;
  readonly progress?: InstallProgress;
  readonly phases?: InstallPhases;
  readonly onHostReady?: () => void | Promise<void>;
  readonly modelGatewayRuntime?: ModelGatewayRuntime;
  readonly restoreKeptGateway?: true;
  readonly keptGatewayDigest?: string | null | undefined;
  readonly sweepKeptKeys?: typeof import("@cairn/connector/gateway-key-removal").removeAllMachineKeys;
  /** Only the CLI entry and the smokes pass the real Docker adapter; tests pass a fake (CAI-3172). */
  readonly docker: ModelGatewayDockerAdapter;
  /** Reads the saved Claude corpus registration and runs `cairn mcp`; a test injects both. */
  readonly claudeCorpus?: Readonly<{
    read: (path: string) => Promise<RegistrationRecord | undefined>;
    run: (argumentList: readonly string[]) => Promise<number>;
  }>;
  /** Repoints Claude and Codex corpus registrations that name an earlier release and returns the agents repointed; only the CLI entry passes it. */
  readonly repointAgentCorpus?: (nodeId: string) => Promise<readonly string[]>;
  /** Windows User-level environment values; the CLI entry and the setup install steps pass the real registry. Without it, HERDR_SOCKET_PATH is named, never set. */
  readonly userEnvironment?: (name: string, change: UserEnvironmentChange) => Promise<UserEnvironmentAnswer>;
}

/** What made an install plan restart Herdr; it labels the refusal and never decides it. */
export type HerdrChangeCause = "definition-changed" | "task-host-changed" | "pending-restart" | "not-owned" | "not-loaded"
  | "task-asset-unhealthy" | "not-running" | "antigravity-unverified" | "legacy-removal";

export const HERDR_CONSENT_CODE = "herdr-change-needs-herdr-track";

/** A refusal a runner can match without reading the text. */
export type InstallReasonCode = Readonly<{ code: typeof HERDR_CONSENT_CODE; cause: HerdrChangeCause }>;

export type HerdrResumeIssue = Readonly<{ status: "unconfirmed" | "defaulted" | "rerun" | "restarting"; paneId: string; name: string; reason: string }>;

export type CheckedHostInstall = Readonly<{ status: "checked"; member?: true; keepRunning?: readonly string[] }>;

export type InstallOutcome = (
  | Readonly<{ status: "written"; configPath: string; role: InstallRequest["role"]; nodeId: string; claudeRegistrationFailed?: true; failedAgents?: readonly SetupAgent[]; modelRegistry?: "installed" | "skipped" }>
  | Readonly<{ status: "refused"; reason: string; usage?: boolean; admissionKind?: Exclude<AdmissionResult["kind"], "admitted"> | "join-stopped" | "approval-pending";
      reasonCode?: InstallReasonCode; hostStateChanged?: readonly string[]; hostStateUnverified?: true; publicationOutcome?: ConfigPublicationError["outcome"] }>
) & Readonly<{
  notificationRetry?: Readonly<{ operation: "application" | "retirement"; recordPath: string }>;
  herdrResume?: readonly HerdrResumeIssue[];
}>;

export type MemberInstallRequest = Readonly<{
  gatewayClientExpected?: boolean;
  gatewayClientPorts?: GatewayClientPorts;
  printAdmitLine?: boolean;
  browserOrigin?: string;
  registerClaudeCorpus?: boolean;
  claudeExecutable?: string;
  allowBypass?: boolean;
  role: "member"; nodeId?: string; uplinkUrl?: string; reviewResearchHost?: string; modelGateway?: boolean;
  /** The host decides the kinds. Naming them here, without `gemini` and with `overwrite`, orders the removal of Gemini's keys. */
  modelGatewayKinds?: readonly ModelBalancerId[];
  overwrite: boolean; session?: string; herdr?: string;
  /** Consent to stop or replace Herdr, which ends its panes. It never changes what the install plans. */
  restartHerdr?: boolean;
  /** Replaces a recorded external Herdr with Cairn's own, which ends its panes. macOS only. */
  takeOverHerdr?: boolean;
  /** With takeOverHerdr, prints what would change and changes nothing. */
  check?: boolean;
  launchDaemon?: boolean;
  corpusRepository?: string; snapshotProducerRoot?: string; scheduledReviewRepository?: string; reviewDataHost?: string;
}>;
export type ExternalMemberHerdr = Readonly<{
  label: string; plistPath: string; definitionDigest: string; programPath: string;
  sockets: readonly Readonly<{ url: string; device: string; inode: string }>[];
}>;
export type MemberInstallMetadata = {
  nodeId: string; uplinkUrl: string; reviewResearchHostNodeId: string;
  credentialPath: string; adopted: boolean;
  retainedAdmission?: Readonly<{
    sourceCredentialPath: string; preservedPaths: readonly string[];
    legacyConnector: Readonly<{ label: string; plistPath: string }>;
  }>;
  externalHerdr?: ExternalMemberHerdr;
};
export type MemberInstallApplication = {
  configDigest: string; pending: boolean; pendingCleanup: string[];
};
export type MemberInstallRecord = InstallRecord & {
  member?: MemberInstallMetadata; memberApplication?: MemberInstallApplication;
};
export type MemberHerdrRead = (method: "agent.list" | "pane.list" | "pane.get" | "pane.process_info", paneId?: string) => Promise<Readonly<Record<string, unknown>>>;
export type MemberInstallOptions = Readonly<{
  herdrRead?: MemberHerdrRead;
  runTool?: ToolRunner;
  /** Runs launchctl after a cancel, where `runTool` is bound to the cancel signal. */
  recoveryTool?: ToolRunner;
  runHerdrPlist?: DarwinHerdrVerificationTools["runPlist"];
  signal?: AbortSignal;
  manager?: ServiceManager; resolveCli?: AgentCliResolver; keyRunner?: KeyRunner;
  nodeProgram?: string; servicePrefix?: string; clock?: AdmissionClock; socket?: AdmissionSocketFactory;
  connectorDigest?: (repositoryRoot: string) => string;
  random?: () => Uint8Array;
  /** The connector's live Codex ingress port; a test answers for a connector it does not run. */
  codexPort?: ((stateRoot: string) => Promise<number | undefined>) | undefined;
  preflight?: (inputs: Pick<AdmissionProbeInputs, "url" | "clock" | "socket">) => Promise<boolean>;
  admission?: (inputs: AdmissionProbeInputs) => Promise<AdmissionResult>;
  qualifyGateway?: (url: string, credential: MachineCredential, signal: AbortSignal | undefined) => Promise<Pick<MemberQualification, "nodeId" | "modelGateway">>;
  waitForApproval?: <Value>(wait: () => Promise<Value>) => Promise<Value>;
  readiness?: (config: CairnConfig, manager: ServiceManager, clock: AdmissionClock) => Promise<boolean>;
  windows?: MemberWindowsOptions;
  /** Setup names the corpus repository and adds GitHub's host key and the deploy key itself, so the install reports them as status (CAI-3192). */
  guidedSetup?: boolean;
  /** Linux reads linger before any write, because a user unit registered without it dies at logout. */
  linux?: Readonly<{
    userName?: string;
    readLinger?: () => Promise<boolean | Readonly<{ step: string; message: string }>>;
  }>;
}>;
export type MemberInstallContext = InstallContext & Readonly<{ member?: MemberInstallOptions }>;
export type ResolvedMemberContext = InstallContext & MemberInstallOptions & Readonly<{ servicePrefix: string; recoveryManager?: ServiceManager; manager: ServiceManager }>;

export type RecordedService = {
  target: ServiceTarget;
  recorded: readonly ServiceDefinition[] | null;
  pending: readonly ServiceDefinition[] | null;
  adopted: boolean;
  appliedDigest: string | null;
  antigravityInvocation?: string;
  /** The real release folder the running service was started from, when its definition names a release link (CAI-5787). */
  startedRelease?: string;
};
export type InstallRecord = {
  version: 1;
  agentKinds?: readonly SetupAgent[];
  /** Null records a completed lookup without agy. Older records omit the field. */
  antigravityPaths?: VerifiedAntigravityPaths | null;
  services: Record<string, RecordedService>;
  pendingRestarts: string[];
  /**
   * Advisory: names marked for restart because a Windows task host they share was renamed aside. A name counts only
   * while it is also in `pendingRestarts`; a stale or malformed value is dropped on read.
   */
  taskHostRestarts?: string[];
  tunnelDigest: string | null;
  corpusSyncService?: RecordedService;
  notificationRetry?: Readonly<{ operation: "application" | "retirement" }>;
  member?: MemberInstallMetadata;
  modelRegistry?: "pending" | "installed" | "skipped";
  /** The Codex config a member install wrote its gateway block into. */
  codexDefaultConfig?: string;
  memberApplication?: MemberInstallApplication;
  admissions?: AdmissionAttempt[];
  modelGateway?: ModelGatewayInstallRecord;
  keptGatewayRestore?: Readonly<{ digest: string; phase: "pending" | "swept"; retry?: Partial<Pick<HostInstallRequest, typeof keptRetryFields[number]>> | undefined }>;
  /** The containers and volumes moved gateways left, one entry for each Docker address. */
  movedGateways?: readonly MovedGateway[];
  /** The host's choice for the whole fleet; absent on a member and on a host installed before the choice existed. */
  fleetModelGateway?: "gateway" | "own-logins";
  /** The release folder of the last install whose config was confirmed; absent on records written before CAI-3124. */
  releaseRoot?: string;
  /** Where this install's receipt lives (CAI-3269); absent on records written before receipts, so uninstall can tell a missing receipt from an old install. */
  receiptPath?: string;
  retainedGatewayPaths?: readonly string[];
  retainedReplayComplete?: true;
  /** Tunnel launcher definitions replaced by an install, kept until a stray check succeeds (CAI-2777). */
  tunnelStrayEvidence?: ServiceDefinition[];
  /** The Windows host's `releases\current` link, by real release folder; absent until an install first flips it (CAI-5787). */
  releaseLink?: {
    /** The release the last install that passed readiness ran; null before any has. */
    lastGood: string | null;
    /** The release an unfinished install is moving to; null when none is in progress. */
    intended: string | null;
    /** The release the `cairn.mjs` launcher pins; null when none is recorded. */
    launcherPin: string | null;
    /** Every switch of the link, oldest first, so a prune can keep what live processes started from. */
    flips: ReleaseLinkFlip[];
  };
};

export type AdmissionOptions = Readonly<{
  manager?: ServiceManager;
  command?: AdmissionCommand;
  taskProcesses?: TaskProcessReader;
  inspect?: (attempt: AdmissionAttempt) => Promise<OwnedSidecar>;
  snapshot?: typeof readAdmissionSnapshot;
  readText?: typeof readProtectedText;
  clock?: AdmissionClock;
  deadline?: number;
  signal?: AbortSignal;
  hello?: (inputs: AdmissionProbeInputs) => Promise<AdmissionResult>;
  roster?: (config: CairnConfig, nodeId: string, signal: AbortSignal) => Promise<{ ready: boolean; reason?: string }>;
}>;

type AdmitOptions = AdmissionOptions & Readonly<{
  inspectService?: (service: AdmissionAttempt["service"], configPath: string) => Promise<OwnedSidecar>;
  reload?: (inputs: ReloadInputs) => Promise<ReloadReportOutcome>;
  attemptId?: () => string;
}>;
/** Admission and revocation never run Docker. */
export type AdmitContext = Omit<InstallContext, "docker"> & { hostAdmission?: AdmitOptions };
