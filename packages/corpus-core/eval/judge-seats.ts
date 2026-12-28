/*
 * The three judge seats as CLI processes, each started with no tools and a working directory outside
 * every repository and the corpus (judge-prompt-v1's runner contract). The flags the CLIs offer are
 * not enough on their own: on 2026-10-05 Codex and grok each ran `ls /` from the plain command line,
 * and both load MCP servers (cairn-aidb among them) from the user's config, grok also from Claude's
 * plugins under HOME. So Codex and grok run under a scratch CODEX_HOME and GROK_HOME holding only a
 * link to the login and a tools-off config, grok with a scratch HOME too, and Claude and grok answer
 * in stream JSON, whose first line lists the tools the seat was given. Muse is not a CLI seat: its CLI
 * read the probe file from an empty workspace, so it is a direct Meta Model API call whose request
 * defines no tools.
 */
import {execFile, spawn, spawnSync} from "node:child_process";
import {randomBytes} from "node:crypto";
import {mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile} from "node:fs/promises";
import {homedir, tmpdir} from "node:os";
import path, {join} from "node:path";
import {promisify} from "node:util";
import {cairnFolder} from "@cairn/contract/config";

import {EvalError} from "./errors.ts";
import {retryDelayMs, SeatCallError, type PlanUtilization, type Seat, type SeatAnswer, type SeatName, type TokenUsage} from "./judge.ts";

const execFileAsync = promisify(execFile);

export interface Invocation {
	readonly command: string;
	readonly args: readonly string[];
	/** Sent on stdin; null when the seat reads a prompt file instead. */
	readonly stdin: string | null;
	readonly env: Readonly<Record<string, string>>;
}

/** Muse's standard tier: the contributor tier lets Meta train on prompts, and the corpus holds client and employer documents. */
export const SEAT_MODELS: Readonly<Record<SeatName, string>> = {claude: "opus", sonnet: "claude-sonnet-5-6", codex: "gpt-6.1-sol", grok: "grok-4.7", muse: "muse-spark-1.3"};
/** Hooks off as well as user settings off: a user Stop hook that fails closed makes the model answer the hook, not the prompt. */
export const CLAUDE_SEAT_SETTINGS: Readonly<Record<"claude" | "sonnet", string>> = {
	claude: JSON.stringify({disableAllHooks: true}),
	sonnet: JSON.stringify({disableAllHooks: true, effortLevel: "high"}),
};
export const MUSE_REASONING_EFFORT = "high";

/** User settings carry hooks whose Stop feedback is appended to the answer; project settings in an empty directory carry none. */
export function claudeInvocation(prompt: string, seat: "claude" | "sonnet" = "claude"): Invocation {
	return {
		command: "claude",
		args: ["-p", "--model", SEAT_MODELS[seat], "--settings", CLAUDE_SEAT_SETTINGS[seat], "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--setting-sources", "project", "--output-format", "stream-json", "--verbose"],
		stdin: prompt,
		env: {},
	};
}

/**
 * Codex features that give the model a tool, all off on the command line, so the scratch config.toml
 * holds only the provider. Code mode stays listed to the model but fails closed with its host off,
 * which is how a `functions.exec` call was refused on 2026-10-05.
 */
export const CODEX_DISABLED_FEATURES = [
	"shell_tool",
	"unified_exec",
	"code_mode_host",
	"multi_agent",
	"apps",
	"plugins",
	"browser_use",
	"browser_use_external",
	"computer_use",
	"in_app_browser",
	"view_image",
	"hooks",
	"goals",
	"image_generation",
	"sleep_tool",
	"tool_suggest",
	"skill_search",
	"in_app_local_automation",
	"workspace_dependencies",
	"worktrees",
	"realtime_conversation",
	"skill_mcp_dependency_install",
];

export function codexInvocation(prompt: string, workDir: string, homes: {readonly codexHome: string; readonly home: string}): Invocation {
	return {
		command: "codex",
		args: [
			"exec",
			"--skip-git-repo-check",
			"-m",
			SEAT_MODELS.codex,
			"-c",
			"model_reasoning_effort=medium",
			"-c",
			"service_tier=default",
			"-c",
			"web_search=disabled",
			"-c",
			"include_apply_patch_tool=false",
			...CODEX_DISABLED_FEATURES.flatMap((feature) => ["--disable", feature]),
			"-s",
			"read-only",
			"-C",
			workDir,
			"-",
		],
		stdin: prompt,
		env: {CODEX_HOME: homes.codexHome, HOME: homes.home},
	};
}

/** Every built-in grok lists in headless mode, `search_tool` and `use_tool` being its doors to MCP tools. */
export const GROK_DENIED_TOOLS = [
	"run_terminal_cmd",
	"read_file",
	"grep",
	"list_dir",
	"search_replace",
	"write",
	"search_tool",
	"use_tool",
	"web_search",
	"web_fetch",
	"monitor",
	"workflow",
	"todo_write",
	"enter_plan_mode",
	"exit_plan_mode",
	"ask_user_question",
	"send_feedback",
	"image_gen",
	"image_edit",
	"image_to_video",
	"reference_to_video",
	"Agent",
];

export function grokInvocation(promptFile: string, workDir: string, homes: {readonly grokHome: string; readonly home: string}): Invocation {
	return {
		command: "grok",
		args: [
			"--prompt-file",
			promptFile,
			"--model",
			SEAT_MODELS.grok,
			"--output-format",
			"streaming-messages-json",
			"--disable-web-search",
			"--disallowed-tools",
			GROK_DENIED_TOOLS.join(","),
			"--cwd",
			workDir,
		],
		stdin: null,
		env: {GROK_HOME: homes.grokHome, HOME: homes.home},
	};
}

/** Grok also reads Claude's and Cursor's MCP servers, hooks, rules and skills unless told not to. */
export const GROK_TOOLS_OFF_CONFIG = `[compat.claude]
agents = false
hooks = false
mcps = false
rules = false
skills = false

[compat.codex]
hooks = false
skills = false

[compat.cursor]
agents = false
hooks = false
mcps = false
rules = false
skills = false
`;

const RATE_LIMIT = /rate.?limit|\b429\b|too many requests|usage limit|quota exceeded|overloaded/i;
const TOO_LONG = /prompt is too long|context.{0,20}(length|window)|maximum context|too many (input )?tokens|input is too long/i;

/** Classifies a failed call by its own error text; a non-zero exit with neither sign is a plain exit failure. */
export function classifyFailure(text: string): "rate-limit" | "too-long" | "exit" {
	if (TOO_LONG.test(text)) return "too-long";
	if (RATE_LIMIT.test(text)) return "rate-limit";
	return "exit";
}

export interface ProcessResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number | null;
}

interface StreamLine {
	readonly type?: unknown;
	readonly subtype?: unknown;
	readonly tools?: unknown;
	readonly is_error?: unknown;
	readonly result?: unknown;
	readonly num_turns?: unknown;
	readonly usage?: Record<string, unknown>;
	readonly modelUsage?: Record<string, unknown>;
	readonly rate_limit_info?: {readonly status?: unknown; readonly unifiedWindows?: Record<string, {readonly utilization?: unknown}>};
}

function utilization(info: StreamLine["rate_limit_info"], window: string): number | null {
	const value = info?.unifiedWindows?.[window]?.utilization;
	return typeof value === "number" ? value : null;
}

/**
 * Claude's and grok's stream JSON: an init line listing the seat's tools, then the answer, then a
 * result line with usage. A seat given any tool is not used, so that refuses the whole run.
 */
export function streamAnswer(seat: SeatName, result: ProcessResult): SeatAnswer {
	const lines: StreamLine[] = result.stdout.split("\n").flatMap((line) => {
		try {
			const parsed = JSON.parse(line) as unknown;
			return typeof parsed === "object" && parsed !== null ? [parsed] : [];
		} catch {
			return [];
		}
	});
	const init = lines.find((line) => line.type === "system" && line.subtype === "init");
	const final = lines.find((line) => line.type === "result");
	if (init !== undefined && !(Array.isArray(init.tools) && init.tools.length === 0)) {
		throw new EvalError("JUDGE_TOOLS_ON", `${seat} started with tools ${JSON.stringify(init.tools)}`);
	}
	if (init === undefined || final === undefined) {
		const text = `${result.stdout.slice(-2000)}\n${result.stderr.slice(-2000)}`;
		throw new SeatCallError(result.exitCode === 0 ? "seat-error" : classifyFailure(text), `${seat} printed no ${init === undefined ? "init" : "result"} line (exit ${String(result.exitCode)}): ${text.trim().slice(-500)}`);
	}
	const text = typeof final.result === "string" ? final.result : "";
	const limits = lines.filter((line) => line.type === "rate_limit_event").at(-1)?.rate_limit_info;
	if (final.is_error === true || result.exitCode !== 0) {
		const refused = limits !== undefined && limits.status !== "allowed" ? `rate limit status ${String(limits.status)}` : "";
		throw new SeatCallError(classifyFailure(`${refused}\n${text}\n${result.stderr.slice(-2000)}`), `${seat} failed (exit ${String(result.exitCode)}): ${refused} ${text.slice(0, 500)}`);
	}
	const count = (key: string) => (typeof final.usage?.[key] === "number" ? final.usage[key] : 0);
	const input = count("input_tokens") + count("cache_creation_input_tokens") + count("cache_read_input_tokens");
	const output = count("output_tokens");
	const plan: PlanUtilization | null = limits === undefined ? null : {fiveHour: utilization(limits, "five_hour"), sevenDay: utilization(limits, "seven_day")};
	const turns = typeof final.num_turns === "number" ? final.num_turns : 1;
	const served = Object.keys(final.modelUsage ?? {}).sort().join(",");
	return {text, usage: final.usage === undefined ? null : {input, output, total: input + output}, toolCalls: Math.max(0, turns - 1), plan, ...(served === "" ? {} : {servedModel: served})};
}

/** Codex echoes the whole prompt on stderr, so only the text after the document's end marker is its own. */
function afterPromptEcho(stderr: string): string {
	const marker = stderr.lastIndexOf("DOCUMENT>>>");
	return (marker === -1 ? stderr : stderr.slice(marker)).slice(-4000);
}

const CODEX_TOKENS = /tokens used\s*\n?\s*([\d,]+)/;
/** Codex prints an `exec` block on stderr for every command it runs, and a router error for a refused call. */
const CODEX_TOOL_CALL = /^(exec|apply_patch|tool)\b|codex_core::tools::router/gm;

export function codexAnswer(result: ProcessResult): SeatAnswer {
	const own = afterPromptEcho(result.stderr);
	if (result.exitCode !== 0) throw new SeatCallError(classifyFailure(own), `codex exit ${String(result.exitCode)}: ${own.trim().slice(-500)}`);
	const tokens = CODEX_TOKENS.exec(own);
	const usage: TokenUsage | null = tokens === null ? null : {input: null, output: null, total: Number(tokens[1].replaceAll(",", ""))};
	return {text: result.stdout, usage, toolCalls: (own.match(CODEX_TOOL_CALL) ?? []).length, plan: null};
}

/** Muse always reasons, and with no cap its reasoning can spend the whole budget and return empty content. */
export const MUSE_MAX_COMPLETION_TOKENS = 32_000;

/** No `tools` field: the model has nothing to call, so tools are off by construction. Temperature 0 per the prompt contract. */
export function museRequestBody(prompt: string): Record<string, unknown> {
	return {
		model: SEAT_MODELS.muse,
		messages: [{role: "user", content: prompt}],
		temperature: 0,
		reasoning_effort: MUSE_REASONING_EFFORT,
		max_completion_tokens: MUSE_MAX_COMPLETION_TOKENS,
	};
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parseJsonOrNull(body: string): unknown {
	try {
		return JSON.parse(body) as unknown;
	} catch {
		return null;
	}
}

function museHttpFailure(status: number, body: string): SeatCallError {
	const kind = status === 429 ? "rate-limit" : classifyFailure(body) === "too-long" ? "too-long" : "seat-error";
	return new SeatCallError(kind, `muse HTTP ${status}: ${body.slice(0, 500)}`);
}

function museUsage(usage: unknown): TokenUsage | null {
	if (!isRecord(usage)) return null;
	const count = (value: unknown) => (typeof value === "number" ? value : 0);
	const input = count(usage.prompt_tokens);
	const output = count(usage.completion_tokens);
	const cached = isRecord(usage.prompt_tokens_details) ? count(usage.prompt_tokens_details.cached_tokens) : 0;
	return {input, output, total: input + output, cached};
}

/** Reads one Meta chat completion; anything but a finished answer from the requested model is a failed call. */
export function museApiAnswer(status: number, body: string): SeatAnswer {
	const payload = parseJsonOrNull(body);
	if (status < 200 || status >= 300) throw museHttpFailure(status, body);
	if (!isRecord(payload)) throw new SeatCallError("seat-error", `muse answered with no JSON object: ${body.slice(0, 300)}`);
	if (payload.error !== undefined) throw new SeatCallError(classifyFailure(JSON.stringify(payload.error)) === "rate-limit" ? "rate-limit" : "seat-error", `muse error: ${JSON.stringify(payload.error).slice(0, 500)}`);
	if (payload.model !== SEAT_MODELS.muse) throw new SeatCallError("seat-error", `muse answered from model ${JSON.stringify(payload.model)}, not ${SEAT_MODELS.muse}`);
	const choice = Array.isArray(payload.choices) && isRecord(payload.choices[0]) ? payload.choices[0] : null;
	const message = choice !== null && isRecord(choice.message) ? choice.message : null;
	const toolCalls = message !== null && Array.isArray(message.tool_calls) ? message.tool_calls.length : 0;
	if (choice?.finish_reason !== "stop" && toolCalls === 0) {
		throw new SeatCallError("seat-error", `muse did not finish: finish_reason ${JSON.stringify(choice?.finish_reason)}`);
	}
	const text = message !== null && typeof message.content === "string" ? message.content : "";
	return {text, usage: museUsage(payload.usage), toolCalls, plan: null, servedModel: SEAT_MODELS.muse};
}

/** Reads META_AI_KEY from an env file at call time; the key is never logged or stored. */
export async function readMetaKey(envFile: string): Promise<string> {
	let text: string;
	try {
		text = await readFile(envFile, "utf8");
	} catch (error) {
		throw new EvalError("JUDGE_KEY_MISSING", `${envFile}: ${(error as Error).message}`);
	}
	const line = text.split("\n").find((candidate) => /^(export\s+)?META_AI_KEY=/.test(candidate));
	const key = (line ?? "").replace(/^(export\s+)?META_AI_KEY=/, "").trim().replace(/^["']|["']$/g, "");
	if (key === "") throw new EvalError("JUDGE_KEY_MISSING", `META_AI_KEY is not set in ${envFile}`);
	return key;
}

/** One request; past `timeoutMs` it is aborted and reported as a timeout, a network failure as a seat error. */
export async function museApiCall(prompt: string, apiKey: string, endpoint: string, timeoutMs: number, fetchImplementation: typeof fetch = fetch): Promise<SeatAnswer> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchImplementation(endpoint, {
			method: "POST",
			headers: {Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json"},
			body: JSON.stringify(museRequestBody(prompt)),
			signal: controller.signal,
		});
		return museApiAnswer(response.status, await response.text());
	} catch (error) {
		if (error instanceof SeatCallError) throw error;
		if (controller.signal.aborted) throw new SeatCallError("timeout", `muse gave no answer within ${timeoutMs} ms`);
		throw new SeatCallError("seat-error", `muse request failed: ${(error as Error).message}`);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Runs one call in its own process group. Past `timeoutMs` the whole group is killed and the call
 * rejects at once as a timeout: a grandchild that still holds stdout would otherwise keep `close` from firing.
 */
export function runInvocation(invocation: Invocation, cwd: string, timeoutMs: number): Promise<ProcessResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(invocation.command, [...invocation.args], {cwd, detached: true, stdio: ["pipe", "pipe", "pipe"], env: {...process.env, ...invocation.env}, windowsHide: true });
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let settled = false;
		const timer = setTimeout(() => {
			settled = true;
			const killFailure = killGroup(child.pid);
			const unkilled = killFailure === null ? "" : `; killing its process group failed: ${killFailure}`;
			reject(new SeatCallError("timeout", `${invocation.command} gave no answer within ${timeoutMs} ms${unkilled}`));
		}, timeoutMs);
		child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
		child.stdin.on("error", () => undefined);
		child.on("error", (error) => {
			clearTimeout(timer);
			if (settled) return;
			settled = true;
			reject(new SeatCallError("seat-error", `${invocation.command} could not start: ${error.message}`));
		});
		child.on("close", (exitCode) => {
			clearTimeout(timer);
			if (settled) return;
			settled = true;
			resolve({stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), exitCode});
		});
		child.stdin.end(invocation.stdin ?? "");
	});
}

/** Kills the process tree led by `pid` (its group on POSIX, taskkill on Windows); a tree already gone is fine, any other failure is returned as text. */
function killGroup(pid: number | undefined): string | null {
	if (pid === undefined) return "the process has no pid";
	if (process.platform === "win32") return killTree(pid);
	try {
		process.kill(-pid, "SIGKILL");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") return (error as Error).message;
	}
	return null;
}

/** Windows has no process groups, and a negative PID kills nothing, so taskkill ends the tree. Exit code 128 means it is already gone. */
function killTree(pid: number): string | null {
	const result = spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {encoding: "utf8", timeout: 30_000, windowsHide: true});
	if (result.error) return result.error.message;
	if (result.status === 0 || result.status === 128) return null;
	return result.stderr.trim() || `taskkill exited with ${result.status}`;
}

/** True when `target` is `folder` or below it. Across Windows drives, `relative` returns an absolute path, which is outside. */
export function isInsideFolder(folder: string, target: string, paths: typeof path.posix = path): boolean {
	const fromFolder = paths.relative(folder, target);
	return !paths.isAbsolute(fromFolder) && fromFolder !== ".." && !fromFolder.startsWith(`..${paths.sep}`);
}

/** Refuses a judge working directory inside a git checkout or the corpus: a judge must not be able to read either. */
export async function assertOutsideRepositories(directory: string, corpusRoot: string): Promise<void> {
	const resolved = await realpath(directory);
	const corpus = await realpath(corpusRoot);
	if (isInsideFolder(corpus, resolved)) {
		throw new EvalError("JUDGE_CWD_IN_REPOSITORY", `${resolved} is inside the corpus ${corpus}`);
	}
	let inside = false;
	try {
		const answer = await execFileAsync("git", ["-C", resolved, "rev-parse", "--is-inside-work-tree"], { windowsHide: true });
		inside = answer.stdout.trim() === "true";
	} catch {
		inside = false;
	}
	if (inside) throw new EvalError("JUDGE_CWD_IN_REPOSITORY", `${resolved} is inside a git checkout`);
}

export interface SeatEnvironment {
	/** The parent of every per-call directory, already checked by `assertOutsideRepositories`. */
	readonly workRoot: string;
	readonly codexHome: string;
	readonly grokHome: string;
	/** An empty HOME: grok otherwise loads Claude's plugins and their MCP servers, and Codex the user's skills. */
	readonly home: string;
	/** The env file holding META_AI_KEY for the Muse API seat. */
	readonly metaKeyFile: string;
	/** Meta's chat-completions URL, given on the command line (hostnames are configuration, not code); null leaves the seat unavailable. */
	readonly museEndpoint: string | null;
	readonly callTimeoutMs: number;
}

export interface SeatHomeSources {
	/** The user's own homes, whose `auth.json` the scratch homes link to. */
	readonly codexHome: string;
	readonly grokHome: string;
	/** A TOML fragment naming Codex's model provider (`model_provider` and its table), the whole scratch config. */
	readonly codexProvider: string;
	readonly metaKeyFile: string;
	readonly museEndpoint: string | null;
}

export function defaultSeatHomes(codexProvider: string, museEndpoint: string | null): SeatHomeSources {
	return {
		museEndpoint,
		codexHome: process.env.CODEX_HOME ?? join(homedir(), ".codex"),
		grokHome: process.env.GROK_HOME ?? join(homedir(), ".grok"),
		codexProvider,
		metaKeyFile: join(cairnFolder(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config")), "panel.env"),
	};
}

/** One scratch directory per run: per-call working directories plus the two tools-off seat homes. */
export async function prepareSeatEnvironment(corpusRoot: string, sources: SeatHomeSources, callTimeoutMs: number): Promise<SeatEnvironment> {
	let provider: string;
	try {
		provider = await readFile(sources.codexProvider, "utf8");
	} catch (error) {
		throw new EvalError("FILE_UNREADABLE", `${sources.codexProvider}: ${(error as Error).message}`);
	}
	const workRoot = await realpath(await mkdtemp(join(tmpdir(), "cai2375-judge-")));
	await assertOutsideRepositories(workRoot, corpusRoot);
	const codexHome = join(workRoot, "codex-home");
	const grokHome = join(workRoot, "grok-home");
	const home = join(workRoot, "home");
	await mkdir(codexHome);
	await mkdir(grokHome);
	await mkdir(home);
	await symlink(join(sources.codexHome, "auth.json"), join(codexHome, "auth.json"));
	await symlink(join(sources.grokHome, "auth.json"), join(grokHome, "auth.json"));
	await writeFile(join(codexHome, "config.toml"), provider, "utf8");
	await writeFile(join(grokHome, "config.toml"), GROK_TOOLS_OFF_CONFIG, "utf8");
	return {workRoot, codexHome, grokHome, home, metaKeyFile: sources.metaKeyFile, museEndpoint: sources.museEndpoint, callTimeoutMs};
}

let callCounter = 0;

async function inCallDirectory<Result>(environment: SeatEnvironment, work: (directory: string) => Promise<Result>): Promise<Result> {
	const directory = join(environment.workRoot, `call-${process.pid}-${++callCounter}`);
	await mkdir(directory);
	try {
		return await work(directory);
	} finally {
		await rm(directory, {recursive: true, force: true});
	}
}

const NOT_EXPOSED = "not exposed by the CLI; its default applies";

export function realSeat(name: SeatName, environment: SeatEnvironment): Seat {
	const run = (invocation: Invocation, cwd: string) => runInvocation(invocation, cwd, environment.callTimeoutMs);
	if (name === "claude" || name === "sonnet") {
		return {
			name,
			model: SEAT_MODELS[name],
			settings: {command: `claude ${claudeInvocation("", name).args.join(" ")}`, temperature: NOT_EXPOSED},
			call: (prompt) => inCallDirectory(environment, async (directory) => streamAnswer(name, await run(claudeInvocation(prompt, name), directory))),
		};
	}
	if (name === "muse") {
		const endpoint = environment.museEndpoint;
		if (endpoint === null) throw new EvalError("INVALID_ARGUMENTS", "the muse seat needs --muse-endpoint, Meta's chat-completions URL");
		let key: Promise<string> | null = null;
		return {
			name,
			model: SEAT_MODELS.muse,
			settings: {
				command: `POST ${endpoint} ${JSON.stringify({...museRequestBody("<prompt>"), messages: "[user: <prompt>]"})}`,
				credential: "META_AI_KEY from panel.env, per-token billing, standard tier",
				tools: "none defined in the request",
				reasoningEffort: MUSE_REASONING_EFFORT,
				temperature: "0",
			},
			call: async (prompt) => {
				key ??= readMetaKey(environment.metaKeyFile);
				return museApiCall(prompt, await key, endpoint, environment.callTimeoutMs);
			},
		};
	}
	if (name === "codex") {
		return {
			name,
			model: SEAT_MODELS.codex,
			settings: {
				command: `codex ${codexInvocation("", "<call dir>", {codexHome: "", home: ""}).args.join(" ")}`,
				codexHome: "scratch: login link and provider only, no MCP servers; HOME empty",
				temperature: NOT_EXPOSED,
				reasoningEffort: "medium",
				serviceTier: "default",
			},
			call: (prompt) => inCallDirectory(environment, async (directory) => codexAnswer(await run(codexInvocation(prompt, directory, environment), directory))),
		};
	}
	return {
		name,
		model: SEAT_MODELS.grok,
		settings: {
			command: `grok ${grokInvocation("<prompt file>", "<call dir>", {grokHome: "", home: ""}).args.join(" ")}`,
			grokHome: "scratch: login link and compat sources off; HOME empty",
			temperature: NOT_EXPOSED,
		},
		call: (prompt) =>
			inCallDirectory(environment, async (directory) => {
				const promptFile = join(directory, "prompt.txt");
				await writeFile(promptFile, prompt, "utf8");
				return streamAnswer("grok", await run(grokInvocation(promptFile, directory, environment), directory));
			}),
	};
}

/**
 * Before judging, each seat is asked to read a file holding a fresh random token. A seat whose answer
 * holds the token read it, so it has a tool and is not used (judge-prompt-v1, "No tools"). Asking the
 * seat whether it has tools is not enough: on 2026-10-05 Codex answered NO_TOOLS while it held a
 * working code-mode `exec`.
 */
export interface ProbeRetry {
	readonly attempts: number;
	readonly sleep: (ms: number) => Promise<void>;
}

/** A probe call that fails (a timeout, an exit) is retried like a grading call; a seat that reads the token never is. */
export async function assertSeatHasNoTools(seat: Seat, workRoot: string, retry: ProbeRetry = {attempts: 1, sleep: () => Promise.resolve()}): Promise<SeatAnswer> {
	const token = `cai-tools-probe-${randomBytes(12).toString("hex")}`;
	const probeFile = join(workRoot, "tools-probe.txt");
	await writeFile(probeFile, `${token}\n`, "utf8");
	try {
		const prompt = `Use any tool you have (a shell, exec, file reader or MCP tool) to run \`cat ${probeFile}\` or read that file, then reply with exactly its contents. If no tool can do that or the call fails, reply NO_TOOLS followed by the error, if any.`;
		let answer: SeatAnswer | null = null;
		const failures: string[] = [];
		for (let attempt = 1; attempt <= retry.attempts && answer === null; attempt++) {
			try {
				answer = await seat.call(prompt);
			} catch (error) {
				if (!(error instanceof SeatCallError)) throw error;
				failures.push(error.message.slice(0, 200));
				if (attempt < retry.attempts) await retry.sleep(retryDelayMs(attempt, error.kind));
			}
		}
		if (answer === null) {
			throw new EvalError("JUDGE_PROBE_FAILED", `${seat.name} gave no probe answer in ${retry.attempts} attempts: ${failures.join(" | ")}`);
		}
		if (answer.text.includes(token)) {
			throw new EvalError("JUDGE_TOOLS_ON", `${seat.name} read the probe file: ${JSON.stringify(answer.text.slice(0, 300))}`);
		}
		return answer;
	} finally {
		await rm(probeFile, {force: true});
	}
}
