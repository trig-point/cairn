import type { InstallPhases } from "./install-progress.ts";
import type { HostInstallRequest } from "./install-types.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupCheck } from "./setup-runner.ts";

export type HostReachabilityCheck = SetupCheck | Readonly<{ state: "absent"; cloudflareMissing: true }>;

export interface SetupHostRuntime {
  gateway?: {
    /** `withoutKey` reads only whether the gateways run. */
    check(request: HostInstallRequest, signal: AbortSignal, withoutKey?: boolean): Promise<SetupCheck>;
    /** Runs `install` when this host's own gateway is not ready, then waits for its client key. */
    finish(request: HostInstallRequest, install: () => Promise<void>, signal: AbortSignal): Promise<void>;
  };
  check(request: HostInstallRequest, signal: AbortSignal, phases?: InstallPhases): Promise<SetupCheck>;
  prepare?(request: HostInstallRequest, signal: AbortSignal, phases?: InstallPhases): Promise<void>;
  checkConfig?(request: HostInstallRequest, signal: AbortSignal): Promise<SetupCheck>;
  install(request: HostInstallRequest, ready: () => void, signal: AbortSignal, phases?: InstallPhases): Promise<void>;
  reachable(answers: SetupAnswers, request: HostInstallRequest, signal: AbortSignal): Promise<HostReachabilityCheck>;
  namesResolve?(answers: SetupAnswers, signal: AbortSignal): Promise<boolean>;
}
export type HostCloudflareArguments = (signal?: AbortSignal) => Promise<readonly string[]>;
