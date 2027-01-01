import { MCP_LIST_REFUSAL_CAUSES, type ManagedRoute, type StartRefusalCause } from "@cairn/contract/fleet";
import {
  AGENT_EFFORT_LEVELS_BY_KIND,
  CORPUS_MCP_TOOL_NAMES,
  GEMINI_HELIUM_CUSTOM_MODELS,
  geminiEffortsInModelName,
  GEMINI_HELIUM_MODEL,
  INSTALLED_CORPUS_MCP_SERVER_NAMES,
  isSafeLaneSkillName,
  normalizeRepositoryKey,
  SUPPORTED_AGENT_KINDS,
  type AgentEffortLevel,
  type AgentRole,
  type SupportedAgentKind,
  isSetupCheckAgentName,
  SETUP_CHECK_CORPUS_TOOL,
} from "@cairn/contract";

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { SYSTEM_DURABLE_WRITE_OPERATIONS, writeFileDurably, type DurableWriteOperations } from "../durable-write.ts";
import type { GeminiChildEnvironment } from "../gemini-launch-env.ts";
import type { MuseLaunch } from "../muse-launch-env.ts";
import type { StarterRecordPrivacy } from "../gemini-agent-proof.ts";
import { parseGeminiModelAndEffort } from "../gemini-session-launch.ts";
import { CODEX_CATALOG_TIMEOUT_REASON, codexCommandRunner, type CodexCatalogRunnerOptions } from "../launch-models.ts";

export type LaunchFlagRequest = Readonly<{
  kind: string;
  model?: string;
  effort?: AgentEffortLevel;
}>;

export type LaunchFlagOutcome =
  | Readonly<{ accepted: true; flags: readonly string[] }>
  | Readonly<{ accepted: false; reason: string }>;

export type CorpusMcpFlagOutcome = Extract<LaunchFlagOutcome, { accepted: true }>
  | Readonly<{ accepted: false; reason: string; startCause?: StartRefusalCause; code?: "mcp-list-unavailable" }>;

/**
 * A launch route's flags, and the two ways its launch ends: `release` when no agent started, so
 * whatever the flags left on disk is removed, and `settle` when an agent started or may have.
 * A refusal carries `code` only when the spawn form must say why; otherwise it is invalid-payload.
 */
export type StandardLaunchRoute = Readonly<{ accepted: true; flags: readonly string[]; childEnv?: never;
  /** A Muse route: what its pane and its `muse serve` carry. */
  muse?: MuseLaunch; verify?: () => Promise<StartRefusalCause | undefined>;
  managedRoute?: ManagedRoute; gateway?: true; release?: () => void; resumesRecorded?: () => void;
  /** Puts a new Codex session on the paid list; runs before its pane starts. */
  recordSession?: (sessionId: string) => void;
      settle?: () => void; verifySettings?: () => void }>;

export type GeminiGatewayLaunchRoute = Readonly<{ accepted: true; flags: readonly string[]; childEnv: GeminiChildEnvironment;
  managedRoute: ManagedRoute; muse?: never; gateway?: true; release?: never; recordSession?: never; settle?: never; verifySettings?: never; resumesRecorded?: () => void;
  verify: () => Promise<StartRefusalCause | undefined>;
  /** Windows: the launch folder this start protected, so that its launcher does not protect it again. */
  launchRoot?: string }>;

export type LaunchRouteOutcome =
  | StandardLaunchRoute
  | GeminiGatewayLaunchRoute
  | Readonly<{
      accepted: false;
      reason: string;
      code?: "gateway-unreachable" | "gemini-never-opened";
      startCause?: StartRefusalCause;
      geminiGateway?: true;
      gatewayFailure?: "configuration" | "unavailable";
    }>;

// claude takes the effort as its own flag; codex takes it as a config override (CAI-1879). A kind
// with no row here takes no model or effort this connector knows how to spell.
const FLAG_SPELLINGS: Readonly<
  Partial<Record<SupportedAgentKind, Readonly<{ model: (value: string) => readonly string[]; effort: (value: string) => readonly string[] }>>>
> = {
  claude: {
    model: (value) => ["--model", value],
    effort: (value) => ["--effort", value],
  },
  codex: {
    model: (value) => ["-m", value],
    effort: (value) => ["-c", `model_reasoning_effort=${value}`],
  },
  muse: {
    model: (value) => ["--model", value],
    effort: (value) => ["--reasoning-effort", value],
  },
  gemini: {
    model: (value) => ["--model", value],
    effort: (value) => ["--effort", value],
  },
};

/** Whether agy takes this model's effort only as part of its name. */
export function geminiNamesEffort(base: string | undefined): boolean {
  return geminiEffortsInModelName(base) !== undefined;
}

function geminiModelWithEffort(model: string, effort: AgentEffortLevel): LaunchFlagOutcome | undefined {
  const base = parseGeminiModelAndEffort(model).model;
  const levels = geminiEffortsInModelName(base);
  if (base === undefined || levels === undefined) return undefined;
  if (!levels.includes(effort)) {
    return { accepted: false, reason: `agy offers ${base} at ${levels.join(", ")}, not ${effort}` };
  }
  return { accepted: true, flags: ["--model", `${base}-${effort}`] };
}

// agy's feedback survey takes a pasted Herdr prompt, and the prompt's Enter dismisses it (CAI-5850).
const GEMINI_SURVEY_SETTINGS = { showFeedbackSurvey: false };
const GEMINI_LAUNCH_SETTINGS = JSON.stringify(GEMINI_SURVEY_SETTINGS);
export const GEMINI_GATEWAY_SETTINGS = JSON.stringify({
  ...GEMINI_SURVEY_SETTINGS, modelProvider: "gemini", customModelsConfig: GEMINI_HELIUM_CUSTOM_MODELS,
});

/**
 * A gemini launch's `--settings` flags, which agy merges over the user's saved settings for that
 * session only. Uses a file path instead of inline JSON because herdr can start agy through
 * Windows PowerShell 5.1, which strips embedded double quotes. Writes the file only when missing
 * or changed, so a running agy with it open never blocks a rename. Other kinds take no flags.
 */
export function geminiSettingsFlags(kind: string, stateRoot: string | undefined,
  operations: DurableWriteOperations = SYSTEM_DURABLE_WRITE_OPERATIONS): LaunchFlagOutcome {
  if (kind !== "gemini" || stateRoot === undefined) return { accepted: true, flags: [] };
  const settingsPath = join(stateRoot, "agy-settings.json");
  if (readText(settingsPath, operations) !== GEMINI_LAUNCH_SETTINGS) {
    const written = writeFileDurably(settingsPath, GEMINI_LAUNCH_SETTINGS, 0o600, operations);
    if (!written.written) return { accepted: false, reason: `could not write ${settingsPath}: ${written.error}` };
  }
  return { accepted: true, flags: ["--settings", settingsPath] };
}

export type LaneHiddenSkillsConfig = Readonly<{
  skills: readonly string[];
  keepInRepositories: readonly string[];
}>;

/**
 * Only "lane" sessions on Claude or Codex hide skills, and only when the lane's repository is
 * unknown or not in `keepInRepositories`. Unknown or leader roles and Gemini keep the full list.
 */
export function resolveLaneHiddenSkills(
  config: LaneHiddenSkillsConfig | undefined,
  role: AgentRole | null | undefined,
  kind: string,
  repo: string | undefined,
): readonly string[] {
  if (role !== "lane" || (kind !== "claude" && kind !== "codex") || config === undefined || config.skills.length === 0) {
    return [];
  }
  const normalized = repo === undefined ? undefined : normalizeRepositoryKey(repo);
  if (normalized !== undefined && config.keepInRepositories.some((kept) => normalizeRepositoryKey(kept) === normalized)) {
    return [];
  }
  return [...new Set(config.skills)];
}

export function claudeSkillOverrideSettings(skills: readonly string[]): Readonly<{ skillOverrides: Readonly<Record<string, "off">> }> | undefined {
  if (skills.length === 0) return undefined;
  return { skillOverrides: Object.fromEntries(skills.map((skill) => [skill, "off" as const])) };
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Applies lane `extraSettings` over route/profile base settings so hidden `skillOverrides` take
 * precedence without replacing unrelated override entries on either object.
 */
export function mergeClaudeExtraSettings(
  base: Readonly<Record<string, unknown>> | undefined,
  extra: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  if (extra === undefined) return base ?? {};
  if (base === undefined) return extra;
  const merged = { ...base, ...extra };
  if (isPlainRecord(base.skillOverrides) && isPlainRecord(extra.skillOverrides)) {
    return { ...merged, skillOverrides: { ...base.skillOverrides, ...extra.skillOverrides } };
  }
  return merged;
}

/**
 * Uses TOML single-quoted literal strings because Windows Codex launches pass through PowerShell 5.1,
 * which strips embedded double quotes from native arguments.
 */
export function codexHiddenSkillFlags(skills: readonly string[]): readonly string[] {
  const safe = skills.filter(isSafeLaneSkillName);
  if (safe.length === 0) return [];
  return ["-c", `skills.config=[${safe.map((skill) => `{name='${skill}',enabled=false}`).join(",")}]`];
}

/** Adds the start folder to the settings file, since agy merges its list over the saved one. */
export function geminiTrustFlags(flags: readonly string[], workingDirectory: string, operations?: DurableWriteOperations): LaunchFlagOutcome {
  return withGeminiSettings(flags, () => ({ trustedWorkspaces: [...new Set([resolve(workingDirectory), realpathSync.native(workingDirectory)])] }), operations);
}

/** Lets a check's agent call the one tool the check asks for, for this start only; other agents keep their flags. */
export function geminiCheckFlags(kind: string, name: string, flags: readonly string[], operations?: DurableWriteOperations): LaunchFlagOutcome {
  if (kind !== "gemini" || !isSetupCheckAgentName(name)) return { accepted: true, flags };
  return withGeminiSettings(flags, () => ({ permissions: { allow: [`mcp(${CORPUS_MCP_SERVER_NAME}/${SETUP_CHECK_CORPUS_TOOL})`] } }), operations);
}

export function geminiCheckLogPath(stateRoot: string, name: string): string {
  return join(stateRoot, "setup-check-logs", `${name}.log`);
}

export async function prepareGeminiCheckLog(kind: string, name: string, stateRoot: string | undefined,
  platform: NodeJS.Platform, privacy?: StarterRecordPrivacy): Promise<string | undefined> {
  if (kind !== "gemini" || !isSetupCheckAgentName(name)) return undefined;
  if (stateRoot === undefined) throw new Error("The Gemini check log folder is unavailable.");
  const path = geminiCheckLogPath(stateRoot, name);
  const directory = join(stateRoot, "setup-check-logs");
  let created = false;
  try {
    if (platform === "win32") {
      if (privacy === undefined || !await privacy.makePrivateDirectory(directory)) throw new Error("The log folder is not private.");
    } else {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const folder = await lstat(directory);
      if (!folder.isDirectory() || (folder.mode & 0o077) !== 0 || (process.getuid !== undefined && folder.uid !== process.getuid())) {
        throw new Error("The log folder is not private.");
      }
    }
    const file = await open(path, "wx", 0o600);
    created = true;
    await file.close();
    if (platform === "win32" && (privacy === undefined || !await privacy.fileIsPrivate(path))) throw new Error("The log file is not private.");
    return path;
  } catch (error) {
    if (created) await rm(path, { force: true });
    throw new Error("The Gemini check log could not be prepared.", { cause: error });
  }
}

/**
 * Adds to a copy of the last `--settings` file, since agy reads only that one: a file with the
 * addition alone would drop the gateway. Each content gets its own file, so two starts never trade them.
 */
function withGeminiSettings(flags: readonly string[], added: () => Readonly<Record<string, unknown>>,
  operations: DurableWriteOperations = SYSTEM_DURABLE_WRITE_OPERATIONS): LaunchFlagOutcome {
  const at = flags.lastIndexOf("--settings") + 1;
  const base = at === 0 ? undefined : flags[at];
  if (base === undefined) return { accepted: false, reason: "no Gemini settings file to carry it" };
  try {
    const settings = JSON.parse(operations.read(base).toString("utf8")) as Record<string, unknown>;
    const contents = JSON.stringify({ ...settings, ...added() });
    const path = `${base.replace(/\.json$/u, "")}-${createHash("sha256").update(contents).digest("hex").slice(0, 16)}.json`;
    if (readText(path, operations) !== contents) {
      const written = writeFileDurably(path, contents, 0o600, operations);
      if (!written.written) return { accepted: false, reason: `could not write ${path}: ${written.error}` };
    }
    return { accepted: true, flags: flags.with(at, path) };
  } catch (error: unknown) {
    return { accepted: false, reason: `could not add it to ${base}: ${String(error)}` };
  }
}

// On any read failure the file is rewritten, and the write reports its own error.
function readText(path: string, operations: DurableWriteOperations): string | undefined {
  try {
    return operations.read(path).toString("utf8");
  } catch {
    return undefined;
  }
}

/** The one spelling of "Codex starts with plugins off"; a pin saved before it existed lacks this pair. */
export const CODEX_PLUGINS_OFF_FLAGS: readonly string[] = ["-c", "features.plugins=false"];

export const CODEX_HOOK_TRUST_BYPASS_FLAG = "--dangerously-bypass-hook-trust";

export function buildLaunchFlags(request: LaunchFlagRequest): LaunchFlagOutcome {
  if (request.kind !== "codex" && request.model === undefined && request.effort === undefined) {
    return { accepted: true, flags: [] };
  }
  const agentKind = SUPPORTED_AGENT_KINDS.find((candidate) => candidate === request.kind);
  const spelling = agentKind === undefined ? undefined : FLAG_SPELLINGS[agentKind];
  if (agentKind === undefined || spelling === undefined) {
    return {
      accepted: false,
      reason: `harness ${request.kind} takes no model or effort this connector knows how to spell`,
    };
  }
  const flags: string[] = request.kind === "codex"
    ? ["-c", "check_for_update_on_startup=false", ...CODEX_PLUGINS_OFF_FLAGS]
    : [];
  if (request.model !== undefined) {
    flags.push(...spelling.model(request.model));
  }
  if (request.effort !== undefined) {
    const accepted: readonly string[] = AGENT_EFFORT_LEVELS_BY_KIND[agentKind];
    if (!accepted.includes(request.effort)) {
      return {
        accepted: false,
        reason: `harness ${agentKind} does not accept effort ${request.effort}; it takes ${accepted.join(", ")}`,
      };
    }
    const folded = agentKind === "gemini" && request.model !== undefined
      ? geminiModelWithEffort(request.model, request.effort)
      : undefined;
    // A folded effort replaces the whole gemini flag list, which holds only `--model` so far.
    if (folded !== undefined) return folded;
    if (agentKind === "gemini" && request.effort === "minimal") {
      return { accepted: false, reason: `agy offers minimal effort only for ${GEMINI_HELIUM_MODEL}` };
    }
    flags.push(...spelling.effort(request.effort));
  }
  return { accepted: true, flags };
}

export { bypassLaunchFlags } from "./bypass-launch-flags.ts";

/** The Cairn MCP host a codex lane runs as its `cairn-corpus` server: `connector.corpusMcpHost`. */
export type CorpusMcpHost = Readonly<{ nodePath: string; serverPath: string }>;

/** An installed corpus server as `codex mcp get --json` reports it, reduced to what the override reads. */
export type CodexMcpRegistration = Readonly<{ name: string; enabled: boolean; disabledTools: readonly string[] }>;

export type CodexMcpRegistrationRead =
  | Readonly<{ read: true; registrations: readonly CodexMcpRegistration[] }>
  | Readonly<{ read: false; reason: string; startCause?: StartRefusalCause }>;

const CORPUS_MCP_SERVER_NAME = "cairn-corpus";

/**
 * Codex lanes get the Cairn host as their one corpus server, passed as per-launch `-c` overrides so
 * no config.toml is written, and the corpus tools are disabled on each installed server that also
 * serves them (CAI-2070). Values are TOML literal strings because herdr's Windows codex launch goes
 * through codex.ps1, and PowerShell 5.1 native argument passing strips embedded double quotes.
 */
export function codexCorpusMcpFlags(
  request: Readonly<{
    kind: string;
    host: CorpusMcpHost | undefined;
    registrations: readonly CodexMcpRegistration[];
  }>,
): LaunchFlagOutcome {
  if (request.kind !== "codex") {
    return { accepted: true, flags: [] };
  }
  if (request.host === undefined) {
    return {
      accepted: false,
      reason: "connector.corpusMcpHost is not configured on this machine; set connector.corpusMcpHost.nodePath"
        + " and connector.corpusMcpHost.serverPath (the Cairn MCP host bundle, packages/mcp/dist/server.mjs)"
        + ` so a codex lane starts with its ${CORPUS_MCP_SERVER_NAME} MCP server`,
    };
  }
  for (const field of ["nodePath", "serverPath"] as const) {
    if (request.host[field].includes("'")) {
      return {
        accepted: false,
        reason: `connector.corpusMcpHost.${field} contains a single quote, which a TOML literal string`
          + " cannot carry; move the file to a path without one",
      };
    }
  }
  const flags = [
    "-c",
    `mcp_servers.${CORPUS_MCP_SERVER_NAME}.command='${request.host.nodePath}'`,
    "-c",
    `mcp_servers.${CORPUS_MCP_SERVER_NAME}.args=['${request.host.serverPath}']`,
  ];
  const installedNames: readonly string[] = INSTALLED_CORPUS_MCP_SERVER_NAMES;
  for (const registration of request.registrations) {
    if (!registration.enabled || !installedNames.includes(registration.name)) {
      continue;
    }
    // A -c array replaces the configured one, so tools the user already disabled stay in it.
    const corpusTools: readonly string[] = CORPUS_MCP_TOOL_NAMES;
    const disabledTools = [
      ...registration.disabledTools.filter((tool) => !corpusTools.includes(tool)),
      ...corpusTools,
    ];
    const quoted = disabledTools.find((tool) => tool.includes("'"));
    if (quoted !== undefined) {
      return {
        accepted: false,
        reason: `codex MCP server ${registration.name} disables tool ${quoted}, whose single quote a TOML`
          + " literal string cannot carry",
      };
    }
    flags.push(
      "-c",
      `mcp_servers.${registration.name}.disabled_tools=[${disabledTools.map((tool) => `'${tool}'`).join(",")}]`,
    );
  }
  return { accepted: true, flags };
}

/**
 * Codex gives a session on its shared server that server's pane, so a Cairn start runs in a process of its
 * own and names its pane. Only when its flags define Cairn's server: Codex exits on a setting for an undefined one.
 * A profile start always gets --no-daemon, which is saved with the profile; the pane is not.
 * A TOML literal string cannot hold a quote, so such a pane is left out and Cairn's tools refuse by name.
 */
export function codexOwnPaneFlags(corpusFlags: readonly string[], paneId: string, profileStart: boolean) {
  const server = `mcp_servers.${CORPUS_MCP_SERVER_NAME}`;
  const definesServer = corpusFlags.some(flag => flag.startsWith(`${server}.command=`));
  return {
    process: definesServer || profileStart ? ["--no-daemon"] : [],
    pane: definesServer && !paneId.includes("'") ? ["-c", `${server}.env.HERDR_PANE_ID='${paneId}'`] : [],
  };
}

/** A check's agent may call the one tool the check asks for, so no permission prompt stops it. Gemini takes it from geminiCheckFlags. */
export function setupCheckToolFlags(kind: string, name: string, resumed = false): readonly string[] {
  if (resumed || !isSetupCheckAgentName(name)) return [];
  // One token with "=", because Claude's flag would otherwise take the arguments after it.
  if (kind === "claude") return [`--allowedTools=mcp__${CORPUS_MCP_SERVER_NAME}__${SETUP_CHECK_CORPUS_TOOL}`];
  return kind === "codex" ? ["-c", `mcp_servers.${CORPUS_MCP_SERVER_NAME}.tools.${SETUP_CHECK_CORPUS_TOOL}.approval_mode='approve'`] : [];
}

/** One server as `codex mcp list --json` names it. The list carries no disabled_tools key. */
export type CodexMcpListing = Readonly<{ name: string; enabled: boolean }>;

/** Reads `codex mcp list --json`; any shape it was not seen to have is a failed read, never "none". */
export function parseCodexMcpList(
  stdout: string,
): Readonly<{ read: true; servers: readonly CodexMcpListing[] }> | Readonly<{ read: false; reason: string }> {
  let listed: unknown;
  try {
    listed = JSON.parse(stdout.replace(/^\uFEFF/u, ""));
  } catch {
    return { read: false, reason: "codex mcp list --json printed text that is not JSON" };
  }
  if (!Array.isArray(listed)) {
    return { read: false, reason: "codex mcp list --json printed something other than a list" };
  }
  const servers: CodexMcpListing[] = [];
  for (const entry of listed as unknown[]) {
    if (typeof entry !== "object" || entry === null) {
      return { read: false, reason: "codex mcp list --json listed an entry that is not an object" };
    }
    const { name, enabled } = entry as Record<string, unknown>;
    if (typeof name !== "string" || typeof enabled !== "boolean") {
      return { read: false, reason: "codex mcp list --json listed a server without a name or enabled flag" };
    }
    servers.push({ name, enabled });
  }
  return { read: true, servers };
}

/**
 * Reads `codex mcp get <name> --json`, the only output that carries disabled_tools. A null value is
 * codex saying none are disabled; a missing key is unknown, so it is a failed read (CAI-2070).
 */
export function parseCodexMcpGet(
  stdout: string,
  name: string,
): Readonly<{ read: true; registration: CodexMcpRegistration }> | Readonly<{ read: false; reason: string }> {
  const command = `codex mcp get ${name} --json`;
  let got: unknown;
  try {
    got = JSON.parse(stdout.replace(/^\uFEFF/u, ""));
  } catch {
    return { read: false, reason: `${command} printed text that is not JSON` };
  }
  if (typeof got !== "object" || got === null || Array.isArray(got)) {
    return { read: false, reason: `${command} printed something other than an object` };
  }
  const entry = got as Record<string, unknown>;
  if (entry.name !== name || typeof entry.enabled !== "boolean") {
    return { read: false, reason: `${command} printed a different server or no enabled flag` };
  }
  if (!Object.hasOwn(entry, "disabled_tools")) {
    return { read: false, reason: `${command} printed no disabled_tools key, so the tools already disabled are unknown` };
  }
  const disabledTools = entry.disabled_tools;
  if (disabledTools === null) {
    return { read: true, registration: { name, enabled: entry.enabled, disabledTools: [] } };
  }
  if (!Array.isArray(disabledTools) || !disabledTools.every((tool) => typeof tool === "string")) {
    return { read: false, reason: `${command} printed a disabled_tools value that is not a list of names` };
  }
  return { read: true, registration: { name, enabled: entry.enabled, disabledTools } };
}

/**
 * The corpus flags for a launch, reading codex's MCP registrations only for a codex lane. An
 * override on a server codex has not registered stops codex at startup, so an unread list refuses.
 */
export async function resolveCorpusMcpFlags(
  request: Readonly<{
    kind: string;
    host: CorpusMcpHost | undefined;
    readRegistrations: () => Promise<CodexMcpRegistrationRead>;
  }>,
): Promise<CorpusMcpFlagOutcome> {
  const withoutRegistrations = codexCorpusMcpFlags({ kind: request.kind, host: request.host, registrations: [] });
  if (request.kind !== "codex" || !withoutRegistrations.accepted) {
    return withoutRegistrations;
  }
  const read = await request.readRegistrations();
  if (!read.read) {
    return {
      accepted: false,
      code: "mcp-list-unavailable",
      startCause: read.startCause ?? MCP_LIST_REFUSAL_CAUSES.unavailable,
      reason: `could not read this machine's codex MCP servers (${read.reason}), so the lane cannot be`
        + ` checked for a second server offering the corpus tools`,
    };
  }
  return codexCorpusMcpFlags({ kind: request.kind, host: request.host, registrations: read.registrations });
}

/**
 * Reads this machine's codex MCP registrations through codex itself: the list for which installed
 * corpus servers are enabled, then `mcp get` for each one's disabled tools. Only those servers come
 * back, since no other server gets an override.
 */
export function codexMcpRegistrationReader(
  options: CodexCatalogRunnerOptions = {},
): () => Promise<CodexMcpRegistrationRead> {
  const runList = codexCommandRunner(["mcp", "list", "--json"], options);
  const installedNames: readonly string[] = INSTALLED_CORPUS_MCP_SERVER_NAMES;
  return async () => {
    const listRun = await runList();
    if (listRun.kind !== "output") {
      return { read: false, reason: `codex mcp list --json: ${listRun.reason}`, startCause:
        listRun.reason === CODEX_CATALOG_TIMEOUT_REASON ? MCP_LIST_REFUSAL_CAUSES.timeout : MCP_LIST_REFUSAL_CAUSES.unavailable };
    }
    const listed = parseCodexMcpList(listRun.stdout);
    if (!listed.read) {
      return { ...listed, startCause: MCP_LIST_REFUSAL_CAUSES.invalidOutput };
    }
    const registrations: CodexMcpRegistration[] = [];
    for (const server of listed.servers) {
      if (!server.enabled || !installedNames.includes(server.name)) {
        continue;
      }
      const getRun = await codexCommandRunner(["mcp", "get", server.name, "--json"], options)();
      if (getRun.kind !== "output") {
        return { read: false, reason: `codex mcp get ${server.name} --json: ${getRun.reason}`, startCause: MCP_LIST_REFUSAL_CAUSES.detailsUnavailable };
      }
      const got = parseCodexMcpGet(getRun.stdout, server.name);
      if (!got.read) {
        return { ...got, startCause: MCP_LIST_REFUSAL_CAUSES.detailsUnavailable };
      }
      registrations.push(got.registration);
    }
    return { read: true, registrations };
  };
}
