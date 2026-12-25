import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { monotonicNowMs } from "@cairn/herdr-client";
import type { DaemonFeedSource, RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";
import type { LaunchRouteOutcome } from "../actions/launch-flags.ts";
import type { WindowsPrivacy } from "./windows-privacy.ts";

/**
 * A settings file is named for its pane, reversibly, so a restarted connector knows whose it is, and
 * for its launch attempt, so a second start on a busy pane never touches the running agent's file.
 */
const SETTINGS_FILE = /^claude-((?:[0-9a-f]{2}){1,120})-[0-9a-f]{12}\.json$/u;

/** A typed `claude` can wait behind a slow shell (CAI-4477), so listings cannot remove a file during this grace period. */
const SETTINGS_READ_GRACE_MS = 5 * 60_000;

export type ClaudeSettingsFilesOptions = Readonly<{
  routeDirectory: string;
  platform?: NodeJS.Platform;
  windowsPrivacy?: WindowsPrivacy;
  now?: () => number;
}>;

type SettingsFile = { paneId: string; settledAtMs: number | undefined; seen: boolean; missed: number; onRemove?: () => void;
  /** The paid key this file's port bills, until the Claude seen on it has gone. */
  paidKey?: string; gone?: number };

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
        listener(this.observe(event));
      }, lifecycle),
    };
  }

  /**
   * Keeps recovered files until their panes leave the feed. A recovered file has no history, so it counts
   * as seen. Its grace runs from its mtime (or in full if unreadable), so a restart does not re-arm it.
   */
  public recover(): void {
    const nowMs = this.now();
    // Oldest first, so a pane's newest file stays its current one.
    const names = [...this.settingsNames()].sort((left, right) =>
      (modifiedAtMs(join(this.options.routeDirectory, left)) ?? 0) - (modifiedAtMs(join(this.options.routeDirectory, right)) ?? 0));
    for (const name of names) {
      const path = join(this.options.routeDirectory, name);
      const paneId = SETTINGS_FILE.exec(name)?.[1];
      if (paneId === undefined) {
        rmSync(path, { force: true });
        continue;
      }
      const paidKey = this.filePaidKey?.(path);
      const adopted = this.adopt?.(path);
      if (adopted === "retire") {
        rmSync(path, { force: true });
        continue;
      }
      const ageMs = Math.min(Math.max(Date.now() - (modifiedAtMs(path) ?? Date.now()), 0), SETTINGS_READ_GRACE_MS);
      this.settingsFiles.set(name, { paneId: Buffer.from(paneId, "hex").toString("utf8"), settledAtMs: nowMs - ageMs, seen: true, missed: 0,
        ...(adopted === undefined ? {} : { onRemove: adopted }), ...(paidKey === undefined ? {} : { paidKey }) });
    }
  }

  /** Subclass policy for a recovered file: remove it now, or the cleanup to run when it is removed. */
  protected adopt?(path: string): "retire" | (() => void) | undefined;

  /** Subclass policy: the paid key a recovered file's port bills. */
  protected filePaidKey?(path: string): string | undefined;

  public observe(event: RawFeedEvent): RawFeedEvent {
    if (event.event === "pane.closed" || event.event === "pane.exited") {
      const paneId = event.data.pane_id;
      for (const [name, file] of this.settingsFiles) if (file.settledAtMs !== undefined && file.paneId === paneId) this.removeFile(name);
    } else if (event.event === "agent.list") {
      this.listed(event.agents);
      return this.paid(event);
    }
    return event;
  }

  /** A pane's newest file is the port its Claude runs on, so only that file's key marks the pane. */
  private paid(event: Extract<RawFeedEvent, { event: "agent.list" }>): RawFeedEvent {
    const current = new Map<string, SettingsFile>();
    for (const file of this.settingsFiles.values()) current.set(file.paneId, file);
    const claudePanes = new Set(event.agents.filter((agent) => agent.agent === "claude").map((agent) => agent.pane_id));
    for (const file of current.values()) {
      if (file.paidKey === undefined || !file.seen) continue;
      // Two lists without it: a claude typed there later uses its own route, not this port.
      file.gone = claudePanes.has(file.paneId) ? 0 : (file.gone ?? 0) + 1;
      if (file.gone >= 2) delete file.paidKey;
    }
    return { ...event, agents: event.agents.map((agent) => {
      const file = current.get(agent.pane_id);
      const paidKey = agent.agent === "claude" && file?.settledAtMs !== undefined ? file.paidKey : undefined;
      if (paidKey === undefined) return agent;
      if (agent.agent_session?.kind === "id") this.paidSessionSeen?.(agent.agent_session.value, paidKey);
      return { ...agent, paid_key: paidKey };
    }) };
  }

  protected paidSessionSeen?(sessionId: string, paidKey: string): void;

  /**
   * Before Claude is seen, only a `claude` row counts as the launch: a shell integration's agent,
   * such as kiro-cli, can hold the pane first. Once seen, any row in the pane keeps the file. After
   * the grace, two listings in a row without it cover a launch that settled after the first was requested.
   */
  private listed(agents: readonly RawAgentSnapshot[]): void {
    const nowMs = this.now();
    const panes = new Set(agents.map((agent) => agent.pane_id));
    const claudePanes = new Set(agents.filter((agent) => agent.agent === "claude").map((agent) => agent.pane_id));
    for (const [name, file] of this.settingsFiles) {
      if (file.settledAtMs === undefined) continue;
      if (claudePanes.has(file.paneId)) file.seen = true;
      if (file.seen && panes.has(file.paneId)) {
        file.missed = 0;
      } else if (nowMs - file.settledAtMs >= SETTINGS_READ_GRACE_MS && ++file.missed >= 2) {
        this.removeFile(name);
      }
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

  protected writeSettingsFile(paneId: string, settings: Readonly<Record<string, unknown>>, onRemove?: () => void,
    paidKey?: string): string | undefined {
    const name = `claude-${Buffer.from(paneId, "utf8").toString("hex")}-${randomBytes(6).toString("hex")}.json`;
    if (!SETTINGS_FILE.test(name)) return undefined;
    const path = join(this.options.routeDirectory, name);
    const staging = `${path}.${process.pid}.tmp`;
    writeFileSync(staging, `${JSON.stringify(settings)}\n`, { mode: 0o600, flag: "w" });
    renameSync(staging, path);
    this.settingsFiles.set(name, { paneId, settledAtMs: undefined, seen: false, missed: 0, ...(onRemove === undefined ? {} : { onRemove }),
      ...(paidKey === undefined ? {} : { paidKey }) });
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
    file.onRemove?.();
    rmSync(join(this.options.routeDirectory, name), { force: true });
  }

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
