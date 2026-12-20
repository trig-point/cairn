import { posix, win32 } from "node:path";
import { pathIdentity, samePath, type PathRules } from "./path-identity.ts";
export { pathRulesFor, samePath, type PathRules } from "./path-identity.ts";
import { recordedProgramArguments, type ServiceDefinition } from "@cairn/host-service";
import type { InstallRecord } from "./install-shared-types.ts";

export type ReleaseFieldKey = "sidecar.webBuildDirectory" | "connector.corpusMcpHost.serverPath" | "connector.corpusPublisher.serverPath";
type ReleaseField = Readonly<{ key: ReleaseFieldKey; path: readonly string[]; suffix: readonly string[] }>;

const MCP_SERVER = ["packages", "mcp", "dist", "server.mjs"];
const CONNECTOR_ENTRY = ["packages", "connector", "dist", "bin.js"];
/** Config fields install derives from the release folder it runs from. */
export const RELEASE_FIELDS: readonly ReleaseField[] = [
  { key: "sidecar.webBuildDirectory", path: ["sidecar", "webBuildDirectory"], suffix: ["apps", "web", "dist"] },
  { key: "connector.corpusMcpHost.serverPath", path: ["connector", "corpusMcpHost", "serverPath"], suffix: MCP_SERVER },
  { key: "connector.corpusPublisher.serverPath", path: ["connector", "corpusPublisher", "serverPath"], suffix: MCP_SERVER },
];

export type ReleaseFieldDecision =
  | Readonly<{ key: ReleaseFieldKey; kind: "move"; from: string; to: string }>
  | Readonly<{ key: ReleaseFieldKey; kind: "stale"; from: string; to: string }>
  | Readonly<{ key: ReleaseFieldKey; kind: "unmatched"; from: string }>;

/** The absolute folder `value` names once `suffix` is removed whole segment by segment, or undefined. */
export function rootBefore(value: string, suffix: readonly string[], rules: PathRules): string | undefined {
  const normalized = rules.normalize(value);
  const segments = (normalized.endsWith(rules.sep) ? normalized.slice(0, -1) : normalized).split(rules.sep);
  if (segments.length <= suffix.length) return undefined;
  const tail = segments.slice(-suffix.length);
  if (!tail.every((segment, index) => pathIdentity(segment, rules) === pathIdentity(suffix[index]!, rules))) return undefined;
  const root = segments.slice(0, -suffix.length).join(rules.sep);
  return root !== "" && rules.isAbsolute(root) ? root : undefined;
}

/**
 * The release folder the previous install ran from: the recorded root, or on a record written
 * before roots were saved, the folder of the connector the record launches. Undefined when
 * neither is certain, so install refuses to move anything without --overwrite.
 */
export function previousReleaseRoot(record: InstallRecord, connectorName: string, rules: PathRules): string | undefined {
  if (record.releaseRoot !== undefined) return record.releaseRoot;
  const saved = record.services[connectorName];
  if (saved === undefined || saved.recorded === null) return undefined;
  const recorded = connectorRoot(saved.recorded, saved.target.kind, rules);
  if (recorded === undefined || saved.pending === null) return recorded;
  const pending = connectorRoot(saved.pending, saved.target.kind, rules);
  return pending !== undefined && samePath(pending, recorded, rules) ? recorded : undefined;
}

function connectorRoot(definitions: readonly ServiceDefinition[], kind: Parameters<typeof recordedProgramArguments>[1], rules: PathRules): string | undefined {
  const roots = (recordedProgramArguments(definitions, kind) ?? []).flatMap((argument) => rootBefore(argument, CONNECTOR_ENTRY, rules) ?? []);
  return roots.length === 1 ? roots[0] : undefined;
}

/**
 * What install does with each saved release path: move it when it names the previous release,
 * or with no known previous release, refuse until --overwrite when it names any release folder.
 * Any other value was set by hand and keeps the owned-field rules.
 */
export function decideReleaseFields(saved: unknown, installingRoot: string, previousRoot: string | undefined, overwrite: boolean, rules: PathRules): ReleaseFieldDecision[] {
  const decisions: ReleaseFieldDecision[] = [];
  const mcpHost = valueAt(saved, ["connector", "corpusMcpHost", "serverPath"]);
  for (const field of RELEASE_FIELDS) {
    const from = valueAt(saved, field.path);
    const to = rules.join(installingRoot, ...field.suffix);
    if (typeof from !== "string" || samePath(from, to, rules)) continue;
    // Corpus init copies the MCP host path into the publisher, so that copy follows when --overwrite replaces the host.
    const copiedHost = field.key === "connector.corpusPublisher.serverPath" && overwrite && typeof mcpHost === "string" && samePath(from, mcpHost, rules);
    if (previousRoot !== undefined) {
      decisions.push(copiedHost || samePath(from, rules.join(previousRoot, ...field.suffix), rules) ? { key: field.key, kind: "move", from, to } : { key: field.key, kind: "unmatched", from });
    } else if (rootBefore(from, field.suffix, rules) !== undefined) {
      decisions.push({ key: field.key, kind: overwrite ? "move" : "stale", from, to });
    } else decisions.push({ key: field.key, kind: "unmatched", from });
  }
  return decisions;
}

/**
 * Writes each moved path into `config` and returns the refusals. A stale path is written too, so
 * the owned-field check does not report it a second time; the refusal stops the install anyway.
 */
export function applyReleaseDecisions(config: unknown, decisions: readonly ReleaseFieldDecision[]): string[] {
  const problems: string[] = [];
  for (const decision of decisions) {
    if (decision.kind === "unmatched") continue;
    setValue(config, RELEASE_FIELDS.find((field) => field.key === decision.key)!.path, decision.to);
    if (decision.kind === "stale") problems.push(`${decision.key} names another release, ${decision.from}; --overwrite moves it to ${decision.to}`);
  }
  return problems;
}

/** The saved path behind an owned-field conflict, for the refusal text. */
export function unmatchedDetail(decisions: readonly ReleaseFieldDecision[], key: ReleaseFieldKey): string {
  const decision = decisions.find((entry) => entry.key === key && entry.kind === "unmatched");
  return decision === undefined ? "" : ` (${key} is ${decision.from})`;
}

export function movedLines(decisions: readonly ReleaseFieldDecision[]): string[] {
  return decisions.flatMap((decision) => decision.kind === "move" ? [`Moved ${decision.key} from ${decision.from} to ${decision.to}`] : []);
}

function valueAt(object: unknown, path: readonly string[]): unknown {
  let value = object;
  for (const key of path) {
    if (typeof value !== "object" || value === null) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function setValue(object: unknown, path: readonly string[], value: string): void {
  let target = object as Record<string, unknown>;
  for (const key of path.slice(0, -1)) target = target[key] as Record<string, unknown>;
  target[path.at(-1)!] = value;
}

const STARTED_RELEASE = /^cairn-[0-9a-f]{40}$/u;

/** A recorded started release: an absolute path to a `cairn-<40 lowercase hex>` folder. */
export function canonicalStartedRelease(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const rules = /^[A-Za-z]:\\/u.test(value) ? win32 : posix.isAbsolute(value) ? posix : undefined;
  return rules !== undefined && STARTED_RELEASE.test(rules.basename(value));
}

/**
 * The release a definition rooted at `root` launches: `root` itself, or, when `root` is a `releases/current` link, the
 * release the record says the service was started from. The link is never resolved, because it may already name a
 * different release than the one running; undefined means the release is unknown.
 */
export function launchedRelease(root: string, startedRelease: string | undefined, rules: PathRules): string | undefined {
  const named = (path: string, name: string) => (rules === win32 ? rules.basename(path).toLowerCase() : rules.basename(path)) === name;
  const throughLink = named(root, "current") && named(rules.dirname(root), "releases");
  return !throughLink ? root : canonicalStartedRelease(startedRelease) ? startedRelease : undefined;
}

/**
 * The release a restored service definition will launch: null when its arguments name no single release, undefined
 * when they name the release link and the record holds no started release for it.
 */
export function restoredRelease(argumentList: readonly string[] | undefined, suffix: readonly string[], startedRelease: string | undefined, rules: PathRules): string | null | undefined {
  const roots = (argumentList ?? []).flatMap((argument) => rootBefore(argument, suffix, rules) ?? []);
  return roots.length === 1 ? launchedRelease(roots[0]!, startedRelease, rules) : null;
}
