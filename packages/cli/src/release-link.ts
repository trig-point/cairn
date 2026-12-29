import * as nodeFs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, isAbsolute, join, posix, win32 } from "node:path";

/** A release folder name that agent-config's verifyConnectorPath accepts: lowercase hex only. */
const RELEASE_FOLDER_NAME = /^cairn-[0-9a-f]{40}$/u;
const STAGING_FOLDER_NAME = /^\.u-[0-9a-f]{12}$/u;
const CURRENT_LINK = "current";
const NEXT_LINK = "current.next";
const ASIDE_LINK = "current.aside";

/** The file system calls the release link makes; tests replace single calls to inject failures. */
export type ReleaseLinkFileSystem = Readonly<{
  lstat: (path: string) => nodeFs.Stats | undefined;
  realpath: (path: string) => string;
  readdir: (path: string) => string[];
  junction: (target: string, path: string) => void;
  rename: (from: string, to: string) => void;
  unlink: (path: string) => void;
  removeTree: (path: string) => void;
  readText: (path: string) => string;
}>;

export const nodeReleaseLinkFileSystem: ReleaseLinkFileSystem = {
  lstat: (path) => nodeFs.lstatSync(path, { throwIfNoEntry: false }),
  realpath: (path) => nodeFs.realpathSync.native(path),
  readdir: (path) => nodeFs.readdirSync(path),
  junction: (target, path) => { nodeFs.symlinkSync(target, path, "junction"); },
  rename: (from, to) => { nodeFs.renameSync(from, to); },
  unlink: (path) => { nodeFs.unlinkSync(path); },
  removeTree: (path) => { nodeFs.rmSync(path, { recursive: true }); },
  readText: (path) => nodeFs.readFileSync(path, "utf8"),
};

export class ReleaseLinkError extends Error {}

const identity = (path: string): string => win32.resolve(path).toLowerCase();
const samePath = (first: string, second: string): boolean => identity(first) === identity(second);

type ReleaseLinkMode =
  | Readonly<{ kind: "link"; releases: string; release: string }>
  | Readonly<{ kind: "real"; reason: string }>
  | Readonly<{ kind: "refused"; reason: string }>;

/**
 * Link mode applies only to a Windows host whose own real root is a canonical release folder
 * directly under the real `%LOCALAPPDATA%\Cairn\tools\releases`. Every other machine keeps real paths.
 */
export function releaseLinkMode(inputs: Readonly<{ platform: string; role: "host" | "member"; ownRoot: string; localAppData: string | undefined; checkStagedRelease?: boolean }>, fs: ReleaseLinkFileSystem = nodeReleaseLinkFileSystem): ReleaseLinkMode {
  if (inputs.platform !== "win32") return { kind: "real", reason: "not Windows" };
  if (inputs.role !== "host") return { kind: "real", reason: "not the host" };
  if (inputs.localAppData === undefined || !win32.isAbsolute(inputs.localAppData)) return { kind: "real", reason: "LOCALAPPDATA is not an absolute path" };
  let localAppData: string;
  try { localAppData = fs.realpath(inputs.localAppData); }
  catch { return { kind: "real", reason: "no releases folder" }; }
  const releases = win32.join(localAppData, "Cairn", "tools", "releases");
  const releasesEntry = fs.lstat(releases);
  if (releasesEntry === undefined) return { kind: "real", reason: "no releases folder" };
  if (releasesEntry.isSymbolicLink() || !releasesEntry.isDirectory() || !samePath(fs.realpath(releases), releases)) {
    return { kind: "refused", reason: `The releases folder is not a real folder: ${releases}` };
  }
  const realRoot = fs.realpath(inputs.ownRoot);
  const parent = win32.dirname(realRoot);
  const staged = inputs.checkStagedRelease === true && samePath(inputs.ownRoot, realRoot)
    && STAGING_FOLDER_NAME.test(win32.basename(parent)) && samePath(win32.dirname(parent), releases);
  if (!samePath(parent, releases) && !staged) return { kind: "real", reason: "this release is not in the releases folder" };
  if (!RELEASE_FOLDER_NAME.test(win32.basename(realRoot))) return { kind: "real", reason: "this release folder name is not canonical" };
  return { kind: "link", releases, release: win32.join(releases, win32.basename(realRoot)) };
}

type ReleaseLinkReading =
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "not-link" }>
  | Readonly<{ kind: "broken" }>
  | Readonly<{ kind: "link"; target: string; canonical: boolean }>;

/** What `releases\current` points at, by real path. Canonical means a real release folder directly under `releases`. */
export function readReleaseLink(releases: string, fs: ReleaseLinkFileSystem = nodeReleaseLinkFileSystem): ReleaseLinkReading {
  const link = win32.join(releases, CURRENT_LINK);
  const entry = fs.lstat(link);
  if (entry === undefined) return { kind: "missing" };
  if (!entry.isSymbolicLink()) return { kind: "not-link" };
  let target: string;
  try { target = fs.realpath(link); }
  catch { return { kind: "broken" }; }
  return { kind: "link", target, canonical: canonicalRelease(releases, target, fs) };
}

/** A switch that stopped halfway leaves the earlier link only as the aside one, or, when it was the first, the new one only as the next one. */
export function releaseLinkStopped(releases: string, fs: ReleaseLinkFileSystem = nodeReleaseLinkFileSystem): boolean {
  return readReleaseLink(releases, fs).kind === "missing" && [ASIDE_LINK, NEXT_LINK].some((name) => fs.lstat(win32.join(releases, name)) !== undefined);
}

function canonicalRelease(releases: string, release: string, fs: ReleaseLinkFileSystem): boolean {
  if (!samePath(win32.dirname(release), releases) || !RELEASE_FOLDER_NAME.test(win32.basename(release))) return false;
  const entry = fs.lstat(release);
  return entry !== undefined && !entry.isSymbolicLink() && entry.isDirectory();
}

export function requireReleaseLinkTarget(releases: string, release: string, fs: ReleaseLinkFileSystem = nodeReleaseLinkFileSystem): void {
  if (!canonicalRelease(releases, release, fs)) throw new ReleaseLinkError(`Not a release folder: ${release}`);
}

type ReleaseLinkFlipOptions = Readonly<{
  fs?: ReleaseLinkFileSystem;
  /** Waits before retry `attempt` of a rename Windows refused with EPERM or EBUSY. */
  pause?: (attempt: number) => Promise<void>;
  attempts?: number;
}>;

/**
 * Points `releases\current` at `release`: build `current.next`, prove it resolves, move `current`
 * aside, move `current.next` into place, then drop the aside link. Windows refuses a rename onto
 * an existing junction, so a short gap with no link is expected. Once `current.next` is in place
 * the switch has happened, so later cleanup problems come back as warnings, not as a failure.
 */
export async function flipReleaseLink(releases: string, release: string, options: ReleaseLinkFlipOptions = {}): Promise<Readonly<{ previous: string | undefined; warnings: readonly string[] }>> {
  const fs = options.fs ?? nodeReleaseLinkFileSystem;
  const rename = (from: string, to: string) => renameWithRetry(fs, from, to, options);
  requireReleaseLinkTarget(releases, release, fs);
  const link = win32.join(releases, CURRENT_LINK), next = win32.join(releases, NEXT_LINK), aside = win32.join(releases, ASIDE_LINK);
  removeLink(fs, next);
  // After a failed restore the previous link survives only as the aside; put it back rather than lose its target.
  if (fs.lstat(link) === undefined && fs.lstat(aside)?.isSymbolicLink() === true) await rename(aside, link);
  else removeLink(fs, aside);
  const current = readReleaseLink(releases, fs);
  if (current.kind === "not-link") throw new ReleaseLinkError(`Refusing to replace a real folder: ${link}`);
  fs.junction(release, next);
  if (!samePath(fs.realpath(next), release)) {
    removeLink(fs, next);
    throw new ReleaseLinkError(`New link does not resolve to ${release}`);
  }
  if (current.kind !== "missing") await rename(link, aside);
  try { await rename(next, link); }
  catch (error) {
    if (current.kind === "missing") throw error;
    try { await rename(aside, link); }
    catch (restore) {
      throw new ReleaseLinkError(`Switch failed and the previous link survives only as ${aside}: ${(error as Error).message}; restore: ${(restore as Error).message}`, { cause: error });
    }
    throw error;
  }
  const warnings: string[] = [];
  try { removeLink(fs, aside); }
  catch (error) { warnings.push(`Switched, but cannot remove ${aside}: ${(error as Error).message}`); }
  let reading: ReleaseLinkReading;
  try { reading = readReleaseLink(releases, fs); }
  catch (error) { reading = { kind: "broken" }; warnings.push(`Switched, but cannot read ${link} back: ${(error as Error).message}`); }
  if (reading.kind !== "link" || !samePath(reading.target, release)) warnings.push(`Switched, but ${link} does not read back as ${release}`);
  return { previous: current.kind === "link" ? current.target : undefined, warnings };
}

/** Removes a leftover link by itself, never what it points at; anything that is not a link is refused. */
function removeLink(fs: ReleaseLinkFileSystem, path: string): void {
  const entry = fs.lstat(path);
  if (entry === undefined) return;
  if (!entry.isSymbolicLink()) throw new ReleaseLinkError(`Refusing to remove a real folder: ${path}`);
  fs.unlink(path);
}

async function renameWithRetry(fs: ReleaseLinkFileSystem, from: string, to: string, options: ReleaseLinkFlipOptions): Promise<void> {
  const attempts = options.attempts ?? 5;
  const pause = options.pause ?? ((attempt: number) => delay(100 * attempt));
  for (let attempt = 1; ; attempt += 1) {
    try { fs.rename(from, to); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== "EPERM" && code !== "EBUSY") || attempt >= attempts) throw error;
      await pause(attempt);
    }
  }
}

/** One switch of `current`; `from` is null when no link existed before it. `at` is an ISO 8601 time. */
export type ReleaseLinkFlip = Readonly<{ from: string | null; to: string; at: string }>;

/** A value read from the record or the system; a failed read is never the same as "nothing recorded". */
type Reading<Value> = Readonly<{ read: "ok"; value: Value }> | Readonly<{ read: "failed" }>;

export type RetentionInputs = Readonly<{
  linkTarget: string | undefined;
  /** Null when no rollback target or launcher pin is recorded. */
  rollbackTarget: Reading<string | null>;
  launcherPin: Reading<string | null>;
  startedReleases: Reading<readonly string[]>;
  /** The record's release root and last good release from before this install. */
  previousReleases: Reading<readonly string[]>;
  flipHistory: readonly ReleaseLinkFlip[];
  /** When the oldest Cairn process still alive started, as an ISO 8601 time; none when nothing runs, unknown when it could not be read. */
  oldestLiveStart: Readonly<{ kind: "at"; time: string }> | Readonly<{ kind: "none" }> | Readonly<{ kind: "unknown" }>;
}>;

type RetentionDecision =
  | Readonly<{ kind: "keep"; names: ReadonlySet<string> }>
  | Readonly<{ kind: "uncertain"; reason: string }>;

/**
 * The release folders a prune must keep: the link target, the rollback target, every started
 * release, the launcher's pin, the record's previous release root and last good release, and
 * every release `current` has named since the oldest live process started. Any reference that
 * cannot be tied to one folder makes the answer uncertain.
 */
export function releasesToKeep(releases: string, inputs: RetentionInputs): RetentionDecision {
  const linkTarget = inputs.linkTarget;
  if (linkTarget === undefined) return { kind: "uncertain", reason: "no link target" };
  const readings = [["rollback target", inputs.rollbackTarget], ["launcher pin", inputs.launcherPin], ["started releases", inputs.startedReleases],
    ["previous releases", inputs.previousReleases]] as const;
  for (const [what, reading] of readings) {
    if (reading.read === "failed") return { kind: "uncertain", reason: `the ${what} could not be read` };
  }
  const named = namedSince(inputs.flipHistory, linkTarget, inputs.oldestLiveStart);
  if (typeof named === "string") return { kind: "uncertain", reason: named };
  const optional = (reading: Reading<string | null>) => reading.read === "ok" && reading.value !== null ? [reading.value] : [];
  const listed = (reading: Reading<readonly string[]>) => reading.read === "ok" ? reading.value : [];
  const names = new Set<string>();
  for (const reference of [linkTarget, ...optional(inputs.rollbackTarget), ...optional(inputs.launcherPin), ...listed(inputs.startedReleases), ...listed(inputs.previousReleases), ...named]) {
    const name = releaseNameOf(releases, reference);
    if (name === undefined) return { kind: "uncertain", reason: `cannot tie ${reference} to one release folder` };
    names.add(name);
  }
  return { kind: "keep", names };
}

/** The canonical release folder a path lies in, or undefined when it is anywhere else, including outside `releases`. */
function releaseNameOf(releases: string, path: string): string | undefined {
  if (!win32.isAbsolute(path)) return undefined;
  const relative = win32.relative(releases, path);
  if (relative === "" || relative.startsWith("..") || win32.isAbsolute(relative)) return undefined;
  const name = relative.split(win32.sep)[0]!.toLowerCase();
  return RELEASE_FOLDER_NAME.test(name) ? name : undefined;
}

/** Each flip must start where the one before it ended, and the last must end at the live target. */
function historyGap(history: readonly ReleaseLinkFlip[], linkTarget: string): string | undefined {
  if (history.length === 0) return undefined;
  for (let index = 1; index < history.length; index += 1) {
    const from = history[index]!.from;
    if (from === null || !samePath(from, history[index - 1]!.to)) return `link history has a gap before ${history[index]!.to}`;
  }
  return samePath(history.at(-1)!.to, linkTarget) ? undefined : "link history does not end at the live target";
}

function namedSince(history: readonly ReleaseLinkFlip[], linkTarget: string, oldestLiveStart: RetentionInputs["oldestLiveStart"]): string[] | string {
  const gap = historyGap(history, linkTarget);
  if (gap !== undefined) return gap;
  if (oldestLiveStart.kind === "none") return [];
  if (oldestLiveStart.kind === "unknown") return "the oldest live process start is unknown";
  const since = Date.parse(oldestLiveStart.time);
  if (Number.isNaN(since)) return `malformed process start time ${oldestLiveStart.time}`;
  if (history.length === 0) return "no link history";
  const settled = settledBefore(history, since);
  if (settled === undefined) return "malformed link history";
  if (settled === 0 && history[0]!.from === null) return "a process started before the first flip onto the link, from a release the record does not name";
  const before = history.slice(0, settled).at(-1);
  const atStart = before === undefined ? history[0]!.from : before.to;
  const later = history.slice(settled).map(({ to }) => to);
  return atStart === null ? later : [atStart, ...later];
}

/**
 * How many leading flips surely happened before `since`; undefined when a time does not parse. Counting stops at the
 * first flip dated before the one ahead of it (a clock step back): no time from there on can be trusted.
 */
function settledBefore(history: readonly ReleaseLinkFlip[], since: number): number | undefined {
  const times = history.map(({ at }) => Date.parse(at));
  if (times.some(Number.isNaN)) return undefined;
  let settled = 0;
  // Strictly before: a start time is cut to the millisecond, so a flip at the same instant may follow it.
  while (settled < times.length && times[settled]! < since && (settled === 0 || times[settled]! >= times[settled - 1]!)) settled += 1;
  return settled;
}

/**
 * The flip history a later prune still needs: flips after the oldest live start, plus the one that set the release
 * `current` named then. Nothing alive means only the last flip is needed; an unknown start or a bad time trims nothing.
 */
export function trimFlipHistory(history: readonly ReleaseLinkFlip[], oldestLiveStart: RetentionInputs["oldestLiveStart"]): readonly ReleaseLinkFlip[] {
  if (oldestLiveStart.kind === "unknown") return history;
  if (oldestLiveStart.kind === "none") return history.slice(-1);
  const since = Date.parse(oldestLiveStart.time);
  const settled = Number.isNaN(since) ? undefined : settledBefore(history, since);
  return settled === undefined || settled === 0 ? history : history.slice(settled - 1);
}

type PruneResult = Readonly<{ removed: readonly string[]; warnings: readonly string[] }>;

/**
 * Deletes real canonical release folders that the decision does not keep. It never follows a
 * link and never touches `current`; an uncertain decision deletes nothing, and a failed delete is a warning.
 */
export function pruneReleases(releases: string, decision: RetentionDecision, fs: ReleaseLinkFileSystem = nodeReleaseLinkFileSystem): PruneResult {
  if (decision.kind === "uncertain") return { removed: [], warnings: [`Kept every release: ${decision.reason}`] };
  const removed: string[] = [], warnings: string[] = [];
  for (const name of fs.readdir(releases)) {
    if (!RELEASE_FOLDER_NAME.test(name) || decision.names.has(name)) continue;
    const path = (releases.startsWith("/") ? posix : win32).join(releases, name);
    const entry = fs.lstat(path);
    if (entry === undefined || entry.isSymbolicLink() || !entry.isDirectory()) continue;
    try { fs.removeTree(path); removed.push(name); }
    catch (error) { warnings.push(`Cannot remove ${path}: ${(error as Error).message}`); }
  }
  return { removed, warnings };
}

const RELEASE_NAMED = /cairn-[0-9a-f]{40}/giu;
const LAUNCHER_SCRIPT = /[\\/]cairn(?:-connector|-review-credential-owner)?\.mjs/iu;
const releaseNames = (text: string): string[] => (text.match(RELEASE_NAMED) ?? []).map((name) => name.toLowerCase());

/** `startedAt` is epoch milliseconds, NaN when unreadable; `command` is null when the system hides it. */
type ListedProcess = Readonly<{ command: string | null; startedAt: number; node: boolean }>;

export function releaseProcessQuery(platform: string, powerShell: () => string): Readonly<{ program: string; argumentList: string[]; environment: Record<string, string> }> {
  if (platform !== "win32") return { program: "/bin/ps", argumentList: ["-A", "-ww", "-o", "pid=,lstart=,command="], environment: { LC_ALL: "C", TZ: "UTC" } };
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$rows = @(Get-CimInstance -ClassName Win32_Process | Where-Object { $_.Name -eq 'node.exe' -or $_.CommandLine -match 'cairn' } | ForEach-Object { [ordered]@{ node = $_.Name -eq 'node.exe'; command = $_.CommandLine; started = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null }) } })",
    "[Console]::Out.Write((ConvertTo-Json -InputObject $rows -Compress))",
  ].join("; ");
  return { program: powerShell(), argumentList: ["-NoProfile", "-NonInteractive", "-Command", script], environment: {} };
}

/** Throws on anything but a complete, non-empty list: a partial one could hide a process that runs a release. */
function parseProcessList(platform: string, output: string): ListedProcess[] {
  let rows: ListedProcess[];
  if (platform === "win32") {
    const parsed = JSON.parse(output) as { node: boolean; command: string | null; started: string | null }[];
    rows = parsed.map(({ node, command, started }) => ({ node, command: command || null, startedAt: Date.parse(started ?? "") }));
  } else {
    rows = output.split("\n").filter((line) => line.trim() !== "").map((line) => {
      const row = /^\s*\d+\s+\w{3}\s+(\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(.+)$/u.exec(line);
      if (row === null) throw new Error("unexpected process line");
      return { node: false, command: row[2]!, startedAt: Date.parse(`${row[1]!} UTC`) };
    });
  }
  if (rows.length === 0) throw new Error("empty process list");
  return rows;
}

/** Every release name in the files that exist. A named file may itself be a link; any other failure throws. */
function namedInFiles(paths: readonly string[]): string[] {
  return paths.flatMap((path) => nodeFs.statSync(path, { throwIfNoEntry: false })?.isFile() === true ? releaseNames(nodeFs.readFileSync(path, "utf8")) : []);
}

/** The folder's own matching files. No link and no subfolder is entered: a Codex profile links to sign-ins and transcripts. */
function filesIn(folder: string, pattern: RegExp): string[] {
  if (nodeFs.statSync(folder, { throwIfNoEntry: false }) === undefined) return [];
  return nodeFs.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile() && pattern.test(entry.name)).map((entry) => join(folder, entry.name));
}

/**
 * The jobs behind the start links packages/host-service/src/launchd-start.ts writes: neither the service file nor its
 * link names a release. A link that leads nowhere throws, since the release it stood for is then unknown.
 */
function startDefinitions(services: string): string[] {
  if (nodeFs.statSync(services, { throwIfNoEntry: false }) === undefined) return [];
  // A killed update can leave a half-made folder or link; its name begins with a dot.
  const named = (folder: string) => nodeFs.readdirSync(folder).filter((name) => !name.startsWith("."));
  return named(services).flatMap((label) => {
    for (const link of ["current", "confirmed"].map((name) => join(services, label, name))) {
      if (nodeFs.lstatSync(link, { throwIfNoEntry: false }) !== undefined && nodeFs.statSync(join(link, "service.plist"), { throwIfNoEntry: false }) === undefined) {
        throw new Error(`${link} leads to no service`);
      }
    }
    return named(join(services, label)).map((folder) => join(services, label, folder, "service.plist"));
  });
}

function referenceFiles(platform: string, environment: NodeJS.ProcessEnv, home: string, tools: string, bin: string, launchDaemons: string): string[] {
  const configHome = environment.XDG_CONFIG_HOME || join(home, ".config");
  const config = join(configHome, "cairn", "config.json");
  const codexHomes = [environment.CODEX_HOME || join(home, ".codex")];
  if (nodeFs.existsSync(config)) {
    const configured = (JSON.parse(nodeFs.readFileSync(config, "utf8")) as { connector?: { transcript?: { codexHome?: unknown } } }).connector?.transcript?.codexHome;
    if (typeof configured === "string") codexHomes.push(configured);
  }
  // Launch files can outlive the install record.
  const launchFolder = platform === "darwin" ? join(home, "Library", "LaunchAgents") : platform === "linux" ? join(configHome, "systemd", "user") : undefined;
  const record = installRecordPath({ ...environment, HOME: home }, home);
  return [
    record, config, join(home, ".config", "aidb-corpus", "config.json"), join(tools, "checkout.json"),
    ...["cairn", "cairn-connector", "cairn-review-credential-owner"].map((name) => join(bin, `${name}.mjs`)),
    join(environment.CLAUDE_CONFIG_DIR || home, ".claude.json"),
    // Written out here because the bootstrap can't load the connector's configFile before the build.
    join(home, ".gemini", "config", "mcp_config.json"),
    ...codexHomes.flatMap((codex) => [join(codex, "config.toml"), join(codex, "hooks.json"), ...filesIn(join(codex, ".cairn-profile"), /^dispatch.*\.mjs$|\.json$/u)]),
    ...(launchFolder === undefined ? [] : filesIn(launchFolder, /cairn/iu)),
    ...(platform === "darwin" ? [...filesIn(launchDaemons, /cairn/iu), ...startDefinitions(join(dirname(record), "services"))] : []),
  ];
}

/** The launcher as it was before this upgrade rewrote it; `names` is undefined when it cannot say which release it ran. */
export type OldLauncher = Readonly<{ writtenAt: number; names: readonly string[] | undefined }>;

export function readOldLauncher(path: string): OldLauncher {
  try {
    const entry = nodeFs.statSync(path, { throwIfNoEntry: false });
    if (entry === undefined) return { writtenAt: Number.NaN, names: [] };
    const names = releaseNames(nodeFs.readFileSync(path, "utf8"));
    return { writtenAt: entry.mtimeMs, names: names.length === 0 ? undefined : names };
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
    return { writtenAt: Number.NaN, names: undefined };
  }
}

export type UpgradePrune = Readonly<{
  platform: string; environment: NodeJS.ProcessEnv; home: string; tools: string; bin: string;
  /** The release this upgrade installed, and the one the build record named before it. */
  checkout: string; previous: string | undefined;
  launcher: OldLauncher;
  listProcesses: () => Promise<string>;
  launchDaemons?: string;
  fs?: ReleaseLinkFileSystem;
}>;

/**
 * Deletes release folders after a Mac, Linux or member upgrade, keeping the live one, the previous one and any a
 * file or process names. Returns the lines to print; it never throws, so a delete cannot fail an install.
 */
export async function pruneAfterUpgrade(inputs: UpgradePrune): Promise<readonly string[]> {
  // A rerun of the same release no longer knows the previous one.
  if (inputs.previous === undefined || inputs.previous === inputs.checkout) return [];
  try {
    const home = inputs.environment.HOME || inputs.environment.USERPROFILE || inputs.home;
    if (inputs.platform === "win32") {
      // A Windows host prunes by its release link.
      const record = installRecordPath({ ...inputs.environment, HOME: home }, home);
      if (nodeFs.existsSync(record) && !("member" in (JSON.parse(nodeFs.readFileSync(record, "utf8")) as object))) return [];
    }
    // The build record is written before the launcher, so a failed launcher write leaves it ahead of what `cairn` ran.
    if (inputs.launcher.names === undefined) return ["Kept old releases: the old launcher names no release"];
    const folder = join(inputs.tools, "releases");
    if (!nodeFs.lstatSync(folder).isDirectory()) return ["Kept old releases: the releases folder is not a real folder"];
    const releases = nodeFs.realpathSync.native(folder);
    const named = [...inputs.launcher.names, ...namedInFiles(referenceFiles(inputs.platform, inputs.environment, home, inputs.tools, inputs.bin,
      inputs.launchDaemons ?? "/Library/LaunchDaemons"))];
    for (const { command, startedAt, node } of parseProcessList(inputs.platform, await inputs.listProcesses())) {
      const running = releaseNames(command ?? "");
      named.push(...running);
      // A process that started after the old launcher was written runs the previous or the live release.
      const hidden = running.length === 0 && (command === null ? node : LAUNCHER_SCRIPT.test(command));
      if (hidden && !(startedAt > inputs.launcher.writtenAt)) return ["Kept old releases: a process from before this upgrade may still use one"];
    }
    const decision = releasesToKeep(releases, {
      linkTarget: inputs.checkout, rollbackTarget: { read: "ok", value: null }, launcherPin: { read: "ok", value: null },
      startedReleases: { read: "ok", value: named.map((name) => join(releases, name)) },
      previousReleases: { read: "ok", value: releaseNames(inputs.previous).map((name) => join(releases, name)) },
      flipHistory: [], oldestLiveStart: { kind: "none" },
    });
    return pruneReleases(releases, decision, inputs.fs).warnings;
  } catch (error) {
    // A parse error quotes the text it read, which can be a file that holds keys.
    const reason = error instanceof SyntaxError ? "a file or the process list is not readable" : (error as Error).message;
    return [`Kept old releases: ${reason}`];
  }
}

/**
 * Whether a host install record names `release`, in any string at any depth. Over-reporting is
 * safe: the caller refuses to replace a referenced release.
 */
export function recordNamesRelease(record: unknown, release: string): boolean {
  const needle = win32.normalize(release).toLowerCase().replace(/\\$/u, "");
  const names = (text: string): boolean => {
    const haystack = text.replaceAll("/", "\\").toLowerCase();
    for (let index = haystack.indexOf(needle); index !== -1; index = haystack.indexOf(needle, index + 1)) {
      if (!/[a-z0-9._-]/u.test(haystack[index + needle.length] ?? "")) return true;
    }
    return false;
  };
  const visit = (value: unknown): boolean => {
    if (typeof value === "string") return names(value);
    if (typeof value === "object" && value !== null) return Object.values(value).some(visit);
    return false;
  };
  return visit(record);
}

/** The install record in the folder resolveFleetStatePath uses; the bootstrap cannot load the config module before the build. */
export function installRecordPath(environment: Readonly<{ HOME?: string; XDG_STATE_HOME?: string }> | undefined, home: string | undefined): string {
  const state = environment?.XDG_STATE_HOME || join(environment?.HOME ?? home ?? "", ".local", "state");
  if (!isAbsolute(state)) throw new Error("Cairn state location must be absolute.");
  return join(state, "cairn", "install-record.json");
}

/**
 * Refuses to replace a release folder a Windows host may run from or roll back to: the one
 * `current` names, or one the host install record names. A member record or no record allows it.
 */
export function refuseReleaseReplacement(inputs: Readonly<{ platform: string; releases: string; release: string; recordPath: string }>, fs: ReleaseLinkFileSystem = nodeReleaseLinkFileSystem): void {
  if (inputs.platform !== "win32") return;
  const link = readReleaseLink(inputs.releases, fs);
  if (link.kind === "link" && samePath(link.target, fs.realpath(inputs.release))) throw new ReleaseLinkError(`Cannot replace the live release: ${inputs.release}`);
  if (fs.lstat(inputs.recordPath) === undefined) return;
  let record: unknown;
  try { record = JSON.parse(fs.readText(inputs.recordPath)); }
  catch { throw new ReleaseLinkError(`Cannot read the install record: ${inputs.recordPath}`); }
  if (typeof record === "object" && record !== null && "member" in record) return;
  if (recordNamesRelease(record, inputs.release) || recordNamesRelease(record, fs.realpath(inputs.release))) throw new ReleaseLinkError(`Cannot replace a release the host install uses: ${inputs.release}`);
}
