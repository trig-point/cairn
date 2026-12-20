import { win32 } from "node:path";
import type { ServiceSpec } from "@cairn/host-service";
import { ReleaseLinkError, releaseLinkMode, type ReleaseLinkFileSystem } from "./release-link.ts";
import type { InstallContext } from "./install-shared-types.ts";

/** Where a Windows host in link mode keeps its releases, the release it runs from, and the link its definitions name. */
export type ReleaseLinkPaths = Readonly<{ releases: string; release: string; current: string }>;
type DefinitionRootContext = Pick<InstallContext, "platform" | "repositoryRoot" | "environment" | "checkStagedRelease">;

/**
 * The root every persisted definition names: `releases\current` on a Windows host running from a canonical release
 * folder, and the real release root everywhere else. Task definitions, the release config fields, MCP registrations
 * and admit's re-render all take it from here, so planeConfigDigest stays the same from one release to the next.
 */
export function definitionRoot(context: DefinitionRootContext, fs?: ReleaseLinkFileSystem): Readonly<{ root: string; link?: ReleaseLinkPaths }> {
  const mode = releaseLinkMode({ platform: context.platform, role: "host", ownRoot: context.repositoryRoot, localAppData: context.environment.LOCALAPPDATA,
    checkStagedRelease: context.checkStagedRelease === true }, fs);
  if (mode.kind === "refused") throw new ReleaseLinkError(mode.reason);
  if (mode.kind === "real") return { root: context.repositoryRoot };
  const current = win32.join(mode.releases, "current");
  return { root: current, link: { releases: mode.releases, release: mode.release, current } };
}

/** Marks a Windows task spec whose arguments run from the link, so its launcher resolves the link once at start. */
export function withReleaseLink(spec: ServiceSpec, link: ReleaseLinkPaths | undefined): ServiceSpec {
  if (link === undefined || spec.target.kind !== "windows-task") return spec;
  const prefix = `${link.current.toLowerCase()}\\`;
  return spec.arguments.some((argument) => argument.toLowerCase().startsWith(prefix)) ? { ...spec, releaseLink: link.current } : spec;
}

/** Why link mode refuses this host, such as a releases folder that is itself a link; undefined when it does not. */
export function releaseLinkRefusal(context: DefinitionRootContext): string | undefined {
  try { definitionRoot(context); return undefined; }
  catch (error) {
    if (error instanceof ReleaseLinkError) return error.message;
    throw error;
  }
}
