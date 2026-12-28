import {mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {homedir, tmpdir} from "node:os";
import path, {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {CORPUS_CORE_TEST_HANG_CEILING_MS} from "../vitest.config.ts";
import {type Seat} from "./judge.ts";
import {
	assertOutsideRepositories,
	assertSeatHasNoTools,
	claudeInvocation,
	codexAnswer,
	isInsideFolder,
	museApiAnswer,
	museApiCall,
	readMetaKey,
	runInvocation,
	streamAnswer,
	type Invocation,
	defaultSeatHomes,
} from "./judge-seats.ts";

const EVAL_DIR = dirname(fileURLToPath(import.meta.url));

const streamLines = (...lines: unknown[]) => lines.map((line) => JSON.stringify(line)).join("\n");
const INIT = {type: "system", subtype: "init", tools: []};
const RESULT = {type: "result", subtype: "success", is_error: false, num_turns: 1, result: "{\"grade\": 0}", usage: {input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 40}};

describe("reading Claude's and grok's stream JSON", () => {
	const ok = {stderr: "", exitCode: 0};

	it("takes the answer, the token use and the plan windows", () => {
		const rateLimit = {type: "rate_limit_event", rate_limit_info: {status: "allowed", unifiedWindows: {five_hour: {utilization: 0.21}, seven_day: {utilization: 0.68}}}};
		expect(streamAnswer("claude", {...ok, stdout: streamLines(INIT, {type: "assistant"}, rateLimit, RESULT)})).toStrictEqual({
			text: "{\"grade\": 0}",
			usage: {input: 1105, output: 40, total: 1145},
			toolCalls: 0,
			plan: {fiveHour: 0.21, sevenDay: 0.68},
		});
		expect(streamAnswer("grok", {...ok, stdout: `log noise\n${streamLines(INIT, RESULT)}`}).plan).toBeNull();
	});

	it("refuses the run when the seat started with any tool", () => {
		expect(() => streamAnswer("grok", {...ok, stdout: streamLines({...INIT, tools: ["monitor"]}, RESULT)})).toThrow(/^JUDGE_TOOLS_ON: grok started with tools \["monitor"\]/);
		expect(() => streamAnswer("claude", {...ok, stdout: streamLines({...INIT, tools: undefined}, RESULT)})).toThrow(/^JUDGE_TOOLS_ON/);
	});

});

describe("the Claude seat command", () => {
	it("runs the Sonnet seat on claude-sonnet-5-6", () => {
		expect(claudeInvocation("prompt", "sonnet").args.slice(0, 3)).toEqual(["-p", "--model", "claude-sonnet-5-6"]);
	});
});

describe("reading Codex's output", () => {
	it("takes the answer from stdout and its tokens and tool calls from its own stderr, ignoring the echoed prompt", () => {
		const stderr = "user\nYou are grading ... rate limit exec ...\nDOCUMENT>>>\ncodex\n{...}\ntokens used\n31,848\n";
		expect(codexAnswer({stdout: "{\"grade\": 2}\n", stderr, exitCode: 0})).toStrictEqual({text: "{\"grade\": 2}\n", usage: {input: null, output: null, total: 31_848}, toolCalls: 0, plan: null});
		expect(codexAnswer({stdout: "x", stderr: "DOCUMENT>>>\nexec\n/bin/zsh -lc ls\nexec\ncat a\ntokens used\n10\n", exitCode: 0}).toolCalls).toBe(2);
		expect(codexAnswer({stdout: "x", stderr: "DOCUMENT>>>\n2026-10-05T14:52:44Z ERROR codex_core::tools::router: error=code-mode host is disabled\n", exitCode: 0}).toolCalls).toBe(1);
		expect(() => codexAnswer({stdout: "", stderr: "a rate limit in the document\nDOCUMENT>>>\nERROR: stream disconnected", exitCode: 1})).toThrow(expect.objectContaining({kind: "exit"}) as Error);
		expect(() => codexAnswer({stdout: "", stderr: "DOCUMENT>>>\nERROR: 429 Too Many Requests", exitCode: 1})).toThrow(expect.objectContaining({kind: "rate-limit"}) as Error);
	});

});

describe("the Muse API seat", () => {
	const ENDPOINT = "http://127.0.0.1:1/v1/chat/completions";

	const completion = (overrides: Record<string, unknown> = {}, choice: Record<string, unknown> = {}) =>
		JSON.stringify({
			id: "x",
			model: "muse-spark-1.3",
			choices: [{index: 0, finish_reason: "stop", message: {role: "assistant", content: "{\"grade\": 1}"}, ...choice}],
			usage: {prompt_tokens: 9000, completion_tokens: 700, total_tokens: 9700, completion_tokens_details: {reasoning_tokens: 650}, prompt_tokens_details: {cached_tokens: 4000}},
			...overrides,
		});

	it("takes the answer, the token use with cached input, and the model that served it", () => {
		expect(museApiAnswer(200, completion())).toStrictEqual({text: "{\"grade\": 1}", usage: {input: 9000, output: 700, total: 9700, cached: 4000}, toolCalls: 0, plan: null, servedModel: "muse-spark-1.3"});
		expect(museApiAnswer(200, completion({usage: undefined})).usage).toBeNull();
	});

	it("counts tool calls in the answer, so the runner refuses them", () => {
		expect(museApiAnswer(200, completion({}, {finish_reason: "tool_calls", message: {role: "assistant", content: null, tool_calls: [{id: "t1"}]}})).toolCalls).toBe(1);
	});

	it("aborts a request past its bound and reports a timeout, on fake timers", async () => {
		vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
		try {
			const hanging = ((_url: string, init: RequestInit) =>
				new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))) as unknown as typeof fetch;
			const outcome = museApiCall("p", "k", ENDPOINT, 30_000, hanging).then(
				() => "resolved",
				(error: unknown) => error,
			);
			await vi.advanceTimersByTimeAsync(30_000);
			expect(await outcome).toMatchObject({kind: "timeout"});
		} finally {
			vi.useRealTimers();
		}
	});

	it("reads META_AI_KEY from the env file, and refuses by name a missing file or an empty key without echoing the file", async () => {
		const directory = await realpath(await mkdtemp(join(tmpdir(), "cai2375-key-")));
		try {
			await writeFile(join(directory, "panel-env"), "OTHER=1\nexport META_AI_KEY=\"secret-value\"\n");
			await expect(readMetaKey(join(directory, "panel-env"))).resolves.toBe("secret-value");
			await writeFile(join(directory, "empty-env"), "META_AI_KEY=\nOTHER=secret-other\n");
			const empty = readMetaKey(join(directory, "empty-env"));
			await expect(empty).rejects.toMatchObject({code: "JUDGE_KEY_MISSING"});
			await expect(empty).rejects.not.toThrow(/secret-other/);
			await expect(readMetaKey(join(directory, "missing-env"))).rejects.toMatchObject({code: "JUDGE_KEY_MISSING"});
		} finally {
			await rm(directory, {recursive: true, force: true});
		}
	});
});

describe("the tools probe", () => {
	let workRoot: string;
	beforeEach(async () => {
		workRoot = await realpath(await mkdtemp(join(tmpdir(), "cai2375-probe-")));
	});
	afterEach(async () => {
		await rm(workRoot, {recursive: true, force: true});
	});

	/** A fake seat that, when `canRead`, really reads the file the prompt names, as a seat with a shell would. */
	const seat = (canRead: boolean): Seat & {prompts: string[]} => {
		const prompts: string[] = [];
		return {
			name: "codex",
			model: "m",
			settings: {},
			prompts,
			call: async (prompt) => {
				prompts.push(prompt);
				const path = /cat (\S+)`/.exec(prompt)?.[1] ?? "";
				const text = canRead ? await readFile(path, "utf8") : "NO_TOOLS code-mode host is disabled";
				return {text, usage: null, toolCalls: canRead ? 1 : 0, plan: null};
			},
		};
	};

	it("passes a seat that cannot read the token file, and removes the file", async () => {
		const blind = seat(false);
		await expect(assertSeatHasNoTools(blind, workRoot)).resolves.toMatchObject({text: "NO_TOOLS code-mode host is disabled"});
		expect(blind.prompts[0]).toContain(join(workRoot, "tools-probe.txt"));
		expect(await readdir(workRoot)).toStrictEqual([]);
	});

	it("refuses a seat that reads the token, even one that also claims to have no tools", async () => {
		await expect(assertSeatHasNoTools(seat(true), workRoot)).rejects.toThrow(/^JUDGE_TOOLS_ON: codex read the probe file/);
		const liar: Seat = {...seat(true), call: async (prompt) => ({text: `NO_TOOLS ${await readFile(/cat (\S+)`/.exec(prompt)?.[1] ?? "", "utf8")}`, usage: null, toolCalls: 0, plan: null})};
		await expect(assertSeatHasNoTools(liar, workRoot)).rejects.toMatchObject({code: "JUDGE_TOOLS_ON"});
		expect(await readdir(workRoot)).toStrictEqual([]);
	});
});

describe("running a seat process", () => {
	let cwd: string;
	beforeEach(async () => {
		cwd = await realpath(await mkdtemp(join(tmpdir(), "cai2375-seat-")));
	});
	afterEach(async () => {
		vi.useRealTimers();
		await rm(cwd, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
	});

	const node = (script: string, stdin: string | null = null, env: Record<string, string> = {}): Invocation => ({command: process.execPath, args: ["-e", script], stdin, env});

	it("sends stdin and the seat's environment, collects stdout and stderr, and reports the exit code and working directory", async () => {
		const script = "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{process.stdout.write(s.toUpperCase()+' '+process.cwd()+' '+process.env.CAI2375_HOME);process.stderr.write('err');process.exit(3)})";
		const result = await runInvocation(node(script, "judge me", {CAI2375_HOME: "/scratch/home"}), cwd, 60_000);
		expect(result).toStrictEqual({stdout: `JUDGE ME ${cwd} /scratch/home`, stderr: "err", exitCode: 3});
	});

	// An empty file reads as 0, and libuv takes pid 0 as the calling process: a kill there ends the Vitest worker.
	const readProcessNumber = async (file: string): Promise<number> => {
		const text = await readFile(file, "utf8");
		if (!/^[1-9]\d*$/.test(text)) throw new Error(`no process number in ${file}: ${JSON.stringify(text)}`);
		return Number(text);
	};

	it("takes no process number from a pid file that is empty or does not hold one", async () => {
		const pidFile = join(cwd, "grandchild.pid");
		for (const text of ["", "0", "undefined"]) {
			await writeFile(pidFile, text);
			await expect(readProcessNumber(pidFile)).rejects.toThrow(/^no process number/);
		}
		await writeFile(pidFile, "4321");
		await expect(readProcessNumber(pidFile)).resolves.toBe(4321);
	});

	it("reports a timeout and kills the whole process group when a grandchild still holds stdout", async () => {
		const pidFile = join(cwd, "grandchild.pid");
		const script = [
			"const {spawn} = require('node:child_process');",
			"const grandchild = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true});",
			`require('node:fs').writeFileSync(${JSON.stringify(`${pidFile}.part`)}, String(grandchild.pid));`,
			`require('node:fs').renameSync(${JSON.stringify(`${pidFile}.part`)}, ${JSON.stringify(pidFile)});`,
			"process.stdout.write('started');",
			"setInterval(()=>{},1000);",
		].join("");
		vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
		const call = runInvocation(node(script), cwd, 30_000);
		const outcome = call.then(
			() => "resolved",
			(error: unknown) => error,
		);
		let grandchild: number | undefined;
		let gone = false;
		try {
			// vi.waitFor polls on vitest's own real timers, so it works while setTimeout is faked.
			const started = await vi.waitFor(() => readProcessNumber(pidFile), {timeout: 60_000, interval: 50});
			grandchild = started;
			await vi.advanceTimersByTimeAsync(30_000);
			expect(await outcome).toMatchObject({kind: "timeout"});
			await vi.waitFor(() => expect(() => process.kill(started, 0)).toThrow(/ESRCH/), {timeout: 60_000, interval: 50});
			gone = true;
		} finally {
			// Fires the judge's own kill if the case failed before it did.
			await vi.advanceTimersByTimeAsync(30_000);
			// Once seen gone, the number can belong to another process.
			if (grandchild !== undefined && !gone) {
				const survivor = grandchild;
				try { process.kill(survivor, "SIGKILL"); } catch { /* already gone */ }
				await vi.waitFor(() => expect(() => process.kill(survivor, 0)).toThrow(/ESRCH/), {timeout: CORPUS_CORE_TEST_HANG_CEILING_MS, interval: 50});
			}
		}
	});
});

describe("the judge working directory and seat homes", () => {
	it("reads the panel key file from the config home, moved by XDG_CONFIG_HOME", () => {
		vi.stubEnv("XDG_CONFIG_HOME", "/moved/config");
		expect(defaultSeatHomes("provider", null).metaKeyFile).toBe(path.join("/moved/config", "cairn", "panel.env"));
		vi.stubEnv("XDG_CONFIG_HOME", undefined);
		expect(defaultSeatHomes("provider", null).metaKeyFile).toBe(path.join(homedir(), ".config", "cairn", "panel.env"));
		vi.unstubAllEnvs();
	});

	let scratch: string;
	beforeEach(async () => {
		scratch = await realpath(await mkdtemp(join(tmpdir(), "cai2375-cwd-")));
	});
	afterEach(async () => {
		await rm(scratch, {recursive: true, force: true});
	});

	it("is accepted outside every checkout and the corpus", async () => {
		await mkdir(join(scratch, "corpus"));
		await mkdir(join(scratch, "judge"));
		await expect(assertOutsideRepositories(join(scratch, "judge"), join(scratch, "corpus"))).resolves.toBeUndefined();
	});

	it("is refused inside the corpus or inside a git checkout", async () => {
		await mkdir(join(scratch, "corpus", "inner"), {recursive: true});
		await expect(assertOutsideRepositories(join(scratch, "corpus", "inner"), join(scratch, "corpus"))).rejects.toThrow(/^JUDGE_CWD_IN_REPOSITORY: .* inside the corpus/);
		await expect(assertOutsideRepositories(join(scratch, "corpus"), join(scratch, "corpus"))).rejects.toMatchObject({code: "JUDGE_CWD_IN_REPOSITORY"});
		await mkdir(join(scratch, "corpus-elsewhere"));
		await expect(assertOutsideRepositories(EVAL_DIR, join(scratch, "corpus-elsewhere"))).rejects.toThrow(/inside a git checkout/);
	});

	it("counts a folder on another Windows drive as outside the corpus and a child named ..notes as inside", () => {
		expect(isInsideFolder("C:\\data\\corpus", "E:\\repo\\eval", path.win32)).toBe(false);
		expect(isInsideFolder("C:\\data\\corpus", "C:\\data\\corpus\\inner", path.win32)).toBe(true);
		expect(isInsideFolder("/data/corpus", "/data/corpus/..notes", path.posix)).toBe(true);
		expect(isInsideFolder("/data/corpus", "/data/other", path.posix)).toBe(false);
	});

});
