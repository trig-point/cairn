import { unpaidModel } from "@cairn/contract";
import { posix, win32 } from "node:path";
import { bypassLaunchFlags } from "./actions/bypass-launch-flags.ts";
import type { ProcessIdentity, SavedLaunchSettings } from "./agent-identities.ts";
import type { ProcessReadings } from "./agent-identity-binder.ts";
import { sameGeminiConversation } from "./gemini-lock.ts";
import {
  DROPPED_FLAGS_MAX,
  OTHER_ARGUMENTS_ENTRY,
  MODEL_SWITCH_WAYS,
  agentKindAcceptsEffort,
  isResumeSessionId,
  type AgentEffortLevel,
  supportedAgentKindFor,
  type SupportedAgentKind,
} from "@cairn/contract";
import { isInsideRoot } from "@cairn/herdr-client";
import {
  type RawAgentSnapshot,
  type RawFeedEvent,
  type RawObservedLaunch,
} from "@cairn/contract/fleet";

import {
  plausibleModel,
  settingsEffort,
  settingsModel,
  type ClaudeSettingsTarget,
  type SettingsLaunch,
  readClaudeSettingsBypass,
  type ClaudeSettingsReadOptions,
  type SettingsBypass,
} from "./claude-settings-launch.ts";
import {
  geminiPair,
  geminiSettingsLaunch,
  sameGeminiPair,
  parseGeminiModelAndEffort,
  type GeminiSessionLaunchTarget,
  type GeminiSettingsTarget,
} from "./gemini-session-launch.ts";
import type { MuseRecordedLaunch, MuseSessionLaunchTarget, MuseSessionReading } from "./muse-session-launch.ts";
import type { PaneProcessInfo } from "./process-capture.ts";
import { withoutTrailingSeparator } from "./sessions/aliases.ts";

/** A Gemini process's mode is the bypass flag on its own command line; undefined while its argv is unread. */
export function geminiProcessPermissionMode(processInfo: PaneProcessInfo, pid: number): "bypass" | "default" | undefined {
  const argv = processInfo.foreground.find(process => process.pid === pid)?.argv;
  if (!argv?.[0]) return undefined;
  return geminiArgvBypass(argv.slice(1)) ? "bypass" : "default";
}

function claudeArgvPermissionMode(argv: readonly string[]): "bypass" | "default" {
  const bypass = argv.includes("--permission-mode=bypassPermissions")
    || argv.some((token, at) => token === "--permission-mode" && argv[at + 1] === "bypassPermissions");
  return bypass ? "bypass" : "default";
}

/** Bypass asked for in the arguments, by its flag or as the permission mode. */
export function claudeArgvBypass(argv: readonly string[]): boolean {
  return (bypassLaunchFlags("claude") ?? []).some((flag) => argv.includes(flag)) || claudeArgvPermissionMode(argv) === "bypass";
}

export type ObservedLaunchValues = Readonly<{ model?: string; effort?: AgentEffortLevel }>;

export type SessionLaunch = ObservedLaunchValues & Readonly<{ answeredSince?: true }>;

type ReadLaunch = ObservedLaunchValues & Readonly<{ otherFlags?: readonly string[]; profilePinned?: true; homeFolder?: true }>;

const PROFILE_PLUGIN_PATH = /\/claude-agent-profiles\/[a-f0-9]{64}\/[a-f0-9]{64}\/plugin$/u;

/** Which Claude session file to read: the session's id and the harness's working directory. */
export type ClaudeSessionLaunchTarget = Readonly<{ sessionId: string; cwd: string }>;

export function geminiArgvBypass(argv: readonly string[]): boolean {
  return (bypassLaunchFlags("gemini") ?? []).some((flag) => argv.includes(flag));
}

/**
 * The harness is the foreground group leader. A name match cannot find it: the Mac Claude binary
 * is installed as `claude/versions/2.1.282`, so its name and argv0 are both "2.1.282", and the
 * same group also holds caffeinate and every MCP server the harness started.
 */
export function harnessArgv(processInfo: unknown): readonly string[] | undefined {
  const argv = groupLeader(processInfo)?.argv;
  if (!Array.isArray(argv) || !argv.every((token): token is string => typeof token === "string")) {
    return undefined;
  }
  return argv;
}

/** A program's name from a path or bare name on any platform: no folder, no `.exe`, lower case. */
export function programName(path: string): string {
  return win32.basename(path).replace(/\.exe$/iu, "").toLowerCase();
}

/** The harness's pid; undefined while the shell itself leads the foreground group. */
export function agentProcessId(processInfo: unknown): number | undefined {
  const pid = groupLeader(processInfo)?.pid;
  const shellPid = (processInfo as Record<string, unknown> | undefined)?.shell_pid;
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && pid !== shellPid ? pid : undefined;
}

export function foregroundProcessSummary(processInfo: unknown) {
  const leader = groupLeader(processInfo);
  const argv = harnessArgv(processInfo);
  const pid = typeof leader?.pid === "number" && Number.isSafeInteger(leader.pid) && leader.pid > 0 ? leader.pid : null;
  const safeLabel = (value: unknown) => {
    const name = typeof value === "string" ? win32.basename(value) : "";
    return /^[A-Za-z0-9_.+-]{1,32}$/u.test(name) ? name : null;
  };
  return {
    foregroundPid: pid,
    comm: safeLabel(leader?.name),
    argv0Basename: safeLabel(argv?.[0]),
    argvCount: argv?.length ?? null,
    foreground: pid === null ? "no-leader" : agentProcessId(processInfo) === undefined ? "shell" : "non-shell",
  };
}

/** The harness's own working directory, which names its Claude project directory. */
export function harnessCwd(processInfo: unknown, platform: NodeJS.Platform): string | undefined {
  const cwd = groupLeader(processInfo)?.cwd;
  // Windows reports the folder with a separator at its end, which would name another Claude project folder.
  return typeof cwd === "string" && cwd.length > 0 ? withoutTrailingSeparator(cwd, platform) : undefined;
}

function groupLeader(processInfo: unknown): Record<string, unknown> | undefined {
  if (typeof processInfo !== "object" || processInfo === null) {
    return undefined;
  }
  const info = processInfo as Record<string, unknown>;
  const leaderPid = info.foreground_process_group_id;
  const processes = info.foreground_processes;
  if (typeof leaderPid !== "number" || !Array.isArray(processes)) {
    return undefined;
  }
  const leader: unknown = processes.find((candidate: unknown) =>
    typeof candidate === "object" && candidate !== null
    && (candidate as Record<string, unknown>).pid === leaderPid);
  return typeof leader === "object" && leader !== null ? leader as Record<string, unknown> : undefined;
}

/** The value after `flag`, whether spelled `flag value` or `flag=value`. */
export function flagValues(argv: readonly string[], flags: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    for (const flag of flags) {
      if (token === flag && index + 1 < argv.length) {
        values.push(argv[index + 1] ?? "");
      } else if (token.startsWith(`${flag}=`)) {
        values.push(token.slice(flag.length + 1));
      }
    }
  }
  return values;
}

export function agyPaneConversation(info: unknown, paneId: string): string | undefined {
  const argv = harnessArgv(info);
  if (argv === undefined) return undefined;
  const sessions = flagValues(argv, ["--conversation"]);
  const sessionId = sessions[0];
  return sessions.length === 1 && isResumeSessionId(sessionId)
    && readLegacyLaunchSettings("gemini", info, { paneId, sessionId }) !== undefined ? sessionId : undefined;
}

function isInlineSettings(value: string): boolean {
  return value.trimStart().startsWith("{");
}

// `--settings` takes an inline object or a file path; the file is read with the agent's other settings files.
export function inlineSettings(argv: readonly string[]): unknown {
  const raw = flagValues(argv, ["--settings"]).at(-1);
  if (raw === undefined || !isInlineSettings(raw)) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

export function settingsFilePath(argv: readonly string[]): string | undefined {
  const raw = flagValues(argv, ["--settings"]).at(-1);
  return raw === undefined || raw.length === 0 || isInlineSettings(raw) ? undefined : raw;
}

/** Whether these arguments, or the settings they give Claude, start it in bypass. */
export async function claudeSettingsBypass(argv: readonly string[], cwd: string, options: ClaudeSettingsReadOptions): Promise<SettingsBypass> {
  const flagged = claudeArgvBypass(argv);
  // Claude takes this argument over the settings' default mode.
  if (!flagged && flagValues(argv, ["--permission-mode"]).at(-1) !== undefined) return "none";
  return await readClaudeSettingsBypass({ cwd, settingsFile: settingsFilePath(argv) }, inlineSettings(argv), flagged, options);
}

function claudeArgvModel(argv: readonly string[]): string | undefined {
  return plausibleModel(flagValues(argv, ["--model"]).at(-1)) ?? settingsModel(inlineSettings(argv));
}

function claudeFlagEffort(argv: readonly string[]): AgentEffortLevel | undefined {
  const effort = flagValues(argv, ["--effort"]).at(-1);
  return effort !== undefined && agentKindAcceptsEffort("claude", effort) ? effort as AgentEffortLevel : undefined;
}

function claudeLaunch(argv: readonly string[]): Readonly<{ model?: string; effort?: string }> {
  const model = claudeArgvModel(argv);
  const effort = flagValues(argv, ["--effort"]).at(-1) ?? settingsEffort(inlineSettings(argv), model);
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

function tomlScalar(value: string): string {
  const quoted = /^(["'])(.*)\1$/u.exec(value);
  return quoted === null ? value : (quoted[2] ?? "");
}

function codexLaunch(argv: readonly string[]): Readonly<{ model?: string; effort?: string }> {
  const overrides = new Map<string, string>();
  for (const override of flagValues(argv, ["-c", "--config"])) {
    const separator = override.indexOf("=");
    if (separator > 0) {
      overrides.set(override.slice(0, separator).trim(), tomlScalar(override.slice(separator + 1).trim()));
    }
  }
  const launched = plausibleModel(flagValues(argv, ["-m", "--model"]).at(-1))
    ?? plausibleModel(overrides.get("model"));
  const model = launched === undefined ? undefined : unpaidModel(launched);
  const effort = overrides.get("model_reasoning_effort");
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined || effort.length === 0 ? {} : { effort }),
  };
}

function geminiFlagEffort(argv: readonly string[]): AgentEffortLevel | undefined {
  const effort = flagValues(argv, ["--effort"]).at(-1)?.toLowerCase();
  return effort !== undefined && agentKindAcceptsEffort("gemini", effort) ? effort as AgentEffortLevel : undefined;
}

export function geminiLaunch(argv: readonly string[]): ObservedLaunchValues {
  const fromModelFlag = parseGeminiModelAndEffort(flagValues(argv, ["--model"]).at(-1));
  const fromInline = geminiSettingsLaunch(inlineSettings(argv));
  const model = fromModelFlag.model ?? fromInline.model;
  const effort = geminiFlagEffort(argv) ?? fromModelFlag.effort ?? fromInline.effort;
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

function museFlagEffort(argv: readonly string[]): AgentEffortLevel | undefined {
  const effort = flagValues(argv, ["--reasoning-effort", "--effort"]).at(-1)?.toLowerCase();
  return effort !== undefined && agentKindAcceptsEffort("muse", effort) ? effort as AgentEffortLevel : undefined;
}

// Only muse's own spellings: a codex `-m` or `-c` on a muse command line names neither value.
function museLaunch(argv: readonly string[]): ObservedLaunchValues {
  const model = plausibleModel(flagValues(argv, ["--model"]).at(-1));
  const effort = museFlagEffort(argv);
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

// The log's value wins over the launch's; an effort muse changed to one it did not name leaves none.
function joinMuseLaunch(recorded: MuseRecordedLaunch, fromArgv: ObservedLaunchValues): ReadLaunch {
  const model = recorded.model ?? fromArgv.model;
  const effort = recorded.effortUnnamed === true ? undefined : recorded.effort ?? fromArgv.effort;
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

/** The spellings `buildLaunchFlags` writes, read back; an effort the harness would refuse is dropped. */
export function parseLaunchArgv(
  agentKind: SupportedAgentKind,
  argv: readonly string[],
): ObservedLaunchValues {
  if (agentKind === "muse") return museLaunch(argv);
  if (agentKind === "gemini") return geminiLaunch(argv);
  const launch = agentKind === "claude" ? claudeLaunch(argv) : codexLaunch(argv);
  return {
    ...(launch.model === undefined ? {} : { model: launch.model }),
    ...(launch.effort !== undefined && agentKindAcceptsEffort(agentKind, launch.effort)
      ? { effort: launch.effort as AgentEffortLevel }
      : {}),
  };
}

/** How a Claude flag takes its value: none, exactly one, one unless a flag follows, or every token up to the next flag. */
type FlagValue = "none" | "one" | "optional" | "many";

/**
 * Claude Code's own flags, from `claude --help` on 2.1.296. Only a name on this list is ever
 * reported, so a value can never pass for a flag; any other token becomes one fixed entry.
 */
const CLAUDE_FLAGS: ReadonlyMap<string, FlagValue> = new Map<string, FlagValue>([
  ["--add-dir", "many"], ["--agent", "one"], ["--agents", "one"], ["--allow-dangerously-skip-permissions", "none"],
  ["--allowedTools", "many"], ["--allowed-tools", "many"], ["--append-system-prompt", "one"],
  ["--append-system-prompt-file", "one"], ["--autocompact", "one"], ["--ax-screen-reader", "none"],
  ["--bg", "none"], ["--background", "none"], ["--bare", "none"], ["--betas", "many"], ["--brief", "none"],
  ["--chrome", "none"], ["--cloud", "optional"], ["-c", "none"], ["--continue", "none"],
  ["--dangerously-skip-permissions", "none"], ["-d", "optional"], ["--debug", "optional"], ["--debug-file", "one"],
  ["--desktop", "none"], ["--disable-slash-commands", "none"], ["--disallowedTools", "many"],
  ["--disallowed-tools", "many"], ["--effort", "one"], ["--environment", "one"],
  ["--exclude-dynamic-system-prompt-sections", "none"], ["--fallback-model", "one"], ["--file", "many"],
  ["--fork-session", "none"], ["--forward-subagent-text", "none"], ["--from-pr", "optional"], ["--ide", "none"],
  ["--include-hook-events", "none"], ["--include-partial-messages", "none"], ["--input-format", "one"],
  ["--json-schema", "one"], ["--max-budget-usd", "one"], ["--mcp-config", "many"], ["--model", "one"],
  ["-n", "one"], ["--name", "one"], ["--no-chrome", "none"], ["--no-session-persistence", "none"],
  ["--output-format", "one"], ["--permission-mode", "one"], ["--permission-prompts", "one"],
  ["--plugin-dir", "one"], ["--plugin-url", "one"], ["-p", "none"], ["--print", "none"],
  ["--prompt-suggestions", "optional"], ["--remote-control", "optional"],
  ["--remote-control-session-name-prefix", "one"], ["--replay-user-messages", "none"], ["--restricted", "none"],
  ["-r", "optional"], ["--resume", "optional"], ["--safe-mode", "none"], ["--session-id", "one"],
  ["--setting-sources", "one"], ["--settings", "one"], ["--strict-mcp-config", "none"], ["--system-prompt", "one"],
  ["--system-prompt-snapshot", "one"], ["--teleport", "optional"], ["--tmux", "none"], ["--tools", "many"],
  ["--verbose", "none"], ["-w", "optional"], ["--worktree", "optional"],
]);

/** Flags a relaunch writes itself: model, effort, mode and session. */
const CLAUDE_REBUILT_FLAGS: ReadonlySet<string> = new Set([
  "--model", "--effort", "--session-id", "--resume", "-r", "--continue", "-c", "--fork-session",
  "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--permission-mode",
]);

// A harness launched through its node wrapper names the script second.
function harnessArgsStart(argv: readonly string[]): number {
  const launcher = (argv[0] ?? "").split(/[\\/]/u).at(-1) ?? "";
  return /^node(?:\.exe)?$/iu.test(launcher) ? 2 : 1;
}

/** The index after a flag's value tokens, starting at the token after the flag. */
function afterValue(argv: readonly string[], start: number, takes: FlagValue): number {
  const isValue = (index: number): boolean => index < argv.length && !(argv[index] ?? "").startsWith("-");
  if (takes === "one") {
    return Math.min(start + 1, argv.length);
  }
  let index = start;
  while (((takes === "optional" && index === start) || takes === "many") && isValue(index)) {
    index += 1;
  }
  return index;
}

type LegacyKind = "claude" | "codex" | "gemini";
// Codex names its session positionally (`resume <id>`), not with a flag.
const LEGACY_SESSION_FLAGS: Readonly<Record<LegacyKind, readonly string[]>> = {
  claude: ["--session-id", "--resume", "-r"], codex: [], gemini: ["--conversation"],
};

// Gemini's model and effort come from the identity record, so its argv is read for the session and bypass only.
function legacyOption(kind: LegacyKind, token: string, next: string | undefined) {
  const [flag = "", inline] = token.split(/=(.*)/su, 2);
  const allowed = kind === "claude" ? ["--model", "--effort"] : kind === "codex" ? ["-m", "--model", "-c", "--config"] : [];
  const selected = allowed.includes(flag);
  const takes = kind === "claude" ? CLAUDE_FLAGS.get(flag)
    : kind === "gemini" ? (["--model", "--effort", "--conversation", "--settings"].includes(flag) ? "one" : undefined)
      : selected || ["-s", "--sandbox", "-a", "--ask-for-approval"].includes(flag) ? "one" : undefined;
  return { flag, value: inline ?? next, selected, takes: inline === undefined ? takes : undefined };
}

function legacyArgv(kind: LegacyKind, argv: readonly string[], start: number, sessionId: string) {
  const selected: string[] = [kind];
  const bypass = bypassLaunchFlags(kind)?.[0];
  let session: string | undefined;
  let permissionMode: SavedLaunchSettings["permissionMode"] = "default";
  for (let index = start; index < argv.length;) {
    const token = argv[index] ?? "";
    if (kind === "codex" && token === "resume" && isResumeSessionId(argv[index + 1])) {
      session = argv[index + 1];
      index += 2;
      continue;
    }
    if (token === "--" || !token.startsWith("-")) break;
    if (token === bypass) permissionMode = "bypass";
    const option = legacyOption(kind, token, argv[index + 1]);
    if (LEGACY_SESSION_FLAGS[kind].includes(option.flag)) session = option.value;
    if (option.selected) {
      if (option.value === undefined || option.value.startsWith("-")) return undefined;
      selected.push(option.flag, option.value);
    }
    index = option.takes === undefined ? index + 1 : afterValue(argv, index + 1, option.takes);
  }
  return session === sessionId ? { selected, permissionMode } : undefined;
}

/** Whether the harness was launched on this session, in any spelling of its session flag. */
export function argvNamesSession(kind: LegacyKind, processInfo: unknown, sessionId: string): boolean {
  const argv = harnessArgv(processInfo);
  return argv !== undefined && legacyArgv(kind, argv, harnessArgsStart(argv), sessionId) !== undefined;
}

export type CodexModeRecord = Readonly<{ kind: "mode"; mode: "bypass" | "default"; atMs?: number | undefined } | { kind: "none" | "unread" }>;
export type CodexPermissionReading = Readonly<{ mode: "bypass" | "default"; source: "record" | "argv" | "older-record" }>;

const CODEX_VALUE_FLAGS = new Set(["-m", "--model", "-c", "--config", "-a", "--ask-for-approval", "-s", "--sandbox",
  "-p", "--profile", "-C", "--cd", "--add-dir", "--enable", "--disable", "--remote", "--remote-auth-token-env", "--env", "-i", "--image", "--local-provider"]);
const CODEX_PERMISSION_KEYS = new Set(["approval_policy", "approvals_reviewer", "sandbox_mode", "sandbox_policy",
  "sandbox_workspace_write", "permissions", "permission_profile", "default_permissions", "profile", "profiles"]);
const CODEX_BYPASS_FLAGS = new Set([...(bypassLaunchFlags("codex") ?? []), "--yolo"]);

function isCodexPermissionConfig(override: string): boolean {
  const separator = override.indexOf("=");
  const root = separator > 0 ? override.slice(0, separator).trim().split(".")[0]?.replace(/^["']|["']$/gu, "").toLowerCase() ?? "" : "";
  return separator <= 0 || CODEX_PERMISSION_KEYS.has(root);
}

type CodexArgvScan = { sawFlag: boolean; unread: boolean; bypass: boolean; approval?: string | undefined; sandbox?: string | undefined };
const CODEX_UNREAD_FLAGS = new Set(["-p", "--profile", "--full-auto", "--approve-for-me"]);

function recordCodexFlag(scan: CodexArgvScan, flag: string, inline: string | undefined, next: string | undefined): void {
  const value = inline ?? next;
  const missing = value === undefined || (inline === undefined && value.startsWith("-"));
  if (CODEX_UNREAD_FLAGS.has(flag)) { scan.sawFlag = true; scan.unread = true; }
  else if (CODEX_BYPASS_FLAGS.has(flag)) { scan.sawFlag = true; if (inline === undefined) scan.bypass = true; else scan.unread = true; }
  else if (flag === "-a" || flag === "--ask-for-approval") { scan.sawFlag = true; if (missing || !["never", "on-request", "untrusted"].includes(value)) scan.unread = true; else scan.approval = value; }
  else if (flag === "-s" || flag === "--sandbox") { scan.sawFlag = true; if (missing || !["danger-full-access", "read-only", "workspace-write"].includes(value)) scan.unread = true; else scan.sandbox = value; }
  else if ((flag === "-c" || flag === "--config") && (missing || isCodexPermissionConfig(value))) { scan.sawFlag = true; scan.unread = true; }
}

function resolveCodexArgvScan(scan: CodexArgvScan): Readonly<{ kind: "mode"; mode: "bypass" | "default" } | { kind: "none" | "unread" }> {
  if (scan.unread) return { kind: "unread" };
  if (!scan.sawFlag) return { kind: "none" };
  if (scan.bypass) return scan.approval === undefined && scan.sandbox === undefined ? { kind: "mode", mode: "bypass" } : { kind: "unread" };
  return scan.approval === "never" && scan.sandbox === "danger-full-access" ? { kind: "mode", mode: "bypass" }
    : (scan.approval === "on-request" || scan.approval === "untrusted") && (scan.sandbox === "read-only" || scan.sandbox === "workspace-write")
      ? { kind: "mode", mode: "default" } : { kind: "unread" };
}

function parseCodexArgvMode(argv: readonly string[] | undefined, sessionId: string) {
  if (argv === undefined || argv.length === 0) return { kind: "unread" } as const;
  let inResume = false, session: string | undefined;
  const scan: CodexArgvScan = { sawFlag: false, unread: false, bypass: false };
  for (let index = harnessArgsStart(argv); index < argv.length;) {
    const token = argv[index] ?? "";
    if (token === "--") break;
    if (token === "resume" && !inResume) { inResume = true; index += 1; continue; }
    if (!token.startsWith("-")) { if (inResume && session === undefined) { session = token; index += 1; continue; } break; }
    const [flag = "", inline] = /^-[aspc][^=]/u.test(token) ? [token.slice(0, 2), token.slice(2)] : token.split(/=(.*)/su, 2);
    recordCodexFlag(scan, flag, inline, argv[index + 1]);
    index += CODEX_VALUE_FLAGS.has(flag) && inline === undefined ? 2 : 1;
  }
  return session === sessionId ? resolveCodexArgvScan(scan) : { kind: "unread" } as const;
}

/** Which permission mode a Codex process runs in: fresh record, then arguments, then older record without flags. */
export function codexProcessPermissionMode({ record, argv, sessionId, processStartedAtMs, cutAtMs }: Readonly<{
  record: CodexModeRecord; argv: readonly string[] | undefined; sessionId: string; processStartedAtMs: number; cutAtMs?: number | undefined;
}>): CodexPermissionReading | undefined {
  const sinceMs = cutAtMs ?? processStartedAtMs;
  if (!Number.isFinite(processStartedAtMs) || !Number.isFinite(sinceMs) || record.kind === "unread") return undefined;
  if (record.kind === "mode" && (record.atMs === undefined || !Number.isFinite(record.atMs))) return undefined;
  if (record.kind === "mode" && record.atMs! >= sinceMs) return { mode: record.mode, source: "record" };
  const parsed = parseCodexArgvMode(argv, sessionId);
  return parsed.kind === "mode" ? { mode: parsed.mode, source: "argv" }
    : parsed.kind === "none" && record.kind === "mode" ? { mode: record.mode, source: "older-record" } : undefined;
}

export function readLegacyLaunchSettings(kind: LegacyKind, processInfo: unknown, target: { paneId: string; sessionId: string }): SavedLaunchSettings | undefined {
  if (typeof processInfo !== "object" || processInfo === null || !("pane_id" in processInfo) || processInfo.pane_id !== target.paneId) return undefined;
  const argv = harnessArgv(processInfo);
  if (agentProcessId(processInfo) === undefined || argv === undefined || !argv[0]) return undefined;
  const start = harnessArgsStart(argv);
  const executable = argv[start - 1] ?? "";
  const binary = kind === "gemini" ? "agy" : kind;
  const expected = start === 2
    ? kind === "codex" && /[\\/](?:@openai[\\/]codex[\\/]bin[\\/]codex\.js|\.bun[\\/]bin[\\/]codex)$/u.test(executable)
    : [binary, `${binary}.exe`].includes(win32.basename(executable))
      || (kind === "claude" && /\/claude\/versions\/\d+\.\d+\.\d+$/u.test(executable));
  const fields = expected ? legacyArgv(kind, argv, start, target.sessionId) : undefined;
  if (fields === undefined) return undefined;
  const { selected, permissionMode } = fields;
  if (kind === "gemini") return { permissionMode };
  const { effort } = kind === "claude" ? claudeLaunch(selected) : codexLaunch(selected);
  const modelFlag = flagValues(selected, kind === "claude" ? ["--model"] : ["-m", "--model"]).at(-1);
  if ((modelFlag !== undefined && plausibleModel(modelFlag) === undefined)
    || (effort !== undefined && !agentKindAcceptsEffort(kind, effort))) return undefined;
  return { ...parseLaunchArgv(kind, selected), permissionMode };
}

/**
 * The names of the Claude flags a permission-mode switch would not pass on (CAI-2354): the relaunch
 * writes model, effort, mode, session and a launch route's settings file itself, which is one of
 * `cairnSettings` or inside one. Values are never
 * reported, since one can hold a key; anything off the flag list is one OTHER_ARGUMENTS_ENTRY.
 * Undefined for another harness, or when the names would pass the wire's cap.
 */
export function relaunchOtherFlags(
  agentKind: SupportedAgentKind,
  argv: readonly string[],
  cairnSettings: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
): readonly string[] | undefined {
  if (agentKind !== "claude") {
    return undefined;
  }
  const dropped: string[] = [];
  let unlisted = false;
  let index = harnessArgsStart(argv);
  while (index < argv.length) {
    const token = argv[index] ?? "";
    const equalsAt = token.startsWith("--") ? token.indexOf("=") : -1;
    const flag = equalsAt > 0 ? token.slice(0, equalsAt) : token;
    const takes = CLAUDE_FLAGS.get(flag);
    if (takes === undefined) {
      unlisted = true;
      index += 1;
      continue;
    }
    const value = equalsAt > 0 ? token.slice(equalsAt + 1) : argv[index + 1];
    // A launch route's settings file is written again; any other file, or an inline object, is the operator's.
    const routeSettings = flag === "--settings" && value !== undefined && (platform === "win32" ? win32 : posix).isAbsolute(value)
      && cairnSettings.some(own => isInsideRoot(own, value, platform));
    if (!CLAUDE_REBUILT_FLAGS.has(flag) && !routeSettings && !dropped.includes(flag)) {
      dropped.push(flag);
    }
    index = equalsAt > 0 ? index + 1 : afterValue(argv, index + 1, takes);
  }
  if (unlisted) {
    dropped.push(OTHER_ARGUMENTS_ENTRY);
  }
  return dropped.length <= DROPPED_FLAGS_MAX ? dropped : undefined;
}

export type LaunchReadbackOptions = Readonly<{
  /** Says which characters end a process folder; defaults to this machine's. */
  platform?: NodeJS.Platform;
  /** The daemon's `pane.process_info` result for one pane. */
  readProcessInfo: (paneId: string) => Promise<unknown>;
  readProfilePin?: (sessionId: string) => Promise<boolean>;
  /** Whether a Claude start in this folder would be refused as the home folder. */
  readHomeFolder?: (cwd: string) => Promise<boolean>;
  /** The settings files and folders Cairn's launch routes pass, which a relaunch passes again. */
  cairnSettings?: readonly string[];
  /** When the newest answered Codex turn of a session was asked. */
  readCodexAsked?: (sessionId: string | undefined) => number | undefined;
  /**
   * The model and effort a Claude session's transcript last answered with: the model an alias such
   * as `sonnet` resolved to, and the effort Claude ran at whatever argv and settings say.
   */
  readSessionLaunch?: (target: ClaudeSessionLaunchTarget, since?: number) => Promise<SessionLaunch>;
  /**
   * A value that changes whenever the session file does. An unchanged value skips the re-read;
   * without this option an unsettled Claude agent re-reads on every list and a settled one never.
   */
  readSessionVersion?: (target: ClaudeSessionLaunchTarget) => Promise<string | undefined>;
  /** The model and effort a Claude agent's settings files name; consulted only for what argv and the transcript leave open. */
  readSettingsLaunch?: (target: ClaudeSettingsTarget) => Promise<SettingsLaunch>;
  /** The model and effort a Gemini (agy) session's transcript last answered with. */
  readGeminiSessionLaunch?: (target: GeminiSessionLaunchTarget) => Promise<GeminiAnswer>;
  /** A cheap file-version token for a Gemini session file; unchanged values skip re-reads. */
  readGeminiSessionVersion?: (target: GeminiSessionLaunchTarget) => Promise<string | undefined>;
  /** When the process started, so that an earlier one's answer does not name the running model. */
  readProcessStartedAt?: (pid: number) => Promise<number | undefined>;
  /** The model and effort a Gemini agent's settings files name. */
  readGeminiSettingsLaunch?: (target: GeminiSettingsTarget) => Promise<SettingsLaunch>;
  /** The model and effort a Muse session log last recorded. */
  readMuseSessionLaunch?: (target: MuseSessionLaunchTarget) => Promise<MuseSessionReading>;
  /** A cheap file-version token for a Muse session file; unchanged values skip re-reads. */
  readMuseSessionVersion?: (target: MuseSessionLaunchTarget) => Promise<string | undefined>;
  onDiagnostic?: (message: string, error?: unknown) => void;
  now?: () => number;
}>;

/** The session file an entry waits on, and its version when last read. */
type SessionRecheck =
  | Readonly<{ kind: "claude"; session: ClaudeSessionLaunchTarget; version: string }>
  | Readonly<{ kind: "gemini"; session: GeminiSessionLaunchTarget; version: string }>
  | Readonly<{ kind: "muse"; session: MuseSessionLaunchTarget; version: string }>;

type GeminiAnswer = ObservedLaunchValues & Readonly<{ answerAtMs?: number | undefined }>;
type ModelSwitchMark = Readonly<{ sessionId: string; at: number }>;

/** `live` is the last answer's values. `shown` and `live` stay on the row while a re-read is in flight. */
type CacheEntry =
  | Readonly<{ kind: "pending"; shown: ReadLaunch | undefined; live: MuseRecordedLaunch | undefined; switching?: boolean }>
  | Readonly<{ kind: "read"; launch: ReadLaunch; settled: boolean; live?: MuseRecordedLaunch; recheck?: SessionRecheck; switching?: boolean; checkedSwitch?: ModelSwitchMark; geminiPid?: number; noGeminiAnswer?: true; retryGemini?: true }>;

type ReadEntry = Extract<CacheEntry, { kind: "read" }>;

type ReadTarget = Readonly<{
  paneId: string;
  terminalId: string;
  agentKind: SupportedAgentKind;
  sessionId: string | undefined;
  cwd: string | undefined;
  savedSwitch?: RawAgentSnapshot["agent_switch"];
}>;

function supportedKind(agent: string | undefined): SupportedAgentKind | undefined {
  return supportedAgentKindFor(agent);
}

// A pane outlives its occupant, so the session is part of the key and a later agent is re-read.
function occupantKey(snapshot: RawAgentSnapshot, agentKind: SupportedAgentKind): string {
  return [snapshot.pane_id, agentKind, snapshot.agent_session?.value ?? ""].join("\u0000");
}

/**
 * Reads each agent's launch argv once per occupant and stamps what it found on every later
 * `agent.list`. A miss starts the read and forwards the list undecorated; the next heartbeat
 * list carries the value.
 */
export class LaunchReadback {
  readonly #options: LaunchReadbackOptions;
  readonly #cache = new Map<string, CacheEntry>();
  readonly #processStarts = new Map<string, Readonly<{ pid: number; startedAtMs: number }>>();
  /** When Cairn sent an effort key no answer has followed, by terminal, or by pane until a list shows it. */
  readonly #effortKeys = new Map<string, number>();
  /** When a model was picked that no answer has followed, and for which session, kept the same way. */
  readonly #modelSwitches = new Map<string, ModelSwitchMark>();
  /** Switches a read has seen answered; each mark drops once a read's values are stored. */
  readonly #answeredSwitches = new WeakMap<ReadTarget, ModelSwitchMark>();
  readonly #geminiSwitches = new Map<string, string>();
  readonly #confirmedGemini = new Map<string, Readonly<{ key: string; switchId: string; entry: ReadEntry; birth: ProcessIdentity }>>();
  // A moved pane gets a new ID and keeps its terminal.
  #terminals: ReadonlyMap<string, string> = new Map();

  public constructor(options: LaunchReadbackOptions) {
    this.#options = options;
  }

  public effortKeySent(paneId: string): void {
    this.#effortKeys.set(this.#terminals.get(paneId) ?? paneId, (this.#options.now ?? Date.now)());
  }

  public modelSwitched(paneId: string, sessionId: string, at: number): void {
    this.#modelSwitches.set(this.#terminals.get(paneId) ?? paneId, { sessionId, at });
  }

  /** Read against the process the sweep found so its first row is ready when the saved switch goes. */
  public async prepareGeminiSwitch(snapshot: RawAgentSnapshot, info: unknown, birth: ProcessIdentity, switchId: string): Promise<(() => void) | undefined> {
    const argv = harnessArgv(info);
    if (argv === undefined || agentProcessId(info) !== birth.pid) return;
    const { pane_id: paneId, terminal_id: terminalId } = snapshot;
    const cwd = harnessCwd(info, this.#options.platform ?? process.platform) ?? snapshot.cwd ?? undefined;
    const target = { paneId, terminalId, cwd, sessionId: sessionIdOf(snapshot), agentKind: "gemini" as const };
    const entry = await this.#readGeminiLaunch(target, argv, cwd, birth.pid, () => true, birth.startedAtMs);
    if (entry.retryGemini) return undefined;
    return () => { this.#confirmedGemini.set(terminalId, { key: occupantKey(snapshot, "gemini"), switchId, entry, birth }); };
  }

  public apply(event: RawFeedEvent, processReading?: ProcessReadings): RawFeedEvent {
    if (event.event !== "agent.list") {
      return event;
    }
    const liveKeys = new Set<string>();
    this.#terminals = new Map(event.agents.map(snapshot => [snapshot.pane_id, snapshot.terminal_id]));
    for (const marks of [this.#effortKeys, this.#modelSwitches]) {
      for (const [paneId, terminalId] of this.#terminals) {
        const sent = marks.get(paneId);
        if (sent === undefined) continue;
        marks.delete(paneId);
        (marks as Map<string, typeof sent>).set(terminalId, sent);
      }
    }
    const agents = event.agents.map((snapshot) => {
      const agentKind = supportedKind(snapshot.agent);
      if (agentKind === undefined) {
        this.#modelSwitches.delete(snapshot.terminal_id);
        return snapshot;
      }
      const savedSwitch = snapshot.agent_switch;
      const saved = agentKind === "gemini" && savedSwitch?.launch !== undefined
        && (savedSwitch.state !== "closed" || savedSwitch.reason === "other-model") ? savedSwitch : undefined;
      const switchKey = saved === undefined ? undefined : `${saved.id}:${saved.state}`;
      if (switchKey !== this.#geminiSwitches.get(snapshot.terminal_id)) {
        this.#processStarts.delete(snapshot.terminal_id);
        if (switchKey === undefined) this.#geminiSwitches.delete(snapshot.terminal_id);
        else this.#geminiSwitches.set(snapshot.terminal_id, switchKey);
      }
      const occupant = occupantKey(snapshot, agentKind);
      const key = switchKey === undefined ? occupant : JSON.stringify([occupant, switchKey]);
      this.#installConfirmedGemini(snapshot.terminal_id, key, saved);
      this.#forgetChangedGeminiProcess(snapshot, agentKind, key, processReading);
      liveKeys.add(key);
      const entry = this.#cache.get(key);
      const target: ReadTarget = {
        paneId: snapshot.pane_id,
        terminalId: snapshot.terminal_id,
        agentKind,
        sessionId: sessionIdOf(snapshot),
        cwd: snapshot.cwd ?? undefined,
        savedSwitch: saved,
      };
      const marks = {
        unconfirmed: agentKind === "claude" && this.#effortKeys.has(snapshot.terminal_id),
        switching: this.#stillSwitching(snapshot.terminal_id, agentKind, target.sessionId)
          || (entry?.switching === true && saved === undefined),
      };
      if (entry === undefined) {
        this.#read(key, target, undefined);
        return withLiveLaunch(snapshot, undefined, marks);
      }
      if (entry.kind === "pending") {
        const shown = entry.shown === undefined ? snapshot : withObservedLaunch(snapshot, entry.shown);
        return withLiveLaunch(shown, entry.live, marks);
      }
      if (!entry.settled || entry.recheck !== undefined || marks.switching || entry.switching === true) {
        this.#read(key, target, entry.launch, entry);
      }
      return withLiveLaunch(withObservedLaunch(snapshot, entry.launch), entry.live, marks);
    });
    const liveTerminals = new Set(this.#terminals.values());
    for (const marks of [this.#effortKeys, this.#modelSwitches, this.#processStarts, this.#geminiSwitches, this.#confirmedGemini]) {
      for (const terminalId of marks.keys()) if (!liveTerminals.has(terminalId)) marks.delete(terminalId);
    }
    for (const key of [...this.#cache.keys()]) {
      if (!liveKeys.has(key)) {
        this.#cache.delete(key);
      }
    }
    return { ...event, agents };
  }

  #installConfirmedGemini(terminalId: string, key: string, saved: RawAgentSnapshot["agent_switch"]): void {
    const confirmed = this.#confirmedGemini.get(terminalId);
    if (confirmed === undefined || (saved?.id === confirmed.switchId && saved.state !== "closed")) return;
    this.#confirmedGemini.delete(terminalId);
    if (saved !== undefined || confirmed.key !== key) return;
    this.#processStarts.set(terminalId, confirmed.birth);
    this.#cache.set(key, confirmed.entry);
  }

  #forgetChangedGeminiProcess(snapshot: RawAgentSnapshot, kind: SupportedAgentKind, key: string, processReading?: ProcessReadings): void {
    if (kind !== "gemini") return;
    const terminalId = snapshot.terminal_id;
    const cached = this.#processStarts.get(terminalId);
    const seen = processReading?.(terminalId);
    if (cached === undefined || seen === undefined || !sameGeminiConversation(sessionIdOf(snapshot), seen.listedSession)) return;
    if (cached.pid === seen.process.pid && cached.startedAtMs === seen.process.startedAtMs) return;
    this.#processStarts.delete(terminalId);
    this.#cache.delete(key);
  }

  #read(key: string, target: ReadTarget, shown: ReadLaunch | undefined, previous?: ReadEntry): void {
    // Settles only its own entry: an occupant that left and returned has a newer read in flight.
    const pending: CacheEntry = { kind: "pending", shown, live: previous?.live, switching: previous?.switching === true };
    const switched = this.#modelSwitches.get(target.terminalId);
    this.#cache.set(key, pending);
    const isCurrent = () => this.#cache.get(key) === pending;
    this.#readUnlessUnchanged(target, previous, isCurrent).then(
      (entry) => {
        if (isCurrent()) {
          this.#cache.set(key, entry.kind === "read" && switched !== undefined ? { ...entry, checkedSwitch: switched } : entry);
          // Not sooner: a list made while the read goes on still shows the old values.
          const answered = this.#answeredSwitches.get(target);
          if (answered !== undefined && this.#modelSwitches.get(target.terminalId) === answered) this.#modelSwitches.delete(target.terminalId);
        }
      },
      (error: unknown) => {
        // Uncached, so the next list retries; the diagnostic keeps a daemon that never answers visible.
        if (isCurrent()) {
          if (target.agentKind === "gemini" && previous !== undefined) this.#cache.set(key, { ...previous, retryGemini: true, settled: false });
          else this.#cache.delete(key);
        }
        this.#options.onDiagnostic?.(`pane.process_info ${target.paneId} failed; launch stays unknown`, error);
      },
    );
  }

  async #readUnlessUnchanged(target: ReadTarget, previous: ReadEntry | undefined, isCurrent: () => boolean): Promise<CacheEntry> {
    if (previous?.recheck !== undefined) {
      const switched = this.#modelSwitches.get(target.terminalId);
      const version = await this.#readVersion(previous.recheck);
      if (version !== undefined && version === previous.recheck.version && !previous.retryGemini
        && (switched === undefined || previous.checkedSwitch === switched)) {
        return previous;
      }
      // A settled Claude start record stays as first read, since a restart passes it again.
      if (previous.settled && previous.recheck.kind === "claude") return this.#rereadSettled(target, previous, previous.recheck, version);
    }
    // A settled record with no version to watch is still asked while a picked model has no answer.
    const { sessionId, cwd } = target;
    if (previous?.settled && previous.recheck === undefined && this.#modelSwitches.has(target.terminalId)) {
      if (target.agentKind !== "claude" || sessionId === undefined || cwd === undefined) return previous;
      const recorded = await this.#readAnswer(target, { sessionId, cwd });
      return recorded?.model === undefined ? previous : { ...previous, live: answerValues(recorded) };
    }
    const next = await this.#readLaunch(target, isCurrent, previous);
    if (target.agentKind === "gemini") return next;
    return next.kind === "read" && next.live === undefined && previous?.live !== undefined ? { ...next, live: previous.live } : next;
  }

  /** A settled Claude entry whose file changed: only the values of its last answer move. */
  async #rereadSettled(target: ReadTarget, previous: ReadEntry, recheck: Extract<SessionRecheck, { kind: "claude" }>,
    version: string | undefined): Promise<CacheEntry> {
    const recorded = await this.#readAnswer(target, recheck.session);
    // The old version stays after a failed read, so the next list reads again.
    if (recorded === undefined) return previous;
    return {
      ...previous,
      ...(recorded.model === undefined ? {} : { live: answerValues(recorded) }),
      ...(version === undefined ? {} : { recheck: { ...recheck, version } }),
    };
  }

  async #readVersion(recheck: SessionRecheck): Promise<string | undefined> {
    if (recheck.kind === "claude") return this.#options.readSessionVersion?.(recheck.session);
    if (recheck.kind === "muse") return this.#options.readMuseSessionVersion?.(recheck.session);
    return this.#options.readGeminiSessionVersion?.(recheck.session);
  }

  async #readAnswer(target: ReadTarget, session: ClaudeSessionLaunchTarget): Promise<SessionLaunch | undefined> {
    const since = this.#effortKeys.get(target.terminalId);
    try {
      const recorded = await this.#options.readSessionLaunch?.(session, since) ?? {};
      // A key sent during this read keeps its own mark.
      if (recorded.answeredSince === true && this.#effortKeys.get(target.terminalId) === since) this.#effortKeys.delete(target.terminalId);
      const switched = this.#modelSwitches.get(target.terminalId);
      if (switched === undefined) return recorded;
      // The first answer after the switch settles it, whatever model it names.
      const after = await this.#options.readSessionLaunch?.(session, switched.at);
      if (after?.answeredSince !== true) return recorded;
      this.#answeredSwitches.set(target, switched);
      // The file may have gained that answer since the read above, so these are the values to keep.
      return after;
    } catch (error: unknown) {
      this.#options.onDiagnostic?.(`session ${session.sessionId} transcript unreadable; model stays unknown`, error);
      return undefined;
    }
  }

  async #readLaunch(target: ReadTarget, isCurrent: () => boolean, previous?: ReadEntry): Promise<CacheEntry> {
    const processInfo = await this.#options.readProcessInfo(target.paneId);
    const argv = harnessArgv(processInfo);
    const otherFlags = argv === undefined ? undefined
      : relaunchOtherFlags(target.agentKind, argv, this.#options.cairnSettings, this.#options.platform);
    if (target.agentKind === "claude") {
      return this.#readClaudeLaunch(target, argv ?? [], harnessCwd(processInfo, this.#options.platform ?? process.platform) ?? target.cwd, otherFlags);
    }
    if (target.agentKind === "gemini") {
      const next = await this.#readGeminiLaunch(target, argv ?? [], harnessCwd(processInfo, this.#options.platform ?? process.platform) ?? target.cwd,
        agentProcessId(processInfo), isCurrent);
      if (next.retryGemini && previous !== undefined && (next.geminiPid === undefined || next.geminiPid === previous.geminiPid)) {
        return { ...previous, retryGemini: true, settled: false };
      }
      if (!next.noGeminiAnswer || next.geminiPid === undefined || next.geminiPid !== previous?.geminiPid || previous?.live === undefined) return next;
      return next.recheck === undefined ? previous : { ...next, live: previous.live, switching: previous.switching === true };
    }
    if (target.agentKind === "muse") {
      return this.#readMuseLaunch(target, argv ?? []);
    }
    const launch: ReadLaunch = {
      ...(argv === undefined ? {} : parseLaunchArgv(target.agentKind, argv)),
      ...(otherFlags === undefined ? {} : { otherFlags }),
    };
    return { kind: "read", launch, settled: true };
  }

  async #geminiProcessStart(terminalId: string, pid: number | undefined, isCurrent: () => boolean): Promise<number | undefined> {
    if (!isCurrent() || pid === undefined) return undefined;
    const cached = this.#processStarts.get(terminalId);
    if (cached?.pid === pid) return cached.startedAtMs;
    this.#processStarts.delete(terminalId);
    const startedAtMs = await this.#options.readProcessStartedAt?.(pid);
    if (startedAtMs !== undefined && isCurrent()) this.#processStarts.set(terminalId, { pid, startedAtMs });
    return startedAtMs;
  }

  async #readGeminiLaunch(
    target: ReadTarget,
    argv: readonly string[],
    cwd: string | undefined,
    pid: number | undefined,
    isCurrent: () => boolean,
    confirmedBirth?: number,
  ): Promise<ReadEntry> {
    const readSessionLaunch = this.#options.readGeminiSessionLaunch;
    const transcriptReadable = readSessionLaunch !== undefined && target.sessionId !== undefined;
    let recorded: GeminiAnswer = {};
    let failed = false;
    let recheck: SessionRecheck | undefined;
    if (transcriptReadable) {
      const session = { sessionId: target.sessionId };
      const version = await this.#options.readGeminiSessionVersion?.(session);
      recheck = version === undefined ? undefined : { kind: "gemini", session, version };
      try {
        recorded = await readSessionLaunch(session);
      } catch (error: unknown) {
        failed = true;
        this.#options.onDiagnostic?.(`session ${target.sessionId} transcript unreadable; retrying`, error);
      }
    }
    const { fromArgv, current, live, switching, unknownProcess } = await this.#geminiAnswerForProcess(target, argv, recorded, pid, isCurrent, confirmedBirth);
    let model = current.model ?? fromArgv.model;
    let effort = current.effort ?? fromArgv.effort;
    const readSettingsLaunch = this.#options.readGeminiSettingsLaunch;
    if (readSettingsLaunch !== undefined && (model === undefined || effort === undefined)) {
      try {
        const fromFiles = await readSettingsLaunch({ cwd, settingsFile: settingsFilePath(argv) });
        model ??= fromFiles.model;
        effort ??= fromFiles.effort;
      } catch (error: unknown) {
        this.#options.onDiagnostic?.(`pane ${target.paneId} settings unreadable; skipped`, error);
      }
    }
    const launch: ReadLaunch = {
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
    };
    // When a version token is available, keep rechecking cheaply so /model and /effort updates appear live.
    const retryGemini = failed || unknownProcess;
    const settled = !retryGemini && recheck === undefined && (!transcriptReadable || recorded.model !== undefined);
    return { kind: "read", launch, settled, switching, ...(live === undefined ? {} : { live }),
      ...(pid === undefined ? {} : { geminiPid: pid }), ...(recorded.model === undefined ? { noGeminiAnswer: true } : {}),
      ...(retryGemini ? { retryGemini: true } : recheck === undefined ? {} : { recheck }) };
  }

  async #geminiAnswerForProcess(target: ReadTarget, argv: readonly string[], recorded: GeminiAnswer, pid: number | undefined,
    isCurrent: () => boolean, confirmedBirth?: number) {
    const fromArgv = geminiLaunch(argv);
    const flaggedModel = parseGeminiModelAndEffort(flagValues(argv, ["--model"]).at(-1)).model;
    const explicit = flaggedModel === undefined ? undefined : geminiPair(fromArgv);
    const answer = geminiPair(recorded);
    const differs = explicit === undefined || answer === undefined || !sameGeminiPair(explicit, answer);
    const sinceMs = differs ? confirmedBirth ?? await this.#geminiProcessStart(target.terminalId, pid, isCurrent) : undefined;
    const checksBirth = confirmedBirth !== undefined || this.#options.readProcessStartedAt !== undefined;
    const unknownProcess = checksBirth && (pid === undefined || (differs && answer !== undefined && sinceMs === undefined));
    const older = sinceMs !== undefined && recorded.answerAtMs !== undefined && recorded.answerAtMs < sinceMs;
    const switching = older && explicit !== undefined && target.savedSwitch === undefined;
    const current = unknownProcess || older || (target.savedSwitch?.reason === "other-model" && recorded.answerAtMs === undefined) ? {} : recorded;
    const live = switching ? { ...answerValues(recorded), ...(recorded.effort === undefined ? { effortUnnamed: true as const } : {}) }
      : liveOf(current).live;
    return { fromArgv, current, switching, live, unknownProcess };
  }

  /** Whether a switch still waits for its first answer; drops the mark once it cannot. */
  #stillSwitching(terminalId: string, agentKind: SupportedAgentKind, sessionId: string | undefined): boolean {
    const switched = this.#modelSwitches.get(terminalId);
    if (switched === undefined) return false;
    // A new conversation, another agent or another kind starts without the mark.
    const replaced = MODEL_SWITCH_WAYS[agentKind] !== "menu" || (sessionId !== undefined && sessionId !== switched.sessionId);
    // A Codex session's records are followed by the live mode reader, which says when its newest answer was asked.
    const answered = agentKind === "codex" && (this.#options.readCodexAsked?.(sessionId) ?? 0) > switched.at;
    if (replaced || answered) this.#modelSwitches.delete(terminalId);
    return !replaced && !answered;
  }

  /** Model and effort: the session log's records first, so a change inside Muse outranks its launch flags. */
  async #readMuseLaunch(
    target: ReadTarget,
    argv: readonly string[],
  ): Promise<CacheEntry> {
    const readSessionLaunch = this.#options.readMuseSessionLaunch;
    const transcriptReadable = readSessionLaunch !== undefined && target.sessionId !== undefined;
    let recorded: MuseRecordedLaunch = {};
    let unread = false;
    let recheck: SessionRecheck | undefined;
    if (transcriptReadable) {
      const session = { sessionId: target.sessionId };
      const version = await this.#options.readMuseSessionVersion?.(session);
      recheck = version === undefined ? undefined : { kind: "muse", session, version };
      try {
        const { cutOff, ...read } = await readSessionLaunch(session);
        recorded = read;
        // Read again at the next list, though the file has not changed: there is more of it to read.
        if (cutOff === true) recheck = undefined;
        unread = cutOff === true;
      } catch (error: unknown) {
        this.#options.onDiagnostic?.(`session ${target.sessionId} log unreadable; model stays unknown`, error);
      }
    }
    const launch = joinMuseLaunch(recorded, museLaunch(argv));
    const settled = !unread && recheck === undefined && (!transcriptReadable || recorded.model !== undefined);
    // As a Gemini row: what the session recorded is live, so it outranks the host's launch record.
    const live = Object.keys(recorded).length === 0 ? {} : { live: recorded };
    return { kind: "read", launch, settled, ...live, ...(recheck === undefined ? {} : { recheck }) };
  }

  /**
   * Model: the transcript, then argv, then settings. Effort: `--effort`, the transcript, inline
   * `--settings`, then the settings files.
   */
  async #readClaudeLaunch(
    target: ReadTarget,
    argv: readonly string[],
    cwd: string | undefined,
    otherFlags: readonly string[] | undefined,
  ): Promise<CacheEntry> {
    const readSessionLaunch = this.#options.readSessionLaunch;
    const transcriptReadable = readSessionLaunch !== undefined && target.sessionId !== undefined && cwd !== undefined;
    let recorded: ObservedLaunchValues = {};
    let recheck: SessionRecheck | undefined;
    if (transcriptReadable) {
      const session = { sessionId: target.sessionId, cwd };
      // Taken before the read, so a write that lands during it changes the version and is read next time.
      const version = await this.#options.readSessionVersion?.(session);
      recheck = version === undefined ? undefined : { kind: "claude", session, version };
      const answer = await this.#readAnswer(target, session);
      if (answer === undefined) recheck = undefined;
      else recorded = answer;
    }
    let model = recorded.model ?? claudeArgvModel(argv);
    let effort = claudeFlagEffort(argv) ?? recorded.effort ?? settingsEffort(inlineSettings(argv), model);
    const readSettingsLaunch = this.#options.readSettingsLaunch;
    if (readSettingsLaunch !== undefined && (model === undefined || effort === undefined)) {
      try {
        const fromFiles = await readSettingsLaunch({ cwd, settingsFile: settingsFilePath(argv), model });
        model ??= fromFiles.model;
        effort ??= fromFiles.effort;
      } catch (error: unknown) {
        this.#options.onDiagnostic?.(`pane ${target.paneId} settings unreadable; skipped`, error);
      }
    }
    const profilePinned = flagValues(argv, ["--plugin-dir"]).some(path => PROFILE_PLUGIN_PATH.test(path)) ||
      target.sessionId !== undefined && await this.#options.readProfilePin?.(target.sessionId) === true;
    // The pane's folder, not the harness's: it is the one a switch relaunches in.
    let homeFolder = false;
    try {
      homeFolder = target.cwd !== undefined && await this.#options.readHomeFolder?.(target.cwd) === true;
    } catch (error: unknown) {
      this.#options.onDiagnostic?.(`pane ${target.paneId} folder unreadable; home check skipped`, error);
    }
    const launch: ReadLaunch = {
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(otherFlags === undefined ? {} : { otherFlags }),
      ...(profilePinned ? { profilePinned: true } : {}),
      ...(homeFolder ? { homeFolder: true } : {}),
    };
    // Until the session answers, argv and settings are guesses, so a list after the file changes looks again.
    const settled = !transcriptReadable || recorded.model !== undefined;
    return { kind: "read", launch, settled, ...liveOf(recorded), ...(recheck === undefined ? {} : { recheck }) };
  }
}

function answerValues({ model, effort }: ObservedLaunchValues): ObservedLaunchValues {
  return { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) };
}

function liveOf(recorded: ObservedLaunchValues): Readonly<{ live?: ObservedLaunchValues }> {
  return recorded.model === undefined ? {} : { live: answerValues(recorded) };
}

function withLiveLaunch(snapshot: RawAgentSnapshot, live: MuseRecordedLaunch | undefined,
  { unconfirmed, switching }: Readonly<{ unconfirmed: boolean; switching: boolean }>): RawAgentSnapshot {
  if (live === undefined && !unconfirmed && !switching) return snapshot;
  return { ...snapshot, live_launch: { ...live,
    ...(unconfirmed ? { unconfirmed: true as const } : {}), ...(switching ? { switching: true as const } : {}) } };
}

function sessionIdOf(snapshot: RawAgentSnapshot): string | undefined {
  const session = snapshot.agent_session;
  return session?.kind === "id" && session.value.length > 0 ? session.value : undefined;
}

function withObservedLaunch(
  snapshot: RawAgentSnapshot,
  launch: ReadLaunch,
): RawAgentSnapshot {
  const observed: RawObservedLaunch = {
    source: "observed",
    ...(launch.model === undefined ? {} : { model: launch.model }),
    ...(launch.effort === undefined ? {} : { effort: launch.effort }),
    ...(launch.otherFlags === undefined ? {} : { otherFlags: launch.otherFlags }),
    ...(launch.profilePinned === undefined ? {} : { profilePinned: launch.profilePinned }),
    ...(launch.homeFolder === undefined ? {} : { homeFolder: launch.homeFolder }),
  };
  return { ...snapshot, observed_launch: observed };
}
