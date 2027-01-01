/**
 * The capture a kill takes before its close (CAI-2039): the pane's process tree, read from the
 * whole process table and rooted at the pane's shell, with the agent picked out of the daemon's
 * foreground list. Only the connector holds argv, so identity and labels are decided here and only
 * basenames and labels cross the wire.
 *
 * Uses no built workspace packages, so the probe can run it without a build.
 */
import { isWindowsAgyInstall } from "./windows-agy-install.ts";
import { userInfo } from "node:os";
import { isAbsolute, posix } from "node:path";
import type { ProcessTableRead, ProcessTableRow } from "./process-table.ts";
import { windowsMuseIdentity } from "./process-table-rows.ts";

export type CaptureAgentKind = import("@cairn/contract").SupportedAgentKind | "unknown";
export type IdentityPlatform = "mac" | "windows" | "other";

type ForegroundProcess = Readonly<{
  pid: number;
  name: string | undefined;
  argv: readonly string[];
}>;

export type PaneProcessInfo = Readonly<{
  shellPid: number | undefined;
  foreground: readonly ForegroundProcess[];
}>;

type CapturedIdentity =
  | Readonly<{ kind: "valid"; startedAtMs: number; state: string | undefined; basename: string }>
  | Readonly<{ kind: "unread"; reason: string; basename: string | undefined }>;

type ProcessLabel =
  | "agent"
  | "launcher"
  | "started-by-agent"
  | "other-process-in-pane"
  | "relationship-unknown";

type CapturedProcess = Readonly<{
  foregroundName?: string;
  pid: number;
  parentPid: number;
  identity: CapturedIdentity;
  label: ProcessLabel;
}>;

type AgentIdentification =
  | Readonly<{ kind: "identified"; pid: number; provider?: "antigravity" }>
  | Readonly<{
      kind: "unknown";
      reason: "unknown-kind" | "no-agent-entry" | "no-match" | "several-matches" | "outside-tree";
    }>;

type CaptureUnobservedReason =
  | "no-shell-pid"
  | "unread-parent-chain"
  | "duplicate-pid"
  | "shell-not-valid"
  | "parent-cycle"
  | "too-many-processes"
  | "agent-unread";

/** A member known before the capture turned out undecidable; never classified. */
type DiagnosticProcess = Readonly<{ pid: number; parentPid: number }>;

export type ProcessCapture =
  | Readonly<{
      status: "observed";
      shellPid: number;
      agent: AgentIdentification;
      processes: readonly CapturedProcess[];
    }>
  | Readonly<{
      status: "unobserved";
      reason: CaptureUnobservedReason;
      diagnostic: readonly DiagnosticProcess[];
    }>;

export function identityPlatformFor(platform: NodeJS.Platform): IdentityPlatform {
  if (platform === "darwin") {
    return "mac";
  }
  return platform === "win32" ? "windows" : "other";
}

/** Reads the daemon's `process_info` record leniently: a field it cannot read is simply absent. */
export function paneProcessInfoFrom(processInfo: Readonly<Record<string, unknown>>): PaneProcessInfo {
  const shellPid = positiveInteger(processInfo.shell_pid);
  const listed = Array.isArray(processInfo.foreground_processes) ? processInfo.foreground_processes : [];
  const foreground: ForegroundProcess[] = [];
  for (const entry of listed) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const pid = positiveInteger(record.pid);
    if (pid === undefined) {
      continue;
    }
    const argv = Array.isArray(record.argv)
      ? record.argv.filter((argument): argument is string => typeof argument === "string")
      : [];
    foreground.push({ pid, name: typeof record.name === "string" ? record.name : undefined, argv });
  }
  return { shellPid, foreground };
}

/**
 * Validity first: any ancestry the table cannot decide makes the whole capture unobserved, because
 * an undecidable row could be a member of the tree, and a tree missing a member would later read as
 * a pane with nothing left running.
 *
 * `capturedAtMs` is a wall time no later than the table read, and `startResolutionMs` is the table's
 * start-time unit.
 */
export function captureProcessTree(options: Readonly<{
  processInfo: PaneProcessInfo;
  rows: readonly ProcessTableRow[];
  agentKind: CaptureAgentKind;
  verifiedGeminiPid?: number | undefined;
  /** A parent Herdr doesn't list, known from its launch claim. */
  launcherPid?: number | undefined;
  platform: IdentityPlatform;
  maxProcesses: number;
  capturedAtMs: number;
  startResolutionMs: number;
}>): ProcessCapture {
  const { processInfo, rows, maxProcesses } = options;
  const shellPid = processInfo.shellPid;
  if (shellPid === undefined) {
    return unobserved("no-shell-pid", []);
  }
  const rowsByPid = new Map<number, ProcessTableRow>();
  const childrenByParent = new Map<number, number[]>();
  let unreadAncestry = false;
  let duplicatePid = false;
  for (const row of rows) {
    if (row.pid === undefined || row.parentPid === undefined) {
      unreadAncestry = true;
      continue;
    }
    if (rowsByPid.has(row.pid)) {
      duplicatePid = true;
      continue;
    }
    rowsByPid.set(row.pid, row);
    const siblings = childrenByParent.get(row.parentPid) ?? [];
    siblings.push(row.pid);
    childrenByParent.set(row.parentPid, siblings);
  }

  const walked = walkTree(shellPid, rowsByPid, childrenByParent, maxProcesses, options.platform === "windows");
  const diagnostic = walked.members.map((pid) => ({
    pid,
    parentPid: rowsByPid.get(pid)?.parentPid ?? 0,
  })).filter((member) => rowsByPid.has(member.pid));
  if (unreadAncestry) {
    return unobserved("unread-parent-chain", diagnostic);
  }
  if (duplicatePid) {
    return unobserved("duplicate-pid", diagnostic);
  }
  if (rowsByPid.get(shellPid)?.kind !== "valid") {
    return unobserved("shell-not-valid", diagnostic);
  }
  if (walked.stop !== undefined) {
    return unobserved(walked.stop, diagnostic);
  }

  const members = new Set(walked.members);
  const agent = identifyAgent(processInfo.foreground, options.agentKind, options.platform, members, rowsByPid, shellPid, options.verifiedGeminiPid);
  if (agent.kind === "identified" && rowsByPid.get(agent.pid)?.kind !== "valid") {
    return unobserved("agent-unread", diagnostic);
  }
  const launcherPids = new Set(processInfo.foreground
    .filter((process) => isLauncher(process, options.agentKind, options.platform))
    .map((process) => process.pid));
  if (options.launcherPid !== undefined && members.has(options.launcherPid)) launcherPids.add(options.launcherPid);
  const processes = walked.members.map((pid): CapturedProcess => {
    const row = rowsByPid.get(pid) as ProcessTableRow & { pid: number; parentPid: number };
    const foregroundName = processInfo.foreground.find((process) => process.pid === pid)?.name;
    return {
      pid,
      parentPid: row.parentPid,
      ...(foregroundName === undefined || foregroundName.length === 0 ? {} : { foregroundName }),
      identity: capturedIdentity(row, options.capturedAtMs, options.startResolutionMs),
      label: labelFor(pid, agent, launcherPids, rowsByPid, shellPid),
    };
  });
  return { status: "observed", shellPid, agent, processes };
}

/** Windows keeps a child's original parent PID even after that number is reused. */
export function switchWindowsBranch(tree: Extract<ProcessCapture, { status: "observed" }>, rootPid: number):
  readonly Readonly<{ pid: number; startedAtMs: number }>[] | "outside" | undefined {
  const byPid = new Map(tree.processes.map((member) => [member.pid, member]));
  const parents = new Set<number>();
  let root = byPid.get(rootPid);
  while (root !== undefined && root.pid !== tree.shellPid) {
    const parent = byPid.get(root.parentPid);
    if (parent?.identity.kind !== "valid" || root.identity.kind !== "valid" || root.identity.startedAtMs < parent.identity.startedAtMs) return undefined;
    parents.add(parent.pid);
    root = parent;
  }
  if (root?.pid !== tree.shellPid || parents.size === 0) return undefined;
  const allowed = new Set([rootPid]);
  const descendants: { pid: number; startedAtMs: number }[] = [];
  for (const member of tree.processes) {
    if (parents.has(member.pid) || member.pid === rootPid) continue;
    if (!allowed.has(member.parentPid)) return "outside";
    const parent = byPid.get(member.parentPid);
    if (parent?.identity.kind !== "valid" || member.identity.kind !== "valid"
      || member.identity.startedAtMs < parent.identity.startedAtMs) return undefined;
    allowed.add(member.pid);
    descendants.push({ pid: member.pid, startedAtMs: member.identity.startedAtMs });
  }
  return descendants;
}

/**
 * A member alive at the capture dies after it, so its replacement starts after it too; the two
 * starts can round to the same value only when the member started within two units of the capture,
 * because both platforms truncate.
 */
function capturedIdentity(row: ProcessTableRow, capturedAtMs: number, startResolutionMs: number): CapturedIdentity {
  if (row.kind !== "valid") {
    return { kind: "unread", reason: row.reason, basename: row.basename };
  }
  if (row.startedAtMs > capturedAtMs - 2 * startResolutionMs) {
    return { kind: "unread", reason: "started-within-resolution-of-capture", basename: row.basename };
  }
  return { kind: "valid", startedAtMs: row.startedAtMs, state: row.state, basename: row.basename };
}

/**
 * The captured members a later read still shows as the same process: the same pid with the same
 * start time. The report keeps a child that may hold a reused parent pid, but this needs proof:
 * each member must have started no earlier than its parent, back to the shell. Anything
 * unconfirmed is left out, so it can only read as a survivor.
 */
export function membersStillRunning(
  capture: ProcessCapture,
  laterStart: ReadonlyMap<number, number>,
  rootPid?: number,
): readonly Readonly<{ pid: number; startedAtMs: number }>[] {
  if (capture.status !== "observed") {
    return [];
  }
  // The walk lists every parent before its children, so one pass settles ancestry.
  const provenStart = new Map<number, number>();
  for (const member of capture.processes) {
    if (member.identity.kind !== "valid") {
      continue;
    }
    const parentStart = member.pid === (rootPid ?? capture.shellPid) ? member.identity.startedAtMs : provenStart.get(member.parentPid);
    if (parentStart !== undefined && member.identity.startedAtMs >= parentStart) {
      provenStart.set(member.pid, member.identity.startedAtMs);
    }
  }
  return capture.processes.flatMap((member) => {
    const startedAtMs = provenStart.get(member.pid);
    return startedAtMs !== undefined && laterStart.get(member.pid) === startedAtMs ? [{ pid: member.pid, startedAtMs }] : [];
  });
}

function unobserved(
  reason: CaptureUnobservedReason,
  diagnostic: readonly DiagnosticProcess[],
): ProcessCapture {
  return { status: "unobserved", reason, diagnostic };
}

const REUSED_PARENT_MARGIN_MS = 5 * 60_000;

/** Herdr lists a Windows shell alone while its command runs, so only the table shows the command. */
export function windowsShellState(read: ProcessTableRead, shellPid: number):
  Readonly<{ kind: "unread" | "busy" }> | Readonly<{ kind: "idle"; basename: string }> {
  if (read.kind !== "ok" || read.rows.some(row => row.pid === undefined || row.parentPid === undefined)) return { kind: "unread" };
  const [parent, ...others] = read.rows.filter(row => row.pid === shellPid);
  if (others.length > 0 || parent?.kind !== "valid"
    || read.rows.some(row => row.parentPid === shellPid && (row.kind !== "valid" || row.startedAtMs >= parent.startedAtMs - REUSED_PARENT_MARGIN_MS))) {
    return { kind: "busy" };
  }
  return { kind: "idle", basename: parent.basename };
}

type Walk = Readonly<{
  members: readonly number[];
  stop: "parent-cycle" | "too-many-processes" | undefined;
}>;

/** Stops as soon as the count passes the cap, so an oversized tree costs no per-member work. */
function walkTree(
  shellPid: number,
  rowsByPid: ReadonlyMap<number, ProcessTableRow>,
  childrenByParent: ReadonlyMap<number, readonly number[]>,
  maxProcesses: number,
  reusedParentPids: boolean,
): Walk {
  if (!rowsByPid.has(shellPid)) {
    return { members: [], stop: undefined };
  }
  const members = [shellPid];
  const visited = new Set(members);
  for (let index = 0; index < members.length; index += 1) {
    const parent = rowsByPid.get(members[index] as number);
    for (const child of childrenByParent.get(members[index] as number) ?? []) {
      // Windows never re-parents, so a child well older than its parent holds a reused pid. Within the margin a
      // clock step could explain the order, so the child stays in and a survivor is still reported.
      const row = rowsByPid.get(child);
      if (reusedParentPids && parent?.kind === "valid" && row?.kind === "valid" && row.startedAtMs < parent.startedAtMs - REUSED_PARENT_MARGIN_MS) {
        continue;
      }
      if (visited.has(child)) {
        return { members, stop: "parent-cycle" };
      }
      visited.add(child);
      members.push(child);
      if (members.length > maxProcesses) {
        return { members, stop: "too-many-processes" };
      }
    }
  }
  return { members, stop: undefined };
}

/** Case-sensitive after slash normalization: a case difference reads as unknown, the safe side. */
function normalizedArgument(process: ForegroundProcess, index: number): string {
  return (process.argv[index] ?? "").replaceAll("\\", "/");
}

/** argv0 of an agy that a gateway launch started. */
export function isGeminiMarkerLink(path: string | undefined): boolean {
  return path !== undefined && isAbsolute(path) && /\/cairn-agent-[a-f0-9-]+-\w+\/agy$/u.test(path);
}

function isAgentEntry(process: ForegroundProcess, kind: CaptureAgentKind, platform: IdentityPlatform): boolean {
  const executable = normalizedArgument(process, 0);
  if (kind === "claude" && platform === "mac") {
    return executable.includes("/.local/share/claude/versions/");
  }
  if (kind === "claude" && platform === "windows") {
    return executable.endsWith("/@anthropic-ai/claude-code/bin/claude.exe");
  }
  if (kind === "codex" && platform === "mac") {
    return executable.includes("/@openai/codex-") && executable.endsWith("/bin/codex");
  }
  if (kind === "muse" && platform === "mac") {
    // Only the installed spellings: the launcher under .local/bin and the versioned binary beside it.
    return executable.endsWith("/.local/bin/muse")
      || /\/\.local\/bin\/muse-bin-\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u.test(executable);
  }
  if (kind === "gemini" && platform === "mac") {
    if (process.name !== "agy") return false;
    try {
      const home = userInfo().homedir;
      return posix.isAbsolute(home) && process.argv[0] === posix.join(home, ".local", "bin", "agy");
    } catch {
      return false;
    }
  }
  if (kind === "gemini" && platform === "windows") {
    return process.name?.toLowerCase() === "agy.exe"
      && isWindowsAgyInstall(executable);
  }
  return false;
}

function isLauncher(process: ForegroundProcess, kind: CaptureAgentKind, platform: IdentityPlatform): boolean {
  if (kind !== "codex") {
    return false;
  }
  if (platform === "mac") {
    return process.name === "node" && normalizedArgument(process, 1).endsWith("/.bun/bin/codex");
  }
  if (platform === "windows") {
    return process.name === "node.exe"
      && normalizedArgument(process, 1).endsWith("/@openai/codex/bin/codex.js");
  }
  return false;
}

function hasAgentEntry(kind: CaptureAgentKind, platform: IdentityPlatform): boolean {
  return (kind === "claude" && (platform === "mac" || platform === "windows"))
    || (kind === "codex" && platform === "mac")
    || (kind === "muse" && (platform === "mac" || platform === "windows"))
    || (kind === "gemini" && (platform === "mac" || platform === "windows"));
}

/** Matches a foreground entry, or on macOS a Claude or Antigravity direct child of the shell, only inside the tree. */
function identifyAgent(
  foreground: readonly ForegroundProcess[],
  kind: CaptureAgentKind,
  platform: IdentityPlatform,
  members: ReadonlySet<number>,
  rowsByPid: ReadonlyMap<number, ProcessTableRow>,
  shellPid: number,
  verifiedGeminiPid: number | undefined,
): AgentIdentification {
  if (kind === "unknown") {
    return { kind: "unknown", reason: "unknown-kind" };
  }
  if (!hasAgentEntry(kind, platform) && !(kind === "gemini" && verifiedGeminiPid !== undefined)) {
    return { kind: "unknown", reason: "no-agent-entry" };
  }
  if (kind === "muse" && platform === "windows") {
    const identity = windowsMuseIdentity(rowsByPid.values(), shellPid);
    if (identity?.kind !== "identified") return identity ?? { kind: "unknown", reason: "no-match" };
    return members.has(identity.pid) ? { kind: "identified", pid: identity.pid } : { kind: "unknown", reason: "outside-tree" };
  }
  // Herdr's foreground entry may carry no executable path (Claude, or agy started by name); ps still names the shell's child.
  const childName = platform === "mac" ? { claude: "claude", gemini: "agy" }[kind as string] : undefined;
  // A gateway agy counts only by its launch proof, and a suspended one has no foreground entry to tell it apart,
  // so an agy child counts only when its own entry shows another program path.
  const showsOwnStart = (pid: number | undefined): boolean => {
    const argv0 = foreground.find((process) => process.pid === pid)?.argv[0];
    return argv0 !== undefined && !isGeminiMarkerLink(argv0);
  };
  const namedChildren = [...rowsByPid.values()]
    .filter((row) => row.kind === "valid" && row.parentPid === shellPid && row.basename === childName
      && (kind !== "gemini" || showsOwnStart(row.pid)));
  const matches = [...new Set([...foreground
    .filter((process) => (kind === "gemini" && process.pid === verifiedGeminiPid) || isAgentEntry(process, kind, platform))
    .map((process) => process.pid), ...namedChildren.map((row) => row.pid as number)])];
  if (matches.length === 0) {
    return { kind: "unknown", reason: "no-match" };
  }
  if (matches.length > 1) {
    return { kind: "unknown", reason: "several-matches" };
  }
  const pid = matches[0] as number;
  if (!members.has(pid)) return { kind: "unknown", reason: "outside-tree" };
  return { kind: "identified", pid, ...(kind === "gemini" ? { provider: "antigravity" } : {}) };
}

function labelFor(
  pid: number,
  agent: AgentIdentification,
  launcherPids: ReadonlySet<number>,
  rowsByPid: ReadonlyMap<number, ProcessTableRow>,
  shellPid: number,
): ProcessLabel {
  if (agent.kind !== "identified") {
    return "relationship-unknown";
  }
  if (pid === agent.pid) {
    return "agent";
  }
  if (launcherPids.has(pid)) {
    return "launcher";
  }
  // Every member but the shell reaches the shell by walking up; the shell's own parents lie outside.
  const climbed = new Set<number>();
  let current = pid === shellPid ? undefined : rowsByPid.get(pid)?.parentPid;
  while (current !== undefined && !climbed.has(current)) {
    if (current === agent.pid) {
      return "started-by-agent";
    }
    if (current === shellPid) {
      break;
    }
    climbed.add(current);
    current = rowsByPid.get(current)?.parentPid;
  }
  return "other-process-in-pane";
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
