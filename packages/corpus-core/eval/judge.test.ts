import {appendFile, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, beforeEach, describe, expect, it} from "vitest";

import {
	CallLog,
	checkAnswer,
	GradeStore,
	loadJudgePrompt,
	renderPrompt,
	runJudging,
	SeatCallError,
	type CallEvent,
	type JudgePrompt,
	type JudgeTask,
	type JudgingOptions,
	type Seat,
	type SeatAnswer,
	type StoredGrade,
} from "./judge.ts";

const PROMPT_V1 = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "judge-prompt-v1.md");
const DOCUMENTS: ReadonlyMap<string, string> = new Map([
	["notes/relay.md", "# Relay\n\nThe staging relay now listens on port 8443\nbehind the load balancer.\n"],
	["notes/billing.md", "# Billing\n\nRefund emails go out nightly.\n"],
	["notes/export.md", "# Export\n\nThe nightly invoice export will run on the job queue.\n"],
]);
const TASKS: readonly JudgeTask[] = [
	{queryId: "q1", query: "which port does the staging relay use", doc: "notes/relay.md"},
	{queryId: "q1", query: "which port does the staging relay use", doc: "notes/billing.md"},
	{queryId: "q2", query: "why did the invoice export move", doc: "notes/export.md"},
];
const GOOD: ReadonlyMap<string, string> = new Map([
	["notes/relay.md", JSON.stringify({reason: "States the port.", quote: "listens on port 8443 behind the load balancer", grade: 2})],
	["notes/billing.md", JSON.stringify({reason: "Different subject.", quote: "", grade: 0})],
	["notes/export.md", JSON.stringify({reason: "Same export, no reason.", quote: "The nightly invoice export will run", grade: 1})],
]);
const fixture = (map: ReadonlyMap<string, string>, doc: string): string => {
	const value = map.get(doc);
	if (value === undefined) throw new Error(`no fixture for ${doc}`);
	return value;
};
const documentText = (doc: string) => fixture(DOCUMENTS, doc);
const good = (doc: string) => fixture(GOOD, doc);

const answer = (text: string): SeatAnswer => ({text, usage: {input: 100, output: 10, total: 110}, toolCalls: 0, plan: null});

/** A seat whose answer for each call comes from `script(doc, callNumberForThatDoc)`. */
function fakeSeat(script: (doc: string, call: number) => SeatAnswer | Error, name: Seat["name"] = "claude"): Seat & {prompts: string[]} {
	const prompts: string[] = [];
	const calls = new Map<string, number>();
	return {
		name,
		model: `${name}-model`,
		settings: {temperature: "not exposed"},
		prompts,
		call: (prompt) => {
			prompts.push(prompt);
			const doc = [...DOCUMENTS.keys()].find((path) => prompt.includes(`Document path: ${path}`)) ?? "";
			const call = (calls.get(doc) ?? 0) + 1;
			calls.set(doc, call);
			const outcome = script(doc, call);
			return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
		},
	};
}

let work: string;
let prompt: JudgePrompt;
beforeEach(async () => {
	work = await mkdtemp(join(tmpdir(), "cai2375-judge-test-"));
	prompt = await loadJudgePrompt(PROMPT_V1);
});
afterEach(async () => {
	await rm(work, {recursive: true, force: true});
});

async function options(seats: readonly Seat[], overrides: Partial<JudgingOptions> = {}): Promise<JudgingOptions & {sleeps: number[]}> {
	const sleeps: number[] = [];
	let tick = 0;
	return {
		tasks: TASKS,
		seats,
		concurrency: {},
		prompt,
		readDocument: (doc) => Promise.resolve(documentText(doc)),
		store: await GradeStore.open(join(work, "grades.jsonl")),
		log: new CallLog(join(work, "calls.jsonl")),
		clock: () => (tick += 1000),
		now: () => new Date(Date.UTC(2026, 9, 5, 14, 0, 0)),
		sleep: (ms) => {
			sleeps.push(ms);
			return Promise.resolve();
		},
		maxAttempts: 3,
		rateLimitStop: 5,
		sleeps,
		...overrides,
	};
}

async function storedLines(): Promise<StoredGrade[]> {
	const text = await readFile(join(work, "grades.jsonl"), "utf8").catch(() => "");
	return text.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as StoredGrade);
}

async function callEvents(): Promise<CallEvent[]> {
	const text = await readFile(join(work, "calls.jsonl"), "utf8").catch(() => "");
	return text.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as CallEvent);
}

describe("the judge prompt", () => {

	it("fills the three fields in one pass, sending the document exactly as written", () => {
		const rendered = renderPrompt("Q: {{query}}\nP: {{path}}\nD: {{document}}", {query: "a {{document}} b", path: "x.md", document: "costs $& and {{query}}"});
		expect(rendered).toBe("Q: a {{document}} b\nP: x.md\nD: costs $& and {{query}}");
	});
});

describe("the answer check", () => {
	const doc = {path: "notes/relay.md", text: documentText("notes/relay.md")};

	it("accepts the object with its keys in order and a quote found after collapsing whitespace", () => {
		expect(checkAnswer(`  ${good("notes/relay.md")}\n`, doc)).toStrictEqual({ok: true, reason: "States the port.", quote: "listens on port 8443 behind the load balancer", grade: 2});
		expect(checkAnswer(JSON.stringify({reason: "r", quote: "notes/relay", grade: 1}), doc)).toMatchObject({ok: true, grade: 1});
		expect(checkAnswer(JSON.stringify({reason: "r", quote: "", grade: 0}), doc)).toMatchObject({ok: true, grade: 0});
	});

	it("rejects bad JSON, a refusal and a fenced answer as not-json", () => {
		expect(checkAnswer("{\"reason\": \"r\", \"quote\": ", doc)).toMatchObject({ok: false, failure: "not-json"});
		expect(checkAnswer("I can't help with grading this document.", doc)).toMatchObject({ok: false, failure: "not-json"});
		expect(checkAnswer(`\`\`\`json\n${good("notes/relay.md")}\n\`\`\``, doc)).toMatchObject({ok: false, failure: "not-json"});
		expect(checkAnswer("[1, 2]", doc)).toMatchObject({ok: false, failure: "not-json"});
	});

	it("rejects an empty or unmatched quote for grade 1 or 2", () => {
		expect(checkAnswer(JSON.stringify({reason: "r", quote: "  ", grade: 2}), doc)).toMatchObject({ok: false, failure: "empty-quote"});
		expect(checkAnswer(JSON.stringify({reason: "r", quote: "listens on port 9443", grade: 1}), doc)).toMatchObject({ok: false, failure: "unmatched-quote"});
	});
});

describe("the judging runner", () => {

	it("stores one grade per pair with its judge, model, prompt version and time, from a blind prompt", async () => {
		const seat = fakeSeat((doc) => answer(good(doc)));
		const outcome = await runJudging(await options([seat]));
		expect(outcome.claude).toMatchObject({graded: 3, alreadyStored: 0, failed: [], stoppedForRateLimit: false, notAttempted: 0});
		const rows = await storedLines();
		expect(rows.map((row) => [row.query_id, row.doc, row.grade])).toStrictEqual([
			["q1", "notes/relay.md", 2],
			["q1", "notes/billing.md", 0],
			["q2", "notes/export.md", 1],
		]);
		expect(rows[0]).toMatchObject({judge: "claude", model: "claude-model", prompt_version: "v1", prompt_digest: prompt.templateDigest, graded_at: "2026-10-05T14:00:00.000Z", attempts: 1, settings: {temperature: "not exposed"}});
		expect(seat.prompts[0]).toBe(renderPrompt(prompt.template, {query: TASKS[0].query, path: TASKS[0].doc, document: documentText(TASKS[0].doc)}));
		expect((await callEvents()).map((event) => [event.outcome, event.elapsed_ms])).toStrictEqual([
			["graded", 1000],
			["graded", 1000],
			["graded", 1000],
		]);
	});

	it("retries bad JSON, a refusal, a missing quote and an unmatched quote, and stores only the good answer", async () => {
		const failures = ["{not json", "I can't help with that.", JSON.stringify({reason: "r", quote: "", grade: 2}), JSON.stringify({reason: "r", quote: "port 1234", grade: 2})];
		for (const failure of failures) {
			await rm(join(work, "grades.jsonl"), {force: true});
			await rm(join(work, "calls.jsonl"), {force: true});
			const seat = fakeSeat((doc, call) => answer(doc === "notes/relay.md" && call === 1 ? failure : good(doc)));
			const run = await options([seat]);
			await runJudging(run);
			const relay = (await storedLines()).filter((row) => row.doc === "notes/relay.md");
			expect(relay).toHaveLength(1);
			expect(relay[0]).toMatchObject({grade: 2, attempts: 2});
			expect((await callEvents()).filter((event) => event.doc === "notes/relay.md").map((event) => event.outcome)[1]).toBe("graded");
			expect(run.sleeps).toStrictEqual([2000]);
		}
	});

	it("never stores a failed call as 0, and lists the pair as failed after the last attempt", async () => {
		const seat = fakeSeat((doc) => answer(doc === "notes/billing.md" ? "not an answer" : good(doc)));
		const outcome = await runJudging(await options([seat]));
		expect((await storedLines()).some((row) => row.doc === "notes/billing.md")).toBe(false);
		expect(outcome.claude.failed).toStrictEqual([{queryId: "q1", doc: "notes/billing.md", lastFailure: "not-json: not an answer"}]);
		expect((await callEvents()).filter((event) => event.doc === "notes/billing.md").map((event) => event.outcome)).toStrictEqual(["not-json", "not-json", "not-json"]);
	});

	it("does not store a grade from a call that used a tool, and retries it", async () => {
		const seat = fakeSeat((doc, call) => (doc === "notes/relay.md" && call === 1 ? {...answer(good(doc)), toolCalls: 1} : answer(good(doc))));
		await runJudging(await options([seat]));
		expect((await callEvents()).filter((event) => event.doc === "notes/relay.md").map((event) => event.outcome)).toStrictEqual(["tool-use", "graded"]);
		expect((await storedLines()).find((row) => row.doc === "notes/relay.md")).toMatchObject({attempts: 2});
	});

	it("stops a seat that rate-limits call after call, leaving the rest unattempted", async () => {
		const seat = fakeSeat(() => new SeatCallError("rate-limit", "429 too many requests"));
		const run = await options([seat], {rateLimitStop: 2});
		const outcome = await runJudging(run);
		expect(seat.prompts).toHaveLength(2);
		expect(outcome.claude).toMatchObject({graded: 0, stoppedForRateLimit: true, notAttempted: 2});
		expect(run.sleeps).toStrictEqual([60_000]);
		expect(await storedLines()).toStrictEqual([]);
	});

	it("retries a call that timed out or crashed, logs each failed attempt, and keeps judging the other pairs", async () => {
		const seat = fakeSeat((doc, call) => (doc === "notes/relay.md" && call === 1 ? new SeatCallError("timeout", "claude gave no answer within 1200000 ms") : doc === "notes/export.md" && call === 1 ? new SeatCallError("exit", "exit 1") : answer(good(doc))));
		const run = await options([seat]);
		const outcome = await runJudging(run);
		expect(outcome.claude).toMatchObject({graded: 3, failed: [], notAttempted: 0});
		expect((await callEvents()).filter((event) => event.outcome !== "graded").map((event) => [event.doc, event.outcome, event.attempt])).toStrictEqual([
			["notes/relay.md", "timeout", 1],
			["notes/export.md", "exit", 1],
		]);
		expect(run.sleeps).toStrictEqual([10_000, 10_000]);
		expect((await storedLines()).map((row) => [row.doc, row.attempts])).toStrictEqual([
			["notes/relay.md", 2],
			["notes/billing.md", 1],
			["notes/export.md", 2],
		]);
	});

	it("resumes after a crash, asking only for grades not yet stored", async () => {
		const crashing = fakeSeat((doc) => (doc === "notes/export.md" ? new Error("judge process crashed the runner") : answer(good(doc))));
		await expect(runJudging(await options([crashing]))).rejects.toThrow(/crashed the runner/);
		expect((await storedLines()).map((row) => row.doc)).toStrictEqual(["notes/relay.md", "notes/billing.md"]);
		const resumed = fakeSeat((doc) => answer(good(doc)));
		const outcome = await runJudging(await options([resumed]));
		expect(outcome.claude).toMatchObject({graded: 1, alreadyStored: 2});
		expect(resumed.prompts).toHaveLength(1);
		expect((await storedLines()).map((row) => row.doc)).toStrictEqual(["notes/relay.md", "notes/billing.md", "notes/export.md"]);
	});

	it("grades again under a new prompt version, leaving the old grades in place", async () => {
		await runJudging(await options([fakeSeat((doc) => answer(good(doc)))]));
		const v2 = {...prompt, version: "v2"};
		const seat = fakeSeat((doc) => answer(good(doc)));
		const outcome = await runJudging(await options([seat], {prompt: v2}));
		expect(outcome.claude).toMatchObject({graded: 3, alreadyStored: 0});
		expect((await storedLines()).map((row) => row.prompt_version)).toStrictEqual(["v1", "v1", "v1", "v2", "v2", "v2"]);
	});

});

describe("the grades file", () => {
	const row = (doc: string): StoredGrade => ({
		query_id: "q1",
		doc,
		judge: "codex",
		model: "m",
		prompt_version: "v1",
		prompt_digest: "sha256:x",
		graded_at: "2026-10-05T14:00:00.000Z",
		grade: 1,
		reason: "r",
		quote: "q",
		attempts: 1,
		settings: {},
	});

	it("refuses a regrade of a stored pair, in memory and on disk", async () => {
		const path = join(work, "grades.jsonl");
		const store = await GradeStore.open(path);
		await store.add(row("a.md"));
		await expect(store.add({...row("a.md"), grade: 2})).rejects.toMatchObject({code: "DUPLICATE_GRADE"});
		expect((await GradeStore.open(path)).all()).toHaveLength(1);
		await appendFile(path, `${JSON.stringify(row("a.md"))}\n`);
		await expect(GradeStore.open(path)).rejects.toMatchObject({code: "DUPLICATE_GRADE"});
	});

	it("keeps a grade under a new prompt version beside the old one, and resumes per version", async () => {
		const path = join(work, "grades.jsonl");
		const store = await GradeStore.open(path);
		await store.add(row("a.md"));
		await store.add({...row("a.md"), prompt_version: "v2", grade: 2});
		const reopened = await GradeStore.open(path);
		expect(reopened.all().map((grade) => [grade.prompt_version, grade.grade])).toStrictEqual([
			["v1", 1],
			["v2", 2],
		]);
		expect(reopened.has("q1", "a.md", "codex", "v2")).toBe(true);
		expect(reopened.has("q1", "a.md", "codex", "v3")).toBe(false);
	});

	it("drops a torn final line left by a crash and keeps a complete one that lacks its newline", async () => {
		const path = join(work, "grades.jsonl");
		await writeFile(path, `${JSON.stringify(row("a.md"))}\n${JSON.stringify(row("b.md")).slice(0, 40)}`);
		const torn = await GradeStore.open(path);
		expect(torn.droppedTornLine).toBe(true);
		expect(torn.all().map((grade) => grade.doc)).toStrictEqual(["a.md"]);
		expect(await readFile(path, "utf8")).toBe(`${JSON.stringify(row("a.md"))}\n`);
		await appendFile(path, JSON.stringify(row("c.md")));
		const whole = await GradeStore.open(path);
		expect(whole.droppedTornLine).toBe(false);
		expect(whole.all().map((grade) => grade.doc)).toStrictEqual(["a.md", "c.md"]);
		await whole.add(row("d.md"));
		expect((await GradeStore.open(path)).all()).toHaveLength(3);
	});

	it("reads a snapshot of a file still being written without truncating its torn final line", async () => {
		const path = join(work, "grades.jsonl");
		const text = `${JSON.stringify(row("a.md"))}\n${JSON.stringify(row("b.md")).slice(0, 40)}`;
		await writeFile(path, text);
		expect((await GradeStore.snapshot(path)).map((grade) => grade.doc)).toStrictEqual(["a.md"]);
		expect(await readFile(path, "utf8")).toBe(text);
		await writeFile(path, `{"oops": 1}\n`);
		await expect(GradeStore.snapshot(path)).rejects.toMatchObject({code: "INVALID_GRADES_FILE"});
		await expect(GradeStore.snapshot(join(work, "missing.jsonl"))).rejects.toMatchObject({code: "FILE_UNREADABLE"});
	});

});
