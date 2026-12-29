import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { STUCK_STARTS_SECTION_ID, supportedAgentKindFor } from "@cairn/contract";
import { ConfigResolutionError, configuredPageOrigin, loadConfig, type CairnConfig } from "@cairn/contract/config";
import type { AttemptRow, OpenAttempt } from "@cairn/contract/fleet";
import { admissionClock } from "./admission-probe.ts";
import { installWait } from "./install-progress.ts";
import { readLiveHerdrAgents, reopenCommand, reopenSettings, type LiveHerdrAgents } from "./lane-recent.ts";
import { laneCopiesPath, readLaneCopyRemoval, reopenAgentName } from "@cairn/connector";
import { loadSavedLaneAttempts, type LaneHistoryOptions } from "./lane-attempts.ts";

export const LANE_REOPEN_USAGE = "  cairn lane reopen <name> [--machine <node>] --brief <file> [--parent <name>] [--bypass] [--one-shot]\n"
  + "  Resumes a closed lane's saved session with a new brief.";

export type LaneReopenOptions = LaneHistoryOptions & Readonly<{
  print(line: string): void; warn(line: string): void;
  readLiveAgents?: (config: CairnConfig) => Promise<LiveHerdrAgents>;
}>;

type ReopenArguments = Readonly<{ name: string; machine?: string | undefined; briefPath: string; parent?: string | undefined; bypass: boolean; oneShot: boolean }>;
type ReopenableLane = AttemptRow & Readonly<{ kind: "claude" | "codex" | "gemini"; workingDirectory: string }>;
type Refusal = Readonly<{ refusal: string; pinned?: readonly (AttemptRow & Readonly<{ openAs?: OpenAttempt | undefined }>)[] }>;

function parseReopenArguments(args: readonly string[]): ReopenArguments | undefined {
  try {
    const { values, positionals, tokens } = parseArgs({
      args: [...args], strict: true, allowPositionals: true, tokens: true,
      options: { machine: { type: "string" }, brief: { type: "string" }, parent: { type: "string" }, bypass: { type: "boolean" }, "one-shot": { type: "boolean" } },
    });
    const options = tokens.filter(token => token.kind === "option");
    const name = positionals[1]?.trim();
    if (new Set(options.map(token => token.name)).size !== options.length || positionals.length !== 2 || positionals[0] !== "reopen"
      || name === undefined || name === "" || values.brief === undefined
      || Object.values(values).some(value => typeof value === "string" && value.trim() === "")) return undefined;
    return { name, machine: values.machine, briefPath: values.brief, parent: values.parent, bypass: values.bypass === true, oneShot: values["one-shot"] === true };
  } catch { return undefined; }
}

/** A host knows its web address from its tunnel, a member from its join. */
function releaseAdvice(origin: string | undefined, machine: string): string {
  return origin === undefined ? `release it with cairn lane starts clear, using the ID from cairn lane starts list --machine ${machine}`
    : `release it in Settings: ${new URL(`/settings#${STUCK_STARTS_SECTION_ID}`, origin).href}`;
}

const OPEN_REFUSALS: Readonly<Record<OpenAttempt["state"], (name: string, machine: string, advice: string) => string>> = {
  starting: (name, machine, advice) => `cairn: ${name} is still starting on ${machine}; if it is stuck, ${advice}`,
  open: (name, machine, advice) => `cairn: ${name} is still open on ${machine}; if it is stuck, ${advice}`,
  "pane-open": (name, machine) => `cairn: ${name}'s pane is still open on ${machine}; close it first`,
};

/** The newest ended row for each saved session; a session is the durable attempt a reopen resumes. */
function latestBySession(rows: readonly AttemptRow[]): AttemptRow[] {
  const latest = new Map<string, AttemptRow>();
  for (const row of rows) {
    const key = `${row.machine}\n${row.kind}\n${row.sessionId}`;
    if ((latest.get(key)?.rowid ?? -1) < row.rowid) latest.set(key, row);
  }
  return [...latest.values()].sort((left, right) => right.rowid - left.rowid);
}

const openUnderAnotherName = (open: readonly OpenAttempt[], sessionId: string): OpenAttempt | undefined =>
  open.find(attempt => attempt.sessionId === sessionId);

function chooseClosedLane(ended: readonly AttemptRow[], open: readonly OpenAttempt[], command: ReopenArguments, origin: string | undefined): ReopenableLane | Refusal {
  const named = ({ name, machine, sessionId }: Pick<OpenAttempt, "name" | "machine" | "sessionId">): boolean =>
    (command.machine === undefined || machine === command.machine)
    && (name === command.name || (sessionId !== undefined && reopenAgentName({ name, machine, sessionId }) === command.name));
  // Raw attempts are scanned before sessions collapse, so a start with no session yet still blocks the name.
  const blocking = open.filter(named).sort((left, right) => right.rowid - left.rowid)[0];
  if (blocking !== undefined) return { refusal: OPEN_REFUSALS[blocking.state](command.name, blocking.machine, releaseAdvice(origin, blocking.machine)) };
  const sessions = latestBySession(ended.filter(named));
  if (sessions.length === 0) return { refusal: `cairn: no closed lane named ${command.name}` };
  if (sessions.length > 1) {
    return { refusal: `cairn: ${command.name} matches ${String(sessions.length)} closed lanes; reopen one with:`,
      pinned: sessions.map(row => ({ ...row, openAs: openUnderAnotherName(open, row.sessionId) })) };
  }
  const lane = sessions[0]!;
  const elsewhere = openUnderAnotherName(open, lane.sessionId);
  if (elsewhere !== undefined) return { refusal: `cairn: ${command.name}'s session is still open as ${elsewhere.name} on ${elsewhere.machine}` };
  const kind = supportedAgentKindFor(lane.kind);
  if (lane.managed) return { refusal: "cairn: managed lanes cannot be reopened yet" };
  if (kind !== "claude" && kind !== "codex" && kind !== "gemini") return { refusal: `cairn: ${lane.kind} lanes cannot be reopened` };
  if (lane.workingDirectory === undefined) return { refusal: `cairn: no saved folder for ${command.name}` };
  return { ...lane, kind, workingDirectory: lane.workingDirectory };
}

// Another machine's folder and liveness are checked by its own start.
async function localRefusal(lane: ReopenableLane, config: CairnConfig, options: LaneReopenOptions): Promise<Refusal | undefined> {
  if (lane.machine !== config.daemon.nodeId) return undefined;
  if (config.connector !== undefined) {
    try {
      const line = readLaneCopyRemoval(laneCopiesPath(config.connector.paths.stateRoot, lane.machine), lane.workingDirectory);
      if (line !== undefined) return { refusal: `cairn: ${line}` };
    } catch (error) {
      options.warn(`cairn: could not read local lane copies: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!existsSync(lane.workingDirectory)) return { refusal: `cairn: folder not found: ${lane.workingDirectory}` };
  let live: LiveHerdrAgents;
  try { live = await installWait(options, "checking live lanes", options.clock ?? admissionClock, () => (options.readLiveAgents ?? readLiveHerdrAgents)(config)); }
  catch { return { refusal: "cairn: live Herdr agents unavailable" }; }
  return live.sessionIds.has(lane.sessionId) ? { refusal: `cairn: ${lane.name} is still open on ${lane.machine}` } : undefined;
}

/** Resolves `lane reopen` to the `lane start --resume` arguments for the saved attempt, or to an exit code after a refusal. */
export async function resolveLaneReopen(args: readonly string[], options: LaneReopenOptions): Promise<number | readonly string[]> {
  if (args.length === 2 && args[0] === "reopen" && args[1] === "--help") { options.print(LANE_REOPEN_USAGE); return 0; }
  const command = parseReopenArguments(args);
  if (command === undefined) { options.warn(`cairn: invalid lane reopen command\n${LANE_REOPEN_USAGE}`); return 2; }
  let config: CairnConfig;
  try { config = await (options.readConfig?.() ?? loadConfig({ environment: options.environment })); }
  catch (error: unknown) {
    options.warn(`cairn: ${error instanceof ConfigResolutionError ? error.message : "could not load Cairn config"}`);
    return 1;
  }
  const attempts = await loadSavedLaneAttempts(config, options);
  if ("error" in attempts) { options.warn(`cairn: ${attempts.error}`); return 1; }
  if (attempts.issue !== undefined) { options.warn(`cairn: ${attempts.issue.label}`); return 1; }
  if (attempts.seenIssue !== undefined) options.warn(`cairn: ${attempts.seenIssue.label}`);
  const reopenParent = (row: AttemptRow) => command.parent === undefined || command.parent === row.parentName
    ? { parentName: row.parentName, parentNode: row.parentNode } : { parentName: command.parent, parentNode: undefined };
  const refuse = (refused: Refusal): number => {
    options.warn(refused.refusal);
    for (const row of refused.pinned ?? []) {
      const kind = supportedAgentKindFor(row.kind);
      if (row.openAs !== undefined) options.print(`  ${row.sessionId} on ${row.machine}: still open as ${row.openAs.name} on ${row.openAs.machine}`);
      else if (row.managed) options.print(`  ${row.sessionId} on ${row.machine}: managed lanes cannot be reopened yet`);
      else if (kind !== "claude" && kind !== "codex" && kind !== "gemini") options.print(`  ${row.sessionId} on ${row.machine}: ${row.kind} lanes cannot be reopened`);
      else options.print(`  ${reopenCommand({ ...row, ...reopenParent(row) }, command)}`);
    }
    return 1;
  };
  const origin = attempts.source === "local" ? configuredPageOrigin(config.sidecar, config.tunnel.browserHostname) : config.connector?.uplink.browserOrigin;
  const lane = chooseClosedLane(attempts.ended, attempts.open, command, origin);
  if ("refusal" in lane) return refuse(lane);
  const local = await localRefusal(lane, config, options);
  if (local !== undefined) return refuse(local);
  const { parentName, parentNode } = reopenParent(lane);
  options.print(`One-shot: ${command.oneShot ? "yes" : "no"}`);
  return [
    "start", reopenAgentName(lane), "--machine", lane.machine, "--kind", lane.kind, "--cwd", lane.workingDirectory, "--resume", lane.sessionId, "--brief", command.briefPath,
    ...reopenSettings(lane).flags,
    ...(parentName === undefined ? [] : ["--parent", parentName]),
    ...(parentNode === undefined ? [] : ["--parent-machine", parentNode]),
    ...(command.bypass ? ["--bypass"] : []),
    ...(command.oneShot ? ["--one-shot"] : []),
  ];
}
