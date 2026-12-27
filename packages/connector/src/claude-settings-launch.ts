import { constants as fileConstants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { agentKindAcceptsEffort, type AgentEffortLevel } from "@cairn/contract";
import { CLAUDE_BYPASS_ACCEPTANCE_FIELD } from "@cairn/contract/install-receipt";

export type SettingsLaunch = Readonly<{ model?: string; effort?: AgentEffortLevel }>;

/** Where a Claude agent's settings live: its working directory and the file its `--settings` flag names, if any. */
export type ClaudeSettingsTarget = Readonly<{
  cwd: string | undefined;
  settingsFile: string | undefined;
  /** The model whose `modelSettings` entry outranks the top-level `effortLevel`. */
  model: string | undefined;
}>;

export type ClaudeSettingsReadOptions = Readonly<{
  claudeHome: string;
  onDiagnostic?: (message: string, error?: unknown) => void;
  /** Replaces the bounded file read; tests use it to stall one source. */
  readSource?: (path: string) => Promise<SettingsSourceRead>;
  /** Replaces the per-source timer; tests use it to expire one source's bound. */
  sourceDeadline?: (path: string) => SourceDeadline;
}>;

// A model name is short, printable and not a flag; an empty one would fail the sidecar's uplink parse and drop the machine's whole list.
export function plausibleModel(value: unknown): string | undefined {
  return typeof value === "string" && /^[\x21-\x7e]{1,128}$/u.test(value) && !value.startsWith("-")
    ? value
    : undefined;
}

function recordAt(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function acceptedEffort(value: unknown): AgentEffortLevel | undefined {
  return typeof value === "string" && agentKindAcceptsEffort("claude", value) ? value as AgentEffortLevel : undefined;
}

/** One settings object's effort: the model's own `modelSettings` entry, then the top-level `effortLevel`. */
export function settingsEffort(settings: unknown, model: string | undefined): AgentEffortLevel | undefined {
  const perModel = model === undefined
    ? undefined
    : acceptedEffort(recordAt(recordAt(recordAt(settings, "modelSettings"), model), "effortLevel"));
  return perModel ?? acceptedEffort(recordAt(settings, "effortLevel"));
}

export function settingsModel(settings: unknown): string | undefined {
  return plausibleModel(recordAt(settings, "model"));
}

type SettingsSource = Readonly<{ path: string; required: boolean }>;

/** Claude's own order: a `--settings` file, then the project's local and shared files, then the user's. */
function settingsSources(target: ClaudeSettingsTarget, claudeHome: string, projectFiles = true): SettingsSource[] {
  const sources: SettingsSource[] = [];
  if (target.settingsFile !== undefined) {
    if (isAbsolute(target.settingsFile)) {
      sources.push({ path: target.settingsFile, required: true });
    } else if (target.cwd !== undefined) {
      sources.push({ path: resolve(target.cwd, target.settingsFile), required: true });
    }
  }
  if (projectFiles && target.cwd !== undefined) {
    sources.push(
      { path: join(target.cwd, ".claude", "settings.local.json"), required: false },
      { path: join(target.cwd, ".claude", "settings.json"), required: false },
    );
  }
  sources.push({ path: join(claudeHome, "settings.json"), required: false });
  return sources;
}

/** One settings file read: its text, absent, or refused for a fixed reason that never quotes the file. */
export type SettingsSourceRead =
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "refused"; reason: string; error?: unknown }>;

/** A bound on one source's read; `cancel` stops its timer once the read has answered. */
type SourceDeadline = Readonly<{ expired: Promise<void>; cancel: () => void }>;

const SETTINGS_MAX_BYTES = 256 * 1024;
const SOURCE_DEADLINE_MILLISECONDS = 2_000;

/** Reads one settings path the way the package's file reader does: regular files only, capped in size. */
export async function readSettingsSource(path: string): Promise<SettingsSourceRead> {
  let fileHandle: Awaited<ReturnType<typeof open>>;
  try {
    // O_NONBLOCK keeps a FIFO from blocking open() until a writer appears; fstat then refuses it.
    fileHandle = await open(path, fileConstants.O_RDONLY | (fileConstants.O_NONBLOCK ?? 0));
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "refused", reason: "unreadable", error };
  }
  try {
    const fileStats = await fileHandle.stat();
    if (!fileStats.isFile()) {
      return { kind: "refused", reason: "is not a regular file" };
    }
    if (fileStats.size > SETTINGS_MAX_BYTES) {
      return { kind: "refused", reason: "is over the size cap" };
    }
    // One byte past the cap tells a file that grew after the stat from one that fits.
    const buffer = Buffer.alloc(SETTINGS_MAX_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await fileHandle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (result.bytesRead === 0) {
        break;
      }
      bytesRead += result.bytesRead;
    }
    return bytesRead > SETTINGS_MAX_BYTES
      ? { kind: "refused", reason: "is over the size cap" }
      : { kind: "text", text: buffer.subarray(0, bytesRead).toString("utf8") };
  } catch (error: unknown) {
    return { kind: "refused", reason: "unreadable", error };
  } finally {
    await fileHandle.close();
  }
}

function timerDeadline(): SourceDeadline {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<void>((resolveExpiry) => {
    timer = setTimeout(resolveExpiry, SOURCE_DEADLINE_MILLISECONDS);
    timer.unref();
  });
  return { expired, cancel: () => clearTimeout(timer) };
}

async function readSettingsFile(source: SettingsSource, options: ClaudeSettingsReadOptions): Promise<unknown> {
  const deadline = (options.sourceDeadline ?? timerDeadline)(source.path);
  let read: SettingsSourceRead;
  try {
    read = await Promise.race([
      (options.readSource ?? readSettingsSource)(source.path),
      deadline.expired.then((): SettingsSourceRead => ({ kind: "refused", reason: "timed out" })),
    ]);
  } finally {
    deadline.cancel();
  }
  if (read.kind === "absent") {
    // An absent project or user file is the usual case; a named `--settings` file that is gone is not.
    if (source.required) {
      options.onDiagnostic?.(`settings ${source.path} unreadable; skipped`);
    }
    return undefined;
  }
  if (read.kind === "refused") {
    options.onDiagnostic?.(`settings ${source.path} ${read.reason}; skipped`, read.error);
    return undefined;
  }
  try {
    return JSON.parse(read.text) as unknown;
  } catch {
    // The parser's message quotes the input around the bad token, and settings can hold keys.
    options.onDiagnostic?.(`settings ${source.path} is not JSON; skipped`);
    return undefined;
  }
}

export type SettingsBypass = "named" | "warns" | "none" | "unread";

/**
 * Whether Claude starts in bypass, by its flag (`flagged`) or by the settings that can: inline and file
 * `--settings` and the user's, never a project's. "warns": its warning screen, not switched off, comes first.
 */
export async function readClaudeSettingsBypass(target: Pick<ClaudeSettingsTarget, "cwd" | "settingsFile">, inline: unknown,
  flagged: boolean, options: ClaudeSettingsReadOptions): Promise<SettingsBypass> {
  let unread = false;
  const onDiagnostic = (message: string, error?: unknown) => { unread = true; options.onDiagnostic?.(message, error); };
  const files = [inline];
  for (const source of settingsSources({ ...target, model: undefined }, options.claudeHome, false)) {
    files.push(await readSettingsFile(source, { ...options, onDiagnostic }));
  }
  const named = files.some((settings) => recordAt(recordAt(settings, "permissions"), "defaultMode") === "bypassPermissions");
  const off = files.some((settings) => recordAt(settings, CLAUDE_BYPASS_ACCEPTANCE_FIELD) === true);
  if (named) return off ? "named" : "warns";
  if (flagged && off) return "named";
  if (unread) return "unread";
  return flagged ? "warns" : "none";
}

/**
 * The model and effort a Claude agent's settings files name, each field from the first file that
 * names it. Files are read in order and the read stops once the effort and its keying model are
 * known (the settings model may then go unreported when the caller gave one), so a stalled
 * lower-priority file is never waited on. Any file that cannot be read or parsed is skipped.
 */
export async function readClaudeSettingsLaunch(
  target: ClaudeSettingsTarget,
  options: ClaudeSettingsReadOptions,
): Promise<SettingsLaunch> {
  const files: unknown[] = [];
  let model: string | undefined;
  let effort: AgentEffortLevel | undefined;
  for (const source of settingsSources(target, options.claudeHome)) {
    files.push(await readSettingsFile(source, options));
    model = files.map(settingsModel).find((candidate) => candidate !== undefined);
    const effortModel = target.model ?? model;
    effort = files.map((settings) => settingsEffort(settings, effortModel)).find((candidate) => candidate !== undefined);
    // A caller that knows the model needs only the effort, and a later file cannot change a found field.
    if (effort !== undefined && (target.model !== undefined || model !== undefined)) {
      break;
    }
  }
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

