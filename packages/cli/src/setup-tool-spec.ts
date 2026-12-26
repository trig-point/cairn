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
/** Takes back exactly the PATH line one install added, and its receipt entry. */
export type TakeBack = () => Promise<void>;
export type SetupToolCheck = Readonly<{ state: "done-and-ours" | "absent" | "conflicting" | "unknown"; reason: string; path?: string }>;
export type SetupToolContext = Readonly<{ platform: NodeJS.Platform; architecture: string; environment: NodeJS.ProcessEnv; signal: AbortSignal; commandLog?: OutsideCommandSink | undefined; downloadDelay?: (milliseconds: number, signal: AbortSignal) => Promise<void>; progress?: InstallProgress }>;
export type SetupToolRuntime = Readonly<{
  resolve: (tool: SetupTool, onHerdrExposure?: (exposed: boolean) => void) => Promise<string | undefined>;
  version: (path: string) => Promise<string>;
  install: (tool: SetupTool) => Promise<TakeBack | void>;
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

export const CLOUDFLARED_RELEASE = "2026.12.2";

export const CLOUDFLARED_ASSETS = {
  "darwin/arm64": { asset: "cloudflared-darwin-arm64.tgz", sha256: "9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3" },
  "darwin/x64": { asset: "cloudflared-darwin-amd64.tgz", sha256: "f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97" },
  "win32/x64": { asset: "cloudflared-windows-amd64.exe", sha256: "6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264" },
} as const;

export function cloudflaredAsset(context: Pick<SetupToolContext, "platform" | "architecture">): (typeof CLOUDFLARED_ASSETS)[keyof typeof CLOUDFLARED_ASSETS] {
  const key = `${context.platform}/${context.architecture}`;
  if (!Object.hasOwn(CLOUDFLARED_ASSETS, key)) throw new Error("Unsupported setup platform");
  return CLOUDFLARED_ASSETS[key as keyof typeof CLOUDFLARED_ASSETS];
}
