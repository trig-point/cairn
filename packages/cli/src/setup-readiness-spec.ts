import type { SetupToolCheck } from "./setup-tool-spec.ts";

export type SetupReadiness = "openssh" | "docker" | "wsl-holder";
export type ReadinessResult = Readonly<{ exitCode: number; stdout: string; stderr: string }>;
export type ReadinessRuntime = Readonly<{
  openSsh(): Promise<SetupToolCheck>;
  docker(): Promise<SetupToolCheck & { backend?: "native" | "wsl" }>;
  holder(): Promise<SetupToolCheck>;
  installHolder(beforeInstall?: () => Promise<void>): Promise<void>;
}>;
