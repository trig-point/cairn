import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { monotonicNowMs } from "@cairn/herdr-client";
import type { DaemonFeedSource, RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";
import type { LaunchRouteOutcome } from "../actions/launch-flags.ts";
import { errorText, writeFileDurably } from "../durable-write.ts";
import type { WindowsPrivacy } from "./windows-privacy.ts";

/**
 * A settings file is named for its pane, reversibly, so a restarted connector knows whose it is, and
 * for its launch attempt, so a second start on a busy pane never touches the running agent's file.
 */
const SETTINGS_FILE = /^claude-((?:[0-9a-f]{2}){1,120})-[0-9a-f]{12}\.json$/u;

/** Beside a settings file, so a restarted connector still knows the agent after its pane ID changed. */
export const AGENT_RECORD = ".agent";

/** A typed `claude` can wait behind a slow shell (CAI-4477), so listings cannot remove a file during this grace period. */
const SETTINGS_READ_GRACE_MS = 5 * 60_000;

/** The pane a settings file was written for, or nothing for another kind of file. */
export function settingsFilePane(name: string): string | undefined {
  const pane = SETTINGS_FILE.exec(name)?.[1];
  return pane === undefined ? undefined : Buffer.from(pane, "hex").toString("utf8");
}

export type ClaudeSettingsFilesOptions = Readonly<{
  routeDirectory: string;
  platform?: NodeJS.Platform;
  windowsPrivacy?: WindowsPrivacy;
  now?: () => number;
  onDiagnostic?: (message: string) => void;
}>;

type AgentRecord = Readonly<{ terminalId: string; sessionId?: string }>;

type SettingsFile = {
  paneId: string; settledAtMs: number | undefined; seen: boolean; missed: number; onRemove?: (removed?: boolean) => void;
  agent?: AgentRecord; savedRecord?: string; saveFailureSaid?: boolean;
};

/** Where the connector writes the settings files it passes to Claude outside the gateway route. */
export function claudeSettingsDirectory(stateRoot: string): string {
  return join(stateRoot, "claude-settings");
}

export class ClaudeSettingsFiles {
  private readonly options: ClaudeSettingsFilesOptions;
  private readonly platform: NodeJS.Platform;
  private readonly settingsFiles = new Map<string, SettingsFile>();
  private readonly now: () => number;
  private privateDirectory: string | undefined;

  public constructor(options: ClaudeSettingsFilesOptions) {
    this.options = options;
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? monotonicNowMs;
  }

  // File paths survive npm PowerShell shims that strip quotes from inline JSON.
  public async launch(paneId: string, settings: Readonly<Record<string, unknown>>, pin = false): Promise<LaunchRouteOutcome> {
    if (!await this.ensurePrivateDirectory()) return { accepted: false, reason: "Claude settings directory is not private" };
    const name = this.writeSettingsFile(paneId, settings);
    if (name === undefined) return { accepted: false, reason: "Invalid Claude settings filename" };
    const outcome = await this.settingsOutcome(name, pin ? settings : undefined);
    return outcome ?? { accepted: false, reason: "Claude settings file is not private" };
  }

  /** Undefined when a pinned Windows file fails its ACL check; the file is removed. */
  protected async settingsOutcome(name: string, pinned?: Readonly<Record<string, unknown>>): Promise<LaunchRouteOutcome | undefined> {
    const path = join(this.options.routeDirectory, name);
    const expected = pinned === undefined ? undefined : Buffer.from(`${JSON.stringify(pinned)}\n`);
    let windowsFile: string | undefined;
    if (expected !== undefined && this.platform === "win32") {
      windowsFile = await this.privateWindowsFile(path);
      if (windowsFile === undefined) {
        this.removeFile(name);
        return undefined;
      }
    }
    return {
      accepted: true, flags: ["--settings", path],
      ...(expected === undefined ? {} : { verifySettings: () => this.verifySettings(path, expected, windowsFile) }),
      release: () => this.removeFile(name),
      settle: () => {
        const file = this.settingsFiles.get(name);
        if (file !== undefined) file.settledAtMs = this.now();
      },
    };
  }

  /**
   * Windows has no owner uid or mode bits, so the file's DACL is checked once here and the identity of the
   * checked file is returned; verifySettings then requires that same file, which the private directory guards.
   */
  private async privateWindowsFile(path: string): Promise<string | undefined> {
    const before = regularFileIdentity(path);
    if (before === undefined || this.options.windowsPrivacy === undefined || !await this.options.windowsPrivacy.fileIsPrivate(path)) return undefined;
    return regularFileIdentity(path) === before ? before : undefined;
  }

  private verifySettings(path: string, expected: Buffer, windowsFile?: string): void {
    if (this.privateDirectory === undefined || this.privateDirectory !== directoryIdentity(this.options.routeDirectory)) {
      throw new Error("Claude settings directory changed.");
    }
    const windows = this.platform === "win32";
    // Windows has no O_NOFOLLOW, so a link is refused by lstat and the opened file must be the ACL-checked one.
    if (windows && (windowsFile === undefined || regularFileIdentity(path) !== windowsFile)) throw new Error("Claude launch settings changed.");
    const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = fstatSync(descriptor, { bigint: true });
      const owned = windows
        ? `${String(info.dev)}:${String(info.ino)}` === windowsFile
        : info.uid === BigInt(process.getuid?.() ?? -1) && (info.mode & 0o777n) === 0o600n;
      if (!info.isFile() || !owned || info.nlink !== 1n ||
        info.size !== BigInt(expected.length) || !readFileSync(descriptor).equals(expected)) {
        throw new Error("Claude launch settings changed.");
      }
    } finally {
      closeSync(descriptor);
    }
  }

  public tapFeed(source: DaemonFeedSource): DaemonFeedSource {
    return {
      nodeId: source.nodeId,
      ...(source.heartbeatIntervalMs === undefined ? {} : { heartbeatIntervalMs: source.heartbeatIntervalMs }),
      ...(source.refresh === undefined ? {} : { refresh: source.refresh.bind(source) }),
      subscribe: (listener, lifecycle) => source.subscribe((event) => {
        this.observe(event);
        listener(this.marked(event));
      }, lifecycle),
    };
  }

  /**
   * Keeps recovered files until their panes leave the feed. A recovered file has no history, so it counts
   * as seen. Its grace runs from its mtime (or in full if unreadable), so a restart does not re-arm it.
   */
  public recover(): void {
    const nowMs = this.now();
    for (const name of this.settingsNames()) {
      const path = join(this.options.routeDirectory, name);
      if (name.endsWith(AGENT_RECORD)) {
        if (modifiedAtMs(path.slice(0, -AGENT_RECORD.length)) === undefined) rmSync(path, { force: true });
        continue;
      }
      const paneId = SETTINGS_FILE.exec(name)?.[1];
      if (paneId === undefined) {
        rmSync(path, { force: true });
        continue;
      }
      const adopted = this.adopt?.(path);
      if (adopted === "retire") {
        this.deleteFiles(name);
        continue;
      }
      const ageMs = Math.min(Math.max(Date.now() - (modifiedAtMs(path) ?? Date.now()), 0), SETTINGS_READ_GRACE_MS);
      const record = this.readAgentRecord(`${path}${AGENT_RECORD}`);
      this.settingsFiles.set(name, { paneId: record?.paneId ?? Buffer.from(paneId, "hex").toString("utf8"), settledAtMs: nowMs - ageMs, seen: true, missed: 0,
        ...(record === undefined ? {} : { agent: record.agent }),
        ...(adopted === undefined ? {} : { onRemove: adopted }) });
    }
  }

  /** Subclass policy for a recovered file: remove it now, or the cleanup to run when it is removed. */
  protected adopt?(path: string): "retire" | ((removed?: boolean) => void) | undefined;

  protected filePanes(): readonly (readonly [name: string, paneId: string])[] {
    return [...this.settingsFiles].map(([name, file]) => [name, file.paneId] as const);
  }

  /** Subclass policy: the event as the feed carries it on. */
  protected marked(event: RawFeedEvent): RawFeedEvent {
    return event;
  }

  public observe(event: RawFeedEvent): void {
    if (event.event === "pane.closed" || event.event === "pane.exited") {
      const paneId = event.data.pane_id;
      for (const [name, file] of this.settingsFiles) if (file.settledAtMs !== undefined && file.paneId === paneId) this.removeFile(name);
    } else if (event.event === "agent.list") {
      this.listed(event.agents);
    }
  }

  /**
   * Before Claude is seen, only a `claude` row counts as the launch: a shell integration's agent,
   * such as kiro-cli, can hold the pane first. Once seen, any row in its terminal keeps the file. After
   * the grace, two listings in a row without it cover a launch that settled after the first was requested.
   */
  private listed(agents: readonly RawAgentSnapshot[]): void {
    const nowMs = this.now();
    for (const [name, file] of this.settingsFiles) {
      if (file.settledAtMs === undefined) continue;
      const row = agentRow(agents, file);
      if (row !== undefined) {
        file.paneId = row.pane_id;
        if (row.agent === "claude") {
          file.seen = true;
          const sessionId = row.agent_session?.value ?? file.agent?.sessionId;
          file.agent = { terminalId: row.terminal_id, ...(sessionId === undefined ? {} : { sessionId }) };
        }
        this.save(name, file);
      }
      if (file.seen && row !== undefined) {
        file.missed = 0;
      } else if (nowMs - file.settledAtMs >= SETTINGS_READ_GRACE_MS && ++file.missed >= 2) {
        this.removeFile(name);
      }
    }
  }

  /** Writes what changed, and tries again on the next listing until it is on disk. */
  private save(name: string, file: SettingsFile): void {
    if (file.agent === undefined) return;
    const record = JSON.stringify({ ...file.agent, paneId: file.paneId });
    if (record === file.savedRecord) return;
    const written = writeFileDurably(join(this.options.routeDirectory, `${name}${AGENT_RECORD}`), record, 0o600);
    if (written.written) {
      file.savedRecord = record;
    } else if (file.saveFailureSaid !== true) {
      file.saveFailureSaid = true;
      this.options.onDiagnostic?.(`A Claude lane's terminal could not be saved, so a move and a connector restart would lose its settings: ${written.error}`);
    }
  }

  /** Recreated and reverified whenever the directory is not the one last verified, so a swap is caught. */
  protected async ensurePrivateDirectory(): Promise<boolean> {
    const directory = this.options.routeDirectory;
    if (this.privateDirectory !== undefined && this.privateDirectory === directoryIdentity(directory)) return true;
    this.privateDirectory = undefined;
    if (this.platform === "win32") {
      if (this.options.windowsPrivacy === undefined || !await this.options.windowsPrivacy.makePrivateDirectory(directory)) return false;
    } else {
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        if (!lstatSync(directory).isDirectory()) return false;
        chmodSync(directory, 0o700);
        const stats = lstatSync(directory);
        if (!stats.isDirectory() || (stats.mode & 0o077) !== 0 || stats.uid !== process.getuid?.()) return false;
      } catch {
        return false;
      }
    }
    this.privateDirectory = directoryIdentity(directory);
    return this.privateDirectory !== undefined;
  }

  private settingsNames(): readonly string[] {
    try {
      return readdirSync(this.options.routeDirectory);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  protected settingsName(paneId: string): string {
    return `claude-${Buffer.from(paneId, "utf8").toString("hex")}-${randomBytes(6).toString("hex")}.json`;
  }

  protected writeSettingsFile(paneId: string, settings: Readonly<Record<string, unknown>>, onRemove?: (removed?: boolean) => void,
    name: string = this.settingsName(paneId)): string | undefined {
    if (!SETTINGS_FILE.test(name)) return undefined;
    const path = join(this.options.routeDirectory, name);
    const staging = `${path}.${process.pid}.tmp`;
    writeFileSync(staging, `${JSON.stringify(settings)}\n`, { mode: 0o600, flag: "w" });
    renameSync(staging, path);
    this.settingsFiles.set(name, { paneId, settledAtMs: undefined, seen: false, missed: 0, ...(onRemove === undefined ? {} : { onRemove }) });
    return name;
  }

  /** Releases what each file holds open but keeps the files, so a restarted connector adopts them. */
  public stop(): void {
    for (const file of this.settingsFiles.values()) file.onRemove?.();
    this.settingsFiles.clear();
  }

  private removeFile(name: string): void {
    const file = this.settingsFiles.get(name);
    if (file === undefined) return;
    this.settingsFiles.delete(name);
    file.onRemove?.(true);
    this.deleteFiles(name);
  }

  private readAgentRecord(path: string): Readonly<{ agent: AgentRecord; paneId?: string }> | undefined {
    try {
      const { terminalId, sessionId, paneId } = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      if (typeof terminalId !== "string") return undefined;
      return {
        agent: { terminalId, ...(typeof sessionId === "string" ? { sessionId } : {}) },
        ...(typeof paneId === "string" ? { paneId } : {}),
      };
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.options.onDiagnostic?.(`A Claude lane's saved terminal could not be read: ${errorText(error)}`);
      }
      return undefined;
    }
  }

  private deleteFiles(name: string): void {
    rmSync(join(this.options.routeDirectory, name), { force: true });
    rmSync(join(this.options.routeDirectory, `${name}${AGENT_RECORD}`), { force: true });
  }

}

/**
 * A move changes the pane ID and keeps the terminal, so a known agent is followed by its terminal.
 * A Herdr handoff changes the terminal and keeps the pane ID: there only a known, different session
 * ends it, because a file removed too early cuts off a running agent.
 */
function agentRow(agents: readonly RawAgentSnapshot[], file: SettingsFile): RawAgentSnapshot | undefined {
  const known = file.agent;
  const inPane = agents.filter((agent) => agent.pane_id === file.paneId);
  if (known === undefined) return inPane.find((agent) => agent.agent === "claude") ?? inPane[0];
  return agents.find((agent) => agent.terminal_id === known.terminalId)
    ?? inPane.find((agent) => known.sessionId === undefined || (agent.agent_session?.value ?? known.sessionId) === known.sessionId);
}

function directoryIdentity(path: string): string | undefined {
  try {
    const stats = lstatSync(path);
    return stats.isDirectory() ? `${String(stats.dev)}:${String(stats.ino)}` : undefined;
  } catch {
    return undefined;
  }
}

function regularFileIdentity(path: string): string | undefined {
  try {
    const stats = lstatSync(path, { bigint: true });
    return stats.isFile() && stats.nlink === 1n ? `${String(stats.dev)}:${String(stats.ino)}` : undefined;
  } catch {
    return undefined;
  }
}

function modifiedAtMs(path: string): number | undefined {
  try {
    return lstatSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}
