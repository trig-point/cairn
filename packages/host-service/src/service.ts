import type { CairnConfig } from "@cairn/contract/config";

/**
 * The config's supervisor block: a launchd label on macOS, a scheduled-task name on Windows, or a
 * systemd user unit on Linux. `unitName` carries no `.service` suffix; the systemd module adds it.
 */
export type ServiceTarget = NonNullable<NonNullable<CairnConfig["connector"]>["supervisor"]>;

/**
 * `always` restarts the process whenever it exits; `every` starts it once per interval.
 * `restartThrottleSeconds` delays the restart of a process that ran for less than that long, so
 * a service that exits at once on a start-up refusal is retried at that pace, not in a loop.
 */
export type ServiceRun =
  | Readonly<{ kind: "always"; restartThrottleSeconds?: number }>
  | Readonly<{ kind: "every"; intervalSeconds: number }>;

export type VerifiedAntigravityPaths = Readonly<{ binary: string; launcher?: string }>;

export const SERVICE_ENVIRONMENT_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "PROCESS_LAUNCHED_BY_Q", "CAIRN_INSTALLED_AGENT_KINDS"] as const;

export type ServiceSpec = Readonly<{
  target: ServiceTarget;
  /** Absolute path of the executable; its directory leads the service's PATH unless `pathLead` is set. */
  program: string;
  arguments: readonly string[];
  /** Absolute directory that leads the service's PATH in place of the program's directory. */
  pathLead?: string;
  workingDirectory: string;
  /** Extra environment limited to the implementation's allowlist. The manager builds PATH. */
  environment: Readonly<Record<string, string>>;
  /** Registration fails if any CLI the service launches or checks cannot be resolved. */
  agentCommands: readonly string[];
  /** Launchd adds these commands to PATH when found. A lookup failure blocks the change. */
  optionalAgentCommands?: readonly string[];
  antigravityPaths?: VerifiedAntigravityPaths;
  /**
   * Windows tasks only: a link to the live release folder that arguments may name. The launcher resolves it once per
   * task start and runs the real folder; anything but a canonical release folder beside it stops the task.
   */
  releaseLink?: string;
  /** Launchd upgrade: the one reading of the prior connector and its claude and codex that the render keeps. */
  connectorSnapshot?: ConnectorSnapshot;
  /** Launchd upgrade: the owned prior PATH, kept when the render lists the same directories in a different order. */
  keptPath?: string;
  /** Launchd: render with exactly this PATH and these Antigravity paths, reading neither; used to compare with a recorded definition. */
  recordedEnvironment?: Readonly<{ path: string; antigravityPaths?: VerifiedAntigravityPaths }>;
  run: ServiceRun;
  logPath?: string;
  logNode?: string;
}>;

export type ServiceRefusal =
  | Readonly<{ reason: "agent-cli-unresolved"; commands: readonly string[]; message: string }>
  /** The new PATH would run a different claude or codex than the owned prior definition. */
  | Readonly<{ reason: "agent-cli-changed"; command: string; from?: string; to?: string; message: string }>
  | Readonly<{ reason: "already-registered"; message: string }>
  | Readonly<{ reason: "not-registered"; message: string }>
  | Readonly<{ reason: "replacement-blocked"; message: string }>
  | Readonly<{ reason: "invalid-spec"; message: string }>
  | Readonly<{ reason: "unsupported-target"; message: string }>
  /** The user's systemd manager does not linger, so a user unit would stop at logout and not start at boot. */
  | Readonly<{ reason: "linger-disabled"; user: string; message: string }>
  /** The program is not the repository's pinned Node release (backup job, CAI-2142). */
  | Readonly<{ reason: "node-version-mismatch"; message: string }>
  /** Windows: a start found the task's job still holding processes, so it ran nothing. */
  | Readonly<{ reason: "job-holds-processes"; message: string }>;

/** Older digest-named host files after an operation: deleted when no task names them, kept (with why) otherwise. */
export type HostCleanup = Readonly<{ removed: readonly string[]; kept: readonly Readonly<{ path: string; reason: string }>[]; /** Why the cleanup stopped early, when it did. */ unfinished?: string }>;

export type ServiceResult =
  | Readonly<{
      outcome: "registered" | "replaced";
      name: string;
      definitionPath: string;
      path: string;
      agentWinners?: readonly AgentWinner[];
      /** Set by a replace that changed the run level (Windows): a Highest task replaced at Limited. */
      runLevelChange?: Readonly<{ from: string; to: string }>;
      /** Set when the host file at the digest-named path had the wrong bytes and was renamed here; tasks still running it need a restart. */
      hostAlteredAside?: string;
      hostCleanup?: HostCleanup;
      /** Set on Windows when the stop before the change needed the hard stop: why the graceful stop did not end the program. */
      gracefulStop?: string;
    }>
  | Readonly<{ outcome: "removed"; name: string; definitionPath: string; hostCleanup?: HostCleanup; gracefulStop?: string }>
  /** `alreadyRunning` means the supervisor was running the expected definitions, so nothing was started. */
  | Readonly<{ outcome: "started"; name: string; definitionPath: string; alreadyRunning?: true }>
  | Readonly<{ outcome: "refused"; name: string } & ServiceRefusal>
  | Readonly<{ outcome: "failed"; name: string; step: string; message: string; previousJob?: PreviousJobState; recovery?: ServiceRecovery;
    /** What became of the previous release, in Cairn's own fixed words and never a tool's. */
    previousRelease?: string;
    /** A restore started the previous definition again; "restored" alone also covers a job that was not running. */
    previousStarted?: true }>;

/**
 * A failed replacement's recovery result. Inspect the actual definition and supervisor state
 * before choosing recovery; `lost` can leave either definition installed or a job loaded.
 */
export type PreviousJobState = "untouched" | "restored" | "lost";

type ServiceRecovery = "restored" | "failed" | "still running" | "not attempted" | "definition write failed" | "definition restored, not running"
  | "definition restored, activation unconfirmed";

export type ServiceDefinition = Readonly<{ path: string; text: string }>;

/**
 * One installed agent kind as an upgrade read it. `prior` is the executable the prior definition's PATH ran
 * and the directories of the same-name executables behind it, in PATH order.
 */
export type ConnectorAgentKind =
  | Readonly<{ status: "found"; via: "login" | "prior"; lookup: Readonly<{ found: true; command: string; directory: string; executable?: string; searchPath?: readonly string[] }>;
      prior?: Readonly<{ executable: string; alternateDirectories: readonly string[] }> }>
  | Readonly<{ status: "absent"; command: string }>
  | Readonly<{ status: "unknown"; command: string; detail: string }>;

/** `planned` is the render the install checked; replace refuses when either definition moved. */
export type ConnectorSnapshot = Readonly<{ prior: ServiceDefinition; kinds: readonly ConnectorAgentKind[]; planned?: readonly ServiceDefinition[] }>;

/** Which claude or codex a launchd job's PATH resolves; `kept` means the PATH was reordered to keep the prior one. */
export type AgentWinner = Readonly<{ command: string; executable: string; outcome: "unchanged" | "kept" | "new" }>;

type BeforeServiceRestore = (previous: readonly ServiceDefinition[]) => Promise<string | undefined>;

export type ServiceApplyOptions = Readonly<{
  /** Accepted prior definition bytes for a guarded replacement. */
  expectedDefinitions?: readonly ServiceDefinition[];
  /** Runs after preparation and before mutation. A reason or a thrown error refuses the apply. */
  revalidate?: () => Promise<string | undefined>;
  attemptChallenge?: string;
}>;

export type ServiceStartupReceipt = Readonly<{
  startId: string;
  challenge: string;
  taskName: string;
  launcherPath: string;
  pid: number;
  processStartTime: string;
  bootIdentity: string;
  sessionId: number;
}>;

export type ServiceInspectionOptions = Readonly<{
  processIds?: boolean;
  /** The pair and PATH from the intended definition. Require antigravityReady to skip its apply. */
  antigravity?: Readonly<{ paths: VerifiedAntigravityPaths; path: string; provenInvocation?: string }>;
}>;

export type ServiceRendering =
  | Readonly<{ status: "rendered"; name: string; definitions: readonly ServiceDefinition[]; environment?: Readonly<Record<string, string> & { PATH: string }>
      revalidate?: ServiceApplyOptions["revalidate"]; agentWinners?: readonly AgentWinner[]; requiresOwnedPrior?: true }>
  | Readonly<{ status: "refused"; name: string; message: string }>;

/** Whether the host file a task action names is the file its name promises. Absent for a task with no host action. */
export type AssetHealth = Readonly<{ host: "ok" }> | Readonly<{ host: "missing" | "altered" | "unreadable"; path: string }>;

export type ServiceInspection =
  | Readonly<{ status: "absent"; name: string }>
  | Readonly<{ status: "present"; name: string; definitions: readonly ServiceDefinition[]; loaded: boolean; running: boolean; pid?: number; loadedProgram?: string; assetHealth?: AssetHealth; antigravityReady?: boolean; antigravityInvocation?: string;
      /** Windows: the task is not running but its job still holds processes. */
      jobHoldsProcesses?: true; processIds?: readonly number[]; startupReceipt?: ServiceStartupReceipt }>
  | Readonly<{ status: "unreadable"; name: string; message: string; definitionMismatch?: Readonly<{ expectedPath: string; loadedPath: string }> }>;

/**
 * One OS supervisor behind a platform-neutral surface. `register` refuses a name that already
 * exists, `replace` refuses a name that does not, and `remove` refuses a name that is absent, so
 * an empty operation never reads as success.
 */
export interface ServiceManager {
  /**
   * Why the change cannot start. A `replace` that leaves the installed service file as it is, and the `start` of a loaded
   * job, need no administrator; without an operation the check is for a removal.
   */
  preflight?(target: ServiceTarget, definitions: readonly ServiceDefinition[], operation?: "register" | "replace" | "start"): Promise<string | undefined>;
  render(spec: ServiceSpec): Promise<ServiceRendering>;
  inspect(target: ServiceTarget, options?: ServiceInspectionOptions): Promise<ServiceInspection>;
  register(spec: ServiceSpec, apply?: ServiceApplyOptions): Promise<ServiceResult>;
  /** A reason from beforeStop keeps the current job running. beforeStop must not throw: a throw skips the staged-file cleanup. */
  replace(spec: ServiceSpec, beforeStop?: () => Promise<string | undefined>, apply?: ServiceApplyOptions, beforeRestore?: BeforeServiceRestore, restartHerdr?: boolean): Promise<ServiceResult>;
  remove(target: ServiceTarget, expected?: readonly ServiceDefinition[]): Promise<ServiceResult>;
  /**
   * Removes a scheduled service from inside its own running process without cutting that process off
   * before its definition is gone.
   */
  removeSelf?(target: ServiceTarget): Promise<ServiceResult>;
  /**
   * Starts an installed service whose definitions on disk equal `expected`. It never renders, rewrites or stops
   * anything, and it succeeds without acting when the supervisor already runs those definitions.
   */
  start(target: ServiceTarget, expected: readonly ServiceDefinition[]): Promise<ServiceResult>;
}

export function serviceName(target: ServiceTarget): string {
  switch (target.kind) {
    case "launchd":
      return target.label;
    case "windows-task":
      return target.taskName;
    case "systemd-user":
      return target.unitName;
  }
}

/** The directory that leads a service's PATH: `pathLead` when set, otherwise the program's directory. */
export function servicePathLead(spec: Pick<ServiceSpec, "program" | "pathLead">, dirname: (path: string) => string): string {
  return spec.pathLead ?? dirname(spec.program);
}

/** Why the PATH lead cannot lead PATH, or undefined. */
export function pathLeadProblem(spec: Pick<ServiceSpec, "program" | "pathLead">, paths: Readonly<{ dirname: (path: string) => string; isAbsolute: (path: string) => boolean }>,
  separator: string): string | undefined {
  if (spec.pathLead !== undefined && !paths.isAbsolute(spec.pathLead)) return "pathLead must be an absolute path";
  const named = spec.pathLead === undefined ? "the program's directory" : "pathLead";
  return servicePathLead(spec, paths.dirname).includes(separator) ? `${named} contains "${separator}" and cannot be a PATH entry` : undefined;
}
