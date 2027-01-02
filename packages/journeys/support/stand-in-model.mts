#!/usr/bin/env node
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parse as parseToml } from "smol-toml";
import { driverPath, isEntry } from "./driver-entry.mts";
import { COMMIT_STEP, PULL_REQUEST_STEP, type Step } from "./stand-in-work.mts";

type Agent = "claude" | "codex";
type Message = { role: string; content: unknown; tool_calls?: { id: string; function?: { name: string } }[]; tool_call_id?: string };
type Tool = { namespace?: string; function?: { name?: string } };
type Answer = { content: string } | { toolCalls: { name: string; arguments: string; namespace?: string }[] };
export type StandIn = { healthy: boolean; counts: () => Promise<Record<string, number> | undefined>; stop: () => Promise<Record<string, number> | undefined> };

export const STAND_IN_PORT = 47_821;
/** Not a credential: the stand-in accepts any token, and both agents refuse to start without one. */
export const STAND_IN_TOKEN = "stand-in-not-a-secret";
export const MODEL_PATHS: Readonly<Record<Agent, string>> = { codex: "/v1/responses", claude: "/v1/messages" };
/** A real model's turn lasts seconds, and lane start reads the pane's state between polls, so an instant reply is never seen running. */
const REPLY_DELAY_MS = 2_000;
/** Any "Reply with exactly <token>." ask gets that token, anything else READY; the latest ask wins because a lane's history keeps the brief. */
export function standInReply(messages: Message[]): string {
  return userTexts(messages).flatMap(text => [...text.matchAll(/Reply with exactly (\S+)\./gu)].map(match => match[1]!)).at(-1) ?? "READY";
}

function userTexts(messages: Message[]): string[] {
  return messages.filter(message => message.role === "user").flatMap(message => typeof message.content === "string" ? [message.content]
    : Array.isArray(message.content) ? message.content.flatMap((part: { text?: unknown }) => typeof part?.text === "string" ? [part.text] : []) : []);
}

/** What Claude itself puts around a prompt or a tool's result. The library joins a message's text parts, so these come off before the prompt is compared. */
const CLAUDE_NOTES = /<system-reminder>.*?<\/system-reminder>|\[Request interrupted by user(?: for tool use)?\]|^Tool loaded\.$/gmsu;
/** The one line the host puts before a prompt from the page; its form is owned by packages/contract/src/prompt-sender.ts. The host loads this file before that package is built. */
const SENDER_LINE = /^\[cairn-sender:[^\r\n\]]*\bid=[0-9a-f]{12,32}\]\r?\n/u;
type Asked = { step: Step | undefined; check: ToolCheck | undefined; call?: string; called?: string | undefined; result?: string };

/** Setup's check with a tool, as checkPrompt in packages/cli/src/setup-plane-agent.ts words it. */
type ToolCheck = { tool: string; server: string; marker: string };
function toolCheck(prompt: string): ToolCheck | undefined {
  const [, tool, server, marker] = /^Call the (\S+) tool of the (\S+) server once and use no other tool\. Then reply with exactly (\S+)\.$/u.exec(prompt) ?? [];
  return tool === undefined || server === undefined || marker === undefined ? undefined : { tool, server, marker };
}

function stepFor(prompt: string): Step | undefined {
  const branch = Number(/one-computer-(\d+)/u.exec(prompt)?.[1]);
  return [COMMIT_STEP, PULL_REQUEST_STEP].find(step => step.prompt(branch) === prompt);
}

/** The latest prompt without an answer. A result counts only for that prompt's own call, because Claude sends a new prompt together with an old call's result. */
function latestAsked(messages: Message[]): Asked | undefined {
  let asked: Asked | undefined;
  for (const message of messages) {
    const [prompt] = userTexts([message]).map(text => text.replaceAll(CLAUDE_NOTES, "").trim().replace(SENDER_LINE, "")).filter(Boolean);
    if (prompt !== undefined) asked = { step: stepFor(prompt), check: toolCheck(prompt) };
    else if (message.role === "assistant") asked = asked && message.tool_calls?.[0] ? { step: asked.step, check: asked.check, call: message.tool_calls[0].id, called: message.tool_calls[0].function?.name } : undefined;
    else if (message.role === "tool" && asked?.call !== undefined && message.tool_call_id === asked.call) asked.result = resultText(message.content);
  }
  return asked;
}

/** Claude's result is one text, Codex's a list of parts. */
function resultText(content: unknown): string {
  return Array.isArray(content) ? content.map((part: { text?: unknown }) => typeof part?.text === "string" ? part.text : "").join("\n") : String(content);
}

const CLAUDE_TOOL_LOADER = "ToolSearch";
/** Calls the tool and gives the marker only on its status lines, the ones requireToolAnswer in packages/cli/src/setup-check-fault.ts wants. Claude may have to load the tool first. */
function checkAnswer({ tool, server, marker }: ToolCheck, { called, result }: Asked, tools: Tool[]): Answer {
  const claudeName = `mcp__${server}__${tool}`, codexGroup = `mcp__${server.replaceAll("-", "_")}`;
  const offered = tools.find(({ namespace, function: offer }) => offer?.name === claudeName || (offer?.name === tool && namespace === codexGroup));
  if (result !== undefined && called !== CLAUDE_TOOL_LOADER) return { content: /^engine: \S/mu.test(result) && /^docs: \d+$/mu.test(result) ? marker : "The tool did not answer." };
  if (offered?.function?.name !== undefined) return { toolCalls: [{ name: offered.function.name, arguments: "{}", ...offered.namespace === undefined ? {} : { namespace: offered.namespace } }] };
  if (called === CLAUDE_TOOL_LOADER || !tools.some(({ function: offer }) => offer?.name === CLAUDE_TOOL_LOADER)) return { content: "The tool is not offered." };
  return { toolCalls: [{ name: CLAUDE_TOOL_LOADER, arguments: JSON.stringify({ query: `select:${claudeName}`, max_results: 1 }) }] };
}

/** The one-computer run's two prompts get a command, then a word on how it ended; setup's check gets its tool's call; everything else gets the plain reply. */
export function standInAnswer(messages: Message[], tools: Tool[] = []): Answer {
  const asked = latestAsked(messages), { step, result } = asked ?? {};
  if (asked?.check !== undefined && tools.length > 0) return checkAnswer(asked.check, asked, tools);
  // Only Claude's shell tool is named Bash; its side requests, such as a title for the session, offer no tools.
  if (step === undefined || !tools.some(tool => tool.function?.name === "Bash")) return { content: standInReply(messages) };
  if (result === undefined) return { toolCalls: [{ name: "Bash", arguments: JSON.stringify({ command: step.command, description: step.ask }) }] };
  // The library drops Claude's error flag, and a refusal quotes the command, so only the mark on its own line counts.
  return { content: result.split(/\r?\n/u).includes(step.mark) ? step.done : step.failed };
}

// Built from parts so the pre-build file needs no workspace import and carries no literal token prefix.
const TOKEN_PATTERNS = new RegExp(`${["github", "pat", ""].join("_")}[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]+`, "gu");
const AUTH_HEADER_VALUE = /(Authorization:\s*(?:Basic|Bearer|Cairn)\s+)\S+/giu;
const ACCESS_TOKEN_URL = /(x-access-token:)[^\s@]+/giu;
const FAILED_STEP_LINES = 10;
const FAILED_STEP_CHARS = 500;

/** Single-line log of a failed work step's last output lines, with tokens and supplied secrets removed. */
export function failedStepOutput(messages: Message[], tools: Tool[] = [], secrets: readonly string[] = []): string | undefined {
  const asked = latestAsked(messages), { step, result } = asked ?? {};
  if (step === undefined || result === undefined || !tools.some(tool => tool.function?.name === "Bash")) return undefined;
  if (result.split(/\r?\n/u).includes(step.mark)) return undefined;
  const clean = secrets.filter(Boolean).reduce((text, secret) => text.replaceAll(secret, "[redacted]"), result)
    .replace(AUTH_HEADER_VALUE, "$1[redacted]").replace(ACCESS_TOKEN_URL, "$1[redacted]").replace(TOKEN_PATTERNS, "[redacted]");
  const tail = clean.split(/\r?\n/u).map(line => line.trimEnd()).filter(Boolean).slice(-FAILED_STEP_LINES).join("\n").slice(-FAILED_STEP_CHARS);
  return `STAND_IN_STEP_FAILED ${step.ask} ${JSON.stringify(tail)}`;
}

/** Top-level keys go first: TOML would read them as part of any table the provisioned file already ends with. */
export function codexConfig(existing: string, port = STAND_IN_PORT): string {
  const selection = 'model = "stand-in"\nmodel_provider = "standin"\n';
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const providerBlock = `\n\n[model_providers.standin]\nname = "Stand-in"\nbase_url = "${baseUrl}"\nwire_api = "responses"\n`;
  const configuration = parseCodexConfig(existing);
  const { model, model_provider, model_providers, oss_provider } = configuration;
  const standIn = isObject(model_providers) ? model_providers.standin : undefined;
  if (!hasProfileModel(configuration)) {
    if (existing.startsWith(selection) && existing.includes(providerBlock)
      && model === "stand-in" && model_provider === "standin" && oss_provider === undefined && matchesStandIn(standIn, baseUrl)) return existing;
    if (!hasModelSelection(configuration) && standIn === undefined && (model_providers === undefined || isObject(model_providers))) {
      const configured = `${selection}${existing.trimEnd()}${providerBlock}`;
      parseCodexConfig(configured);
      return configured;
    }
  }
  throw new Error("Codex config already names a model or the stand-in provider");
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function parseCodexConfig(text: string): Record<string, unknown> {
  try {
    return parseToml(text);
  } catch {
    throw new Error("Codex config is invalid TOML");
  }
}

function hasModelSelection(config: Record<string, unknown>): boolean {
  return ["model", "model_provider", "oss_provider"].some(key => Object.hasOwn(config, key));
}

function hasProfileModel(config: Record<string, unknown>): boolean {
  const profiles = config.profiles;
  return Object.hasOwn(config, "profile") || (profiles !== undefined
    && (!isObject(profiles) || Object.values(profiles).some(profile => !isObject(profile) || hasModelSelection(profile))));
}

function matchesStandIn(provider: unknown, baseUrl: string): boolean {
  return isObject(provider) && Object.keys(provider).length === 3
    && provider.name === "Stand-in" && provider.base_url === baseUrl && provider.wire_api === "responses";
}

const jsonText = (value: object) => `${JSON.stringify(value, null, 2)}\n`;

/** Claude Code reads these only from settings.json; the same values in the launch environment leave it signed out. */
export function claudeSettings(existing: string | undefined, port = STAND_IN_PORT, manual = false): string {
  const settings: unknown = existing === undefined ? {} : JSON.parse(existing);
  if (!isObject(settings) || (settings.env !== undefined && !isObject(settings.env)) || (manual && settings.permissions !== undefined && !isObject(settings.permissions))) throw new Error("Claude settings are not an object");
  return jsonText({ ...settings, ...manual && { permissions: { ...settings.permissions as object | undefined, defaultMode: "default" } },
    env: { ...settings.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_AUTH_TOKEN: STAND_IN_TOKEN, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } });
}

/** A token-only Claude never runs onboarding, so without this, its first launch stops at the theme picker. */
export function claudeState(existing: string | undefined): string {
  const state: unknown = existing === undefined ? {} : JSON.parse(existing);
  if (!isObject(state)) throw new Error("Claude state is not an object");
  return jsonText({ ...state, hasCompletedOnboarding: true });
}

export const claudeStatePath = (home: string) => join(home, ".claude.json");

/** Saves the stand-in's key in Codex, or says that this machine has no Codex. */
type SaveCodexKey = (() => Promise<boolean>) | "no-codex";

/** Written before the inventory stage so the pre-install baseline already holds them; setup readiness needs Codex's saved key. */
export async function pointAgentsAtStandIn(home: string, saveCodexKey: SaveCodexKey, manual = false): Promise<void> {
  await configureStandIn(join(home, ".codex"), join(home, ".claude"), claudeStatePath(home), saveCodexKey, false, manual);
}

export async function configureStandIn(codexHome: string, claudeHome: string, state: string, saveCodexKey: SaveCodexKey, fileBacked = false, manual = false): Promise<void> {
  const readCurrent = (path: string) => readFile(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  const current = async (path: string) => (await readCurrent(path))?.toString("utf8");
  const write = async (path: string, text: string) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, text, { mode: 0o600 });
  };
  const claude = join(claudeHome, "settings.json");
  const claudeFiles = [[claude, claudeSettings(await current(claude), STAND_IN_PORT, manual)], [state, claudeState(await current(state))]] as const;
  if (saveCodexKey === "no-codex") {
    for (const [path, text] of claudeFiles) await write(path, text);
    return;
  }
  const codex = join(codexHome, "config.toml");
  const codexText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readCurrent(codex));
  const config = parseCodexConfig(codexText);
  if (fileBacked && config.cli_auth_credentials_store !== undefined && config.cli_auth_credentials_store !== "file") throw new Error("Stand-in requires file-backed Codex auth");
  const base = fileBacked && config.cli_auth_credentials_store === undefined ? `cli_auth_credentials_store = "file"\n${codexText}` : codexText;
  const configured = codexConfig(base);
  if (configured !== codexText) await write(codex, configured);
  for (const [path, text] of claudeFiles) await write(path, text);
  if (!await saveCodexKey()) throw new Error("Codex did not save the stand-in key");
}

export const readStandInJournal = () => fetch(`http://127.0.0.1:${STAND_IN_PORT}/__aimock/journal`, { signal: AbortSignal.timeout(10_000) })
  .then(async response => response.ok ? requestCounts(((await response.json()) as { path: string }[]).map(entry => entry.path)) : undefined);
export function requestCounts(paths: string[]): Record<string, number> {
  return paths.reduce((counts, path) => { const bare = path.split("?")[0]!; counts[bare] = (counts[bare] ?? 0) + 1; return counts; }, Object.create(null) as Record<string, number>);
}

/** Only requests between `before` and `counts` are counted; an unreadable side fails. `uncalled` agents ran only setup, which starts no agents. */
export function standInFailures(healthy: boolean, counts: Record<string, number> | undefined, started: Agent[], before: Record<string, number> | undefined, uncalled: Agent[] = []): string[] {
  if (!healthy) return ["STAND_IN_UNAVAILABLE"];
  const unreadable = counts === undefined || before === undefined ? " (request counts unreadable)" : "", made = (agent: Agent) => (counts?.[MODEL_PATHS[agent]] ?? 0) - (before?.[MODEL_PATHS[agent]] ?? 0);
  return [...started.filter(agent => unreadable !== "" || made(agent) < 1).map(agent => `STAND_IN_NOT_CALLED ${agent}${unreadable}`),
    ...uncalled.filter(agent => unreadable !== "" || made(agent) > 0).map(agent => `STAND_IN_CALLED_DURING_SETUP ${agent}${unreadable}`)];
}

/** Read over HTTP because on Windows a kill ends the child at once. The journal records a request only after its delayed reply, so it waits until every logged arrival is in. */
async function journalCounts(logFile: string, deadline = Date.now() + 30_000): Promise<Record<string, number> | undefined> {
  try {
    const counts = await readStandInJournal();
    const arrived = (await readFile(logFile, "utf8")).split(/\r?\n/u).filter(line => line.startsWith("STAND_IN_REQUEST ")).length;
    if (counts === undefined || Object.values(counts).reduce((sum, count) => sum + count, 0) >= arrived) return counts;
    if (Date.now() > deadline) return undefined;
    await wait(250);
    return await journalCounts(logFile, deadline);
  } catch { return undefined; }
}

/** Starts the stand-in as a child; its log holds request metadata and redacted failed work step output, because the Mac guest uploads it. Healthy once it reports bound within 30 seconds and GET /health answers. */
export async function startStandIn(node: string, logFile: string, countsFile: string): Promise<StandIn> {
  const log = await open(logFile, "a", 0o600);
  const child: ChildProcess = spawn(node, [driverPath("stand-in-model"), "serve"], { stdio: ["ignore", log.fd, log.fd, "ipc"], windowsHide: true });
  const exited = once(child, "exit").catch(() => undefined);
  const running = () => child.exitCode === null && child.signalCode === null;
  // Another server on the port would answer /health too, so our child must first say it bound.
  const bound = await new Promise<boolean>(settle => {
    const timer = setTimeout(() => settle(false), 30_000);
    child.once("message", () => { clearTimeout(timer); settle(true); });
    child.once("exit", () => { clearTimeout(timer); settle(false); });
  });
  if (child.connected) child.disconnect();
  const healthy = bound && running() && await fetch(`http://127.0.0.1:${STAND_IN_PORT}/health`, { signal: AbortSignal.timeout(2000) }).then(response => response.ok, () => false);
  const stop = async () => {
    const counts = running() ? await journalCounts(logFile) : undefined;
    if (running()) { child.kill("SIGTERM"); await Promise.race([exited, wait(10_000, undefined, { ref: false })]); }
    if (running()) child.kill("SIGKILL");
    await log.close();
    if (counts !== undefined) await writeFile(countsFile, JSON.stringify(counts), { mode: 0o600 });
    return counts;
  };
  return { healthy, counts: () => journalCounts(logFile), stop };
}

/** The stand-in's server, not started yet. */
export async function standInServer(port = STAND_IN_PORT, replyDelay = REPLY_DELAY_MS) {
  const { LLMock } = await import("@copilotkit/aimock");
  // Codex offers a tool server's tools as a group, which the library leaves out unless it's "extended".
  const mock = new LLMock({ port, host: "127.0.0.1", logLevel: "info", responsesTools: "extended" });
  mock.on({}, async request => { const kind = standInReply(request.messages.slice(-1)) !== "READY" ? "exact-reply" : standInReply(request.messages) !== "READY" ? "follow-up" : "other";
    console.log(`STAND_IN_REQUEST ${new Date().toISOString()} ${request._endpointType ?? "unknown"} ${kind} chars=${JSON.stringify(request.messages.at(-1)?.content ?? "").length}`);
    const answer = standInAnswer(request.messages, request.tools), called = "toolCalls" in answer ? ` calls ${answer.toolCalls[0]!.name}` : "";
    const failed = failedStepOutput(request.messages, request.tools);
    await wait(replyDelay);
    if (failed !== undefined) console.log(failed);
    console.log(`STAND_IN_REPLY ${new Date().toISOString()} ${kind}${called}`);
    return answer; });
  return mock;
}

async function serve(): Promise<void> {
  const mock = await standInServer();
  await mock.start();
  console.log(`STAND_IN_READY ${mock.url}`);
  process.send?.("ready");
}

if (isEntry(import.meta.url, "stand-in-model") && process.argv[2] === "serve") await serve();
