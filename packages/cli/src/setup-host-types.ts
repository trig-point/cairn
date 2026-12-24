import type { InstallPhases } from "./install-progress.ts";
import type { HostInstallRequest } from "./install-types.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupCheck } from "./setup-runner.ts";

export type HostReachabilityCheck = SetupCheck | Readonly<{ state: "absent"; cloudflareMissing: true }>;

export interface SetupHostRuntime {
  gateway?: {
    check(request: HostInstallRequest, signal: AbortSignal, unattended?: boolean): Promise<SetupCheck>;
    login(request: HostInstallRequest, signal: AbortSignal): Promise<void>;
  };
  check(request: HostInstallRequest, signal: AbortSignal, phases?: InstallPhases): Promise<SetupCheck>;
  prepare?(request: HostInstallRequest, signal: AbortSignal, phases?: InstallPhases): Promise<void>;
  checkConfig?(request: HostInstallRequest, signal: AbortSignal): Promise<SetupCheck>;
  install(request: HostInstallRequest, ready: () => void, signal: AbortSignal, phases?: InstallPhases, unattended?: boolean): Promise<void>;
  reachable(answers: SetupAnswers, request: HostInstallRequest, signal: AbortSignal): Promise<HostReachabilityCheck>;
  namesResolve?(answers: SetupAnswers, signal: AbortSignal): Promise<boolean>;
}
export type HostCloudflareArguments = (signal?: AbortSignal) => Promise<readonly string[]>;
