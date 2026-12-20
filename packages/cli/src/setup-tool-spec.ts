import { MANAGED_HERDR_DIRECTORY, MANAGED_HERDR_RELEASE } from "@cairn/host-service";
import type { OutsideCommandSink } from "./outside-command.ts";
import type { InstallProgress } from "./install-progress.ts";

export type SetupTool = "herdr" | "cloudflared" | "claude" | "codex";
export class SetupToolConflict extends Error {}
export class SetupToolAnnouncementFailure extends SetupToolConflict {
  constructor(cause: unknown) { super("Sign out and back in, then rerun setup", { cause }); }
}
/** Setup wrote something the install receipt could not record; it is reported as a failure even when the tool now works. */
export class SetupToolUnrecorded extends SetupToolConflict {}
export type SetupToolCheck = Readonly<{ state: "done-and-ours" | "absent" | "conflicting" | "unknown"; reason: string; path?: string }>;
export type SetupToolContext = Readonly<{ platform: NodeJS.Platform; architecture: string; environment: NodeJS.ProcessEnv; signal: AbortSignal; commandLog?: OutsideCommandSink | undefined; downloadDelay?: (milliseconds: number, signal: AbortSignal) => Promise<void>; progress?: InstallProgress }>;
export type SetupToolRuntime = Readonly<{
  resolve: (tool: SetupTool, onHerdrExposure?: (exposed: boolean) => void) => Promise<string | undefined>;
  version: (path: string) => Promise<string>;
  install: (tool: SetupTool) => Promise<void>;
  /** Cairn's pinned herdr program in its tools folder, or undefined if absent. */
  installedHerdr?: () => Promise<string | undefined>;
  herdrDirectoryExposed?: (directory: string) => Promise<boolean>;
  preflight?: (tool: SetupTool) => Promise<void>;
}>;

export const HERDR_RELEASE = MANAGED_HERDR_RELEASE;
export const HERDR_VERSION = `herdr ${HERDR_RELEASE}`;
export const HERDR_DIRECTORY = MANAGED_HERDR_DIRECTORY;

export const HERDR_ASSETS = {
  "darwin/arm64": { asset: "herdr-macos-aarch64", sha256: "fb77c2232a05a8035421382c894392f4174e4e38a18e48af3dd0290157c3a7e2" },
  "darwin/x64": { asset: "herdr-macos-x86_64", sha256: "5fb0a908ec7f6745e3e245738b06bfad56c46391c391ab3c0955fbead01f1369" },
  "win32/x64": { asset: "herdr-windows-x86_64.zip", sha256: "d2c6c9c971c43a0bfdde8c692a9a1a7a45c3e4807cd01ae45662b4734fac1cbf" },
} as const;

export function herdrAsset(context: Pick<SetupToolContext, "platform" | "architecture">): (typeof HERDR_ASSETS)[keyof typeof HERDR_ASSETS] {
  const key = `${context.platform}/${context.architecture}`;
  if (!Object.hasOwn(HERDR_ASSETS, key)) throw new Error("Unsupported setup platform");
  return HERDR_ASSETS[key as keyof typeof HERDR_ASSETS];
}
