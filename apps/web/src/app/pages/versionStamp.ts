import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { RELEASE_BUILD_NOT_REPORTED, RELEASE_BUILD_UNKNOWN, RELEASE_BUILD_UNREADABLE } from "@cairn/contract/fleet";

const unknownBuilds: ReadonlySet<string> = new Set([RELEASE_BUILD_UNKNOWN, RELEASE_BUILD_NOT_REPORTED, RELEASE_BUILD_UNREADABLE]);

export interface VersionStamp {
  readonly label: string;
  readonly build: string | undefined;
}

/** Reads the host's version and build from a /healthz body; null when the body names no version. */
export function versionStamp(health: unknown): VersionStamp | null {
  if (typeof health !== "object" || health === null) return null;
  const { version, build } = health as { version?: unknown; build?: unknown };
  if (typeof version !== "string" || version.trim() === "") return null;
  const tag = version.trim().replace(/^v/iu, "");
  const sha = typeof build === "string" && build.trim() !== "" && !unknownBuilds.has(build.trim()) ? build.trim() : undefined;
  return { label: `${PRODUCT_NAME} v${tag}${sha === undefined ? "" : ` (${sha.slice(0, 8)})`}`, build: sha };
}
