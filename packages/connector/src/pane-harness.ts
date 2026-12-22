import { readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";

import {
  HARNESS_ALTERNATES_CAP,
  isHarnessCliPath,
  type HarnessCli,
  type HarnessCliCopy,
  type HarnessCliReading,
  type HarnessReading,
  type HarnessVersion,
} from "@cairn/contract/fleet";
import { resolveServiceAgentCli } from "@cairn/host-service";

import { readExecutableVersion } from "./launch-models.ts";
import { buildPaneCliProbe, paneCliCopyIdentity, readPaneCliProbe } from "./pane-cli-probe.ts";

export const HARNESS_CLIS = ["claude", "codex", "muse", "agy"] as const satisfies readonly HarnessCli[];
/** Each copy's own `--version` limit, so one hung copy times out alone. */
const PANE_VERSION_LIMIT_MS = 3_000;
/** Alternates share one deadline that starts after the primaries are written. */
const PANE_ALTERNATES_LIMIT_MS = 4_000;
const PRIMARY_FILE = "primary.json";
const ALTERNATES_FILE = "alternates.json";

export type CopyReading = Readonly<{ path: string; identity: string; version: HarnessReading<HarnessVersion> }>;
export type PanePrimary = Readonly<{ kind: "absent" | "non-file" }> | (Readonly<{ kind: "file" }> & CopyReading);
export type PaneCliCopies = Readonly<{ primary: PanePrimary; alternates?: Readonly<{ copies: readonly CopyReading[]; total: number }> }>;
/** One completed pane probe: what the pane's PATH resolves, and that PATH for the 10-minute re-runs. */
export type PaneHarness = Readonly<{ path: string; clis: Readonly<Record<HarnessCli, PaneCliCopies>> }>;
export type CopyVersionReader = (path: string, environment: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<HarnessReading<HarnessVersion>>;

export const readCopyVersion: CopyVersionReader = (path, environment, signal) =>
  readExecutableVersion(path, { env: environment, deadlineMs: PANE_VERSION_LIMIT_MS, signal });

/** The shell half typed into the probe pane: CAI-6201's probe resolves claude and codex as the pane's shell does. */
export function paneHarnessCommand(directory: string): string {
  return (["claude", "codex"] as const).map(cli => buildPaneCliProbe("posix", cli, join(directory, cli))!.text).join("; ");
}

function identityOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function writeAtomically(path: string, value: unknown): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** Every executable copy on the PATH, the first being the one a plain lookup runs. */
function copiesOnPath(cli: HarnessCli, path: string): readonly string[] {
  const found = resolveServiceAgentCli(cli, { PATH: path }, { searchPath: path.split(posix.delimiter), collectAlternates: true });
  return found.found ? [found.executable, ...found.alternates ?? []] : [];
}

async function panePrimary(directory: string, cli: HarnessCli, path: string, signal: AbortSignal, read: CopyVersionReader): Promise<PanePrimary> {
  let resolved: string | undefined;
  if (cli === "muse" || cli === "agy") {
    resolved = copiesOnPath(cli, path)[0];
  } else {
    const frame = readPaneCliProbe("posix", cli, readFileSync(join(directory, cli), "utf8"));
    if (frame === undefined) throw new Error(`${cli} pane probe frame unreadable`);
    if (frame.kind !== "file") return { kind: frame.kind };
    resolved = frame.path;
  }
  if (resolved === undefined) return { kind: "absent" };
  const identity = await paneCliCopyIdentity("posix", resolved).catch(() => resolved);
  return { kind: "file", path: resolved, identity, version: await read(resolved, process.env, signal) };
}

/**
 * The pane-side helper: primaries are written (by rename) before any alternate runs, so a hung
 * alternate cannot cost them. Calls `committed` between the two writes.
 */
export async function writePaneHarness(directory: string, path: string, committed: () => void, read: CopyVersionReader = readCopyVersion): Promise<void> {
  const primaries = new AbortController();
  const entries = await Promise.all(HARNESS_CLIS.map(async cli => [cli, await panePrimary(directory, cli, path, primaries.signal, read)] as const));
  writeAtomically(join(directory, PRIMARY_FILE), { path, clis: Object.fromEntries(entries) });
  committed();
  const signal = AbortSignal.timeout(PANE_ALTERNATES_LIMIT_MS);
  const alternates = await Promise.all(entries.map(async ([cli, primary]) => {
    const seen = new Set(primary.kind === "file" ? [primary.identity] : []);
    const copies = copiesOnPath(cli, path).flatMap(copy => {
      const identity = identityOf(copy);
      if (seen.has(identity)) return [];
      seen.add(identity);
      return [{ path: copy, identity }];
    });
    const listed = await Promise.all(copies.slice(0, HARNESS_ALTERNATES_CAP)
      .map(async copy => ({ ...copy, version: await read(copy.path, process.env, signal) })));
    return [cli, { copies: listed, total: copies.length }] as const;
  }));
  writeAtomically(join(directory, ALTERNATES_FILE), Object.fromEntries(alternates));
}

export function paneHarnessAlternatesWritten(directory: string): boolean {
  try {
    readFileSync(join(directory, ALTERNATES_FILE));
    return true;
  } catch {
    return false;
  }
}

/** Undefined until the helper committed its primaries; alternates it never wrote stay not checked. */
export function readPaneHarness(directory: string): PaneHarness | undefined {
  const parse = (name: string): unknown => {
    try {
      return JSON.parse(readFileSync(join(directory, name), "utf8"));
    } catch {
      return undefined;
    }
  };
  const primary = parse(PRIMARY_FILE) as { path?: unknown; clis?: Partial<Record<HarnessCli, PanePrimary>> } | undefined;
  const alternates = parse(ALTERNATES_FILE) as Partial<Record<HarnessCli, PaneCliCopies["alternates"]>> | undefined;
  if (typeof primary?.path !== "string" || primary.clis === undefined) return undefined;
  const clis = Object.fromEntries(HARNESS_CLIS.map(cli => {
    const entry = primary.clis?.[cli] ?? { kind: "absent" };
    const listed = alternates?.[cli];
    return [cli, { primary: entry, ...(listed === undefined ? {} : { alternates: listed }) }];
  })) as Record<HarnessCli, PaneCliCopies>;
  return { path: primary.path, clis };
}

/**
 * The report's reading for one CLI: the pane's winner is primary, and every other copy the pane or
 * the service finds is an alternate, matched by real path and never by version.
 */
export function mergeCliReading(
  cli: HarnessCli,
  pane: PaneCliCopies,
  primaryVersion: HarnessReading<HarnessVersion> | undefined,
  service: readonly CopyReading[],
  serviceWinner?: CopyReading,
): HarnessCliReading {
  const { primary } = pane;
  const reading: HarnessReading<HarnessVersion> = primary.kind !== "file"
    ? { status: "unknown", reason: primary.kind === "absent" ? "not-installed" : "not-a-file" } : primaryVersion ?? primary.version;
  const primaryPath = primary.kind === "file" && isHarnessCliPath(primary.path, cli) ? { path: primary.path } : {};
  if (pane.alternates === undefined) return { ...reading, source: "pane", ...primaryPath };
  const serviceIdentities = new Set(service.map(copy => copy.identity));
  const paneIdentities = new Set(pane.alternates.copies.map(copy => copy.identity));
  const distinctWinner = serviceWinner !== undefined && (primary.kind !== "file"
    || primary.path.toLowerCase() !== serviceWinner.path.toLowerCase()) ? serviceWinner : undefined;
  const copies: HarnessCliCopy[] = [
    ...(distinctWinner === undefined ? [] : [{ path: distinctWinner.path,
      origin: paneIdentities.has(distinctWinner.identity) ? "both" as const : "service" as const, version: distinctWinner.version }]),
    ...pane.alternates.copies.filter(copy => copy.identity !== distinctWinner?.identity)
      .map(copy => ({ path: copy.path, origin: serviceIdentities.has(copy.identity) ? "both" as const : "pane" as const, version: copy.version })),
    ...service.filter(copy => copy.identity !== distinctWinner?.identity
      && !paneIdentities.has(copy.identity) && (primary.kind !== "file" || copy.identity !== primary.identity))
      .map(copy => ({ path: copy.path, origin: "service" as const, version: copy.version })),
  ].filter(copy => isHarnessCliPath(copy.path, cli));
  const total = Math.max(copies.length, pane.alternates.total + copies.length - pane.alternates.copies.length);
  return {
    ...reading, source: "pane", ...primaryPath, alternates: copies.slice(0, HARNESS_ALTERNATES_CAP),
    ...(total > HARNESS_ALTERNATES_CAP ? { alternatesTruncated: { total } } : {}),
  };
}

/** The service's own copies, its winner first, each with its `--version` and real path. */
export async function readServiceCopies(cli: HarnessCli, environment: NodeJS.ProcessEnv, signal: AbortSignal,
  read: CopyVersionReader = readCopyVersion): Promise<readonly CopyReading[]> {
  return await Promise.all(copiesOnPath(cli, environment.PATH ?? "")
    .map(async path => ({ path, identity: identityOf(path), version: await read(path, environment, signal) })));
}
