import type { Readable } from "node:stream";
import type { ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import type { DashboardBrowser } from "./dashboard-browser.ts";

/** Resolves only when this machine's running connector refuses management on a relay stream. */
export type FilterProof = (signal?: AbortSignal) => Promise<void>;

export type DashboardSessionTransport = (url: URL, signal: AbortSignal) => Promise<unknown>;

export type DockerCommandResult = Readonly<{ exitCode: number; stdout: string; stderr?: string; spawnErrorCode?: string }>;
export type DockerOutputMode = "capture" | "discard" | "inherit";
export type DockerArgumentPrivacy = Readonly<{ positions: readonly number[]; output: readonly number[] }>;
export type DockerProgramRunner = (program: string, argumentsList: readonly string[], outputMode: DockerOutputMode, signal?: AbortSignal, record?: (result: DockerCommandResult) => void, privateArguments?: DockerArgumentPrivacy) => Promise<DockerCommandResult>;

/** `result` settles after `output` is complete; on a failure `output` errors instead of ending. */
export type DockerStream = Readonly<{ output: Readable; result: Promise<DockerCommandResult> }>;

export type GatewayEngineReading =
  | Readonly<{ kind: "remote" }>
  | Readonly<{ kind: "unavailable"; cause?: unknown }>
  | Readonly<{ kind: "local"; id: string; proven: boolean }>;

export type ModelGatewayDockerAdapter = Readonly<{
  commandPrefix?: string;
  inspectEngine?: (gateway: ModelGatewayInstallRecord | undefined, signal?: AbortSignal) => Promise<GatewayEngineReading>;
  unavailableReason?: string | undefined;
  failedServerProbes?: Readonly<{ native: DockerCommandResult; wsl: DockerCommandResult }> | undefined;
  run: (argumentsList: readonly string[], outputMode?: DockerOutputMode, signal?: AbortSignal, privateArguments?: DockerArgumentPrivacy) => Promise<DockerCommandResult>;
  /** An output callback replaces terminal output; `input` supplies the one line written to stdin before it closes. */
  runWithInput?: (argumentsList: readonly string[], input: (signal: AbortSignal) => Promise<string>, signal?: AbortSignal, output?: (chunk: string, stream: "stdout" | "stderr") => void, mode?: "capture") => Promise<DockerCommandResult>;
  /** Binary output, with `input` as binary stdin. */
  stream?: (argumentsList: readonly string[], input?: Readable, signal?: AbortSignal) => Promise<DockerStream>;
  /** `run` for work that must still reach Docker after the caller cancelled. */
  runCleanup?: ModelGatewayDockerAdapter["run"];
  /** Writes WSL's cached files to disk; undefined when Docker does not run in WSL. */
  syncWsl?: (signal?: AbortSignal) => Promise<DockerCommandResult | undefined>;
  hostPath: (path: string) => Promise<string>;
  /** Whether a docker client answers on any route `run` uses, even with its daemon stopped. */
  installed?: () => Promise<boolean>;
}>;

export type ModelGatewayPlanOverride = Readonly<{
  teamClaudeName?: string;
  teamClaudeVolume?: string;
  teamClaudeHostPort?: number;
  codexLbName?: string;
  codexLbVolume?: string;
  codexDashboardHostPort?: number;
  codexOAuthHostPort?: number;
  cliproxyName?: string;
  cliproxyVolume?: string;
  cliproxyHostPort?: number;
  publicCaPath?: string;
}>;

export type ModelGatewayRuntime = Readonly<{
  signal?: AbortSignal;
  loginPrompt?: (question: string, signal?: AbortSignal) => Promise<string>;
  dashboardSessionTransport?: DashboardSessionTransport;
  dashboardBrowser?: DashboardBrowser;
  plan?: ModelGatewayPlanOverride;
  /** Asks the relay whether this machine's connector filters Gemini streams; a test has no relay. */
  proveGeminiFilter?: FilterProof;
  portProblem?: (kind: "claude" | "codex" | "gemini", port: number) => Promise<string | undefined>;
  telemetry?: (started: bigint, exitCode: number) => Promise<void>;
  /** The Windows CA folder writer for the host install, replaced in a test; a member install uses the writer in its Windows options. */
  createPrivateDirectories?: (directories: readonly string[]) => Promise<void>;
}>;
