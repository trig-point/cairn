import {mkdtemp, mkdir, readFile, rm, writeFile, access} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {CorpusWriteLockError} from "@cairn/core";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {WriteError} from "./errors.ts";
import {createHandoff, ROLLBACK_RESERVE_MS, type CreateHandoffRequest} from "./handoff.ts";
import {clearCorpusCache, loadCorpus} from "./corpus.ts";
import type {WriteDeadline} from "./stage-live.ts";

const publisherControl = vi.hoisted(() => ({calls: 0, throwAt: null as number | null}));
/** Which basenames a Windows scanner is holding, so rename and unlink fail with EPERM. */
const heldFiles: {rename: (name: string) => boolean; unlink: (name: string) => boolean} = vi.hoisted(() => ({rename: () => false, unlink: () => false}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const path = await import("node:path");
	const nameOf = (target: string) => path.basename(target);
	const held = (operation: string, target: string) =>
		Object.assign(new Error(`EPERM: operation not permitted, ${operation} '${nameOf(target)}'`), {code: "EPERM"});
	return {
		...actual,
		rename: async (source: string, target: string) => {
			if (heldFiles.rename(nameOf(target))) throw held("rename", target);
			return actual.rename(source, target);
		},
		unlink: async (target: string) => {
			if (heldFiles.unlink(nameOf(target))) throw held("unlink", target);
			return actual.unlink(target);
		},
	};
});

vi.mock("./stage-live.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./stage-live.ts")>();
	const {WriteError: PublisherWriteError} = await import("./errors.ts");
	return {
		...actual,
		publishToLive: async (...args: Parameters<typeof actual.publishToLive>) => {
			publisherControl.calls += 1;
			const result = await actual.publishToLive(...args);
			if (publisherControl.throwAt === publisherControl.calls) {
				throw new PublisherWriteError("DURABILITY_UNCONFIRMED", "publish completed before confirmation failed");
			}
			return result;
		},
	};
});

let root: string;
const NOW = () => new Date("2026-07-02T12:00:00.000Z");
const HANDOFF_DIR = "_global/personal/proj/handoffs";

beforeEach(async () => {
	clearCorpusCache();
	publisherControl.calls = 0;
	publisherControl.throwAt = null;
	heldFiles.rename = () => false;
	heldFiles.unlink = () => false;
	root = await mkdtemp(join(tmpdir(), "cairn-handoff-test-"));
	await authorizeRoot(root);
	// CAI-278: create_handoff now takes the corpus write lock, so point it at this test's own
	// coordinator rather than the developer's real one under $HOME.
	process.env.CAIRN_CORPUS_WRITE_LOCK_DB = join(root, "corpus-write-lock.db");
});
afterEach(async () => {
	clearCorpusCache();
	publisherControl.calls = 0;
	publisherControl.throwAt = null;
	delete process.env.CAIRN_CORPUS_WRITE_LOCK_DB;
	await rm(root, {recursive: true, force: true});
});

async function code(fn: () => Promise<unknown>): Promise<string | undefined> {
	try {
		await fn();
	} catch (err) {
		return err instanceof WriteError ? err.code : "OTHER";
	}
	return undefined;
}

/** A convention-valid handoff (banner + AgentRuntime body). `Supersedes` is a
 *  placeholder the tool must OVERWRITE authoritatively. */
function makeHandoff(opts?: {supersededBy?: string}): string {
	return [
		"---",
		"ConventionVersion: 3",
		"Author:            Operator",
		"Written:           2026-07-02",
		"Branch:            main @ abc1234",
		"PR:                n/a",
		"Verified:          2026-07-02",
		"Expires:           2026-08-02",
		"Modality:          ai-to-ai",
		"Supersedes:        SHOULD-BE-OVERWRITTEN",
		`SupersededBy:      ${opts?.supersededBy ?? "none"}`,
		"AuthoritativeSrc:  code",
		"DataClass:         internal",
		"---",
		"# Handoff",
		"",
		"AgentRuntime: Tool=claude-code Model=opus WorkingDir=/x MCPServers=[] Skills=[] StateRestore=n/a",
		"",
		"State of play.",
	].join("\n");
}

async function exists(absolutePath: string): Promise<boolean> {
	try {
		await access(absolutePath);
		return true;
	} catch {
		return false;
	}
}

async function seed(rel: string, content: string): Promise<void> {
	const abs = join(root, ...rel.split("/"));
	await mkdir(join(root, ...rel.split("/").slice(0, -1)), {recursive: true});
	await writeFile(abs, content, "utf8");
}

/** makeHandoff with its last header line replaced by `lastLine`, the shape that only parses
 *  cleanly when the header's own line break is dropped. */
function handoffEndingWith(lastLine: string): string {
	const lines = makeHandoff().split("\n");
	const closing = lines.indexOf("---", 1);
	lines.splice(closing, 0, lastLine);
	return lines.filter((line) => !line.startsWith("SupersededBy:") || line === lastLine).join("\n");
}

describe("createHandoff", () => {
	it("refuses handoffs in the reserved knowledge folder in any case", async () => {
		for (const directory of ["_knowledge", "_Knowledge", "_KNOWLEDGE"]) {
			await expect(createHandoff({
				relativePath: `${directory}/${HANDOFF_DIR}/2026-07-02-example-handoff.md`, content: makeHandoff(),
				scope: "topic:example", summary: "Example", source: "mcp:test", aidbRoot: root, now: NOW,
			})).rejects.toMatchObject({code: "INVALID_PATH", message: "_knowledge/ is reserved for the knowledge log"});
		}
	});

	it("refuses a header whose last line opens a quote it never closes, with nothing written", async () => {
		const rel = `${HANDOFF_DIR}/2026-07-02-unclosed-handoff.md`;
		const content = handoffEndingWith('SupersededBy:      "none\\"');
		expect(content).toContain('SupersededBy:      "none\\"\n---');
		expect(
			await code(() =>
				createHandoff({relativePath: rel, content, scope: "topic:unclosed", summary: "s", source: "mcp:x", aidbRoot: root, now: NOW}),
			),
		).toBe("CONVENTION_VIOLATION");
		expect(await exists(join(root, ...rel.split("/")))).toBe(false);
		expect(await exists(join(root, HANDOFF_DIR, "INDEX.md"))).toBe(false);
	});

	it("writes the dated file AND updates INDEX.md live, with NO _inbox/ artifact", async () => {
		const rel = `${HANDOFF_DIR}/2026-07-02-alpha-handoff.md`;
		const res = await createHandoff({
			relativePath: rel,
			content: makeHandoff(),
			scope: "topic:alpha",
			summary: "Alpha chain started",
			source: "mcp:claude-code",
			aidbRoot: root,
			now: NOW,
		});

		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("trust: trusted");
		expect(res.absolutePath.endsWith(join(...rel.split("/")))).toBe(true);
		expect("topicWarning" in res).toBe(false);

		const index = await readFile(join(root, ...res.indexPath.split("/")), "utf8");
		expect(index).toContain("| topic:alpha | 2026-07-02-alpha-handoff.md | active | Alpha chain started |");

		// Nothing was quarantined.
		expect(await exists(join(root, "_inbox"))).toBe(false);
	});

	it("rejects a non-handoff doc with NOT_A_HANDOFF", async () => {
		expect(
			await code(() =>
				createHandoff({
					relativePath: "_global/personal/proj/2026-07-02-foo-notes.md",
					content: "# Notes\n\nbody",
					scope: "topic:alpha",
					summary: "nope",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("NOT_A_HANDOFF");
	});

	it("refuses a secret in the body unless allow_secrets is set", async () => {
		const withSecret = makeHandoff().replace("State of play.", "token = gh" + "p_" + "a".repeat(36));
		expect(
			await code(() =>
				createHandoff({
					relativePath: `${HANDOFF_DIR}/2026-07-02-secret-handoff.md`,
					content: withSecret,
					scope: "topic:sec",
					summary: "s",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("SECRET_DETECTED");

		const res = await createHandoff({
			relativePath: `${HANDOFF_DIR}/2026-07-02-secret-handoff.md`,
			content: withSecret,
			scope: "topic:sec",
			summary: "s",
			source: "mcp:x",
			allowSecrets: true,
			aidbRoot: root,
			now: NOW,
		});
		expect(res.bytesWritten).toBeGreaterThan(0);
	});

	it("relinks the chain: prior SupersededBy, new Supersedes, INDEX head/status/summary", async () => {
		const priorRel = `${HANDOFF_DIR}/2026-07-01-alpha-handoff.md`;
		await seed(priorRel, makeHandoff({supersededBy: "none"}));
		await seed(
			`${HANDOFF_DIR}/INDEX.md`,
			[
				"# Handoff chains \u2014 proj",
				"",
				"| Scope | Head (current, unsuperseded) | Status | Summary |",
				"|---|---|---|---|",
				"| topic:alpha | 2026-07-01-alpha-handoff.md | active | old summary |",
				"",
			].join("\n"),
		);

		const newRel = `${HANDOFF_DIR}/2026-07-02-alpha-handoff.md`;
		const res = await createHandoff({
			relativePath: newRel,
			content: makeHandoff(),
			scope: "topic:alpha",
			summary: "new summary",
			status: "sealed",
			source: "mcp:claude-code",
			aidbRoot: root,
			now: NOW,
		});
		expect(res.supersedes).toBe("2026-07-01-alpha-handoff.md");

		const newDoc = await readFile(res.absolutePath, "utf8");
		expect(newDoc).toMatch(/Supersedes:\s+2026-07-01-alpha-handoff\.md/);

		const priorDoc = await readFile(join(root, ...priorRel.split("/")), "utf8");
		expect(priorDoc).toMatch(/SupersededBy:\s+2026-07-02-alpha-handoff\.md/);

		const index = await readFile(join(root, ...res.indexPath.split("/")), "utf8");
		expect(index).toContain("| topic:alpha | 2026-07-02-alpha-handoff.md | sealed | new summary |");
		expect(index).not.toContain("2026-07-01-alpha-handoff.md | active | old summary");
	});

	it("first-in-series: Supersedes 'none \u2014 first in series' and a fresh INDEX row appended", async () => {
		const rel = `${HANDOFF_DIR}/2026-07-02-beta-handoff.md`;
		const res = await createHandoff({
			relativePath: rel,
			content: makeHandoff(),
			scope: "topic:beta",
			summary: "Beta start",
			source: "mcp:claude-code",
			aidbRoot: root,
			now: NOW,
		});
		expect(res.supersedes).toBe(null);

		const newDoc = await readFile(res.absolutePath, "utf8");
		expect(newDoc).toContain("Supersedes:        none \u2014 first in series");

		const index = await readFile(join(root, ...res.indexPath.split("/")), "utf8");
		expect(index).toContain("| topic:beta | 2026-07-02-beta-handoff.md | active | Beta start |");
	});

	it.each([true, false])("aborts and rolls back on a stale INDEX (prior head: %s)", async (hasPrior) => {
		const priorRel = `${HANDOFF_DIR}/2026-07-01-alpha-handoff.md`;
		if (hasPrior) await seed(priorRel, makeHandoff({supersededBy: "none"}));
		const indexRel = `${HANDOFF_DIR}/INDEX.md`;
		await seed(
			indexRel,
			[
				"# Handoff chains \u2014 proj",
				"",
				"| Scope | Head (current, unsuperseded) | Status | Summary |",
				"|---|---|---|---|",
				hasPrior ? "| topic:alpha | 2026-07-01-alpha-handoff.md | active | old summary |" : "",
				"",
			].join("\n"),
		);
		const indexAbs = join(root, ...indexRel.split("/"));
		const newRel = `${HANDOFF_DIR}/2026-07-02-alpha-handoff.md`;
		const read = () => loadCorpus({aidbRoot: root, now: () => 0});

		const result = await code(() =>
			createHandoff({
				relativePath: newRel,
				content: makeHandoff(),
				scope: "topic:alpha",
				summary: "new summary",
				source: "mcp:x",
				aidbRoot: root,
				now: NOW,
				// Concurrent writer mutates INDEX between read and rewrite.
				beforeIndexWrite: async () => {
					expect((await read()).bodies.has(`${root}/${newRel}`)).toBe(true);
					await writeFile(indexAbs, (await readFile(indexAbs, "utf8")) + "\n| topic:z | z.md | active | z |\n", "utf8");
				},
			}),
		);
		expect(result).toBe("STALE_INDEX");
		expect((await read()).bodies.has(`${root}/${newRel}`)).toBe(false);

		// Rollback: the new handoff file must NOT exist.
		expect(await exists(join(root, ...newRel.split("/")))).toBe(false);
		// Prior head's SupersededBy is restored to its original value.
		if (hasPrior) {
			const priorDoc = await readFile(join(root, ...priorRel.split("/")), "utf8");
			expect(priorDoc).toMatch(/SupersededBy:\s+none/);
			expect(priorDoc).not.toContain("2026-07-02-alpha-handoff.md");
		}
	});

	it("keeps the new handoff and prior-head relink when prior-head durability is unconfirmed", async () => {
		const priorRel = `${HANDOFF_DIR}/2026-07-01-alpha-handoff.md`;
		const indexRel = `${HANDOFF_DIR}/INDEX.md`;
		await seed(priorRel, makeHandoff({supersededBy: "none"}));
		await seed(
			indexRel,
			"# Handoff chains\n\n| Scope | Head (current, unsuperseded) | Status | Summary |\n|---|---|---|---|\n| topic:alpha | 2026-07-01-alpha-handoff.md | active | old |\n",
		);
		publisherControl.throwAt = 2;
		const newRel = `${HANDOFF_DIR}/2026-07-02-alpha-handoff.md`;
		expect(
			await code(() =>
				createHandoff({
					relativePath: newRel,
					content: makeHandoff(),
					scope: "topic:alpha",
					summary: "new",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("DURABILITY_UNCONFIRMED");
		expect(await exists(join(root, ...newRel.split("/")))).toBe(true);
		expect(await readFile(join(root, ...priorRel.split("/")), "utf8")).toMatch(/SupersededBy:\s+2026-07-02-alpha-handoff\.md/);
		expect(await readFile(join(root, ...indexRel.split("/")), "utf8")).toContain("2026-07-01-alpha-handoff.md | active | old");
	});

	it("keeps the new handoff, prior-head relink, and INDEX when INDEX durability is unconfirmed", async () => {
		const priorRel = `${HANDOFF_DIR}/2026-07-01-alpha-handoff.md`;
		const indexRel = `${HANDOFF_DIR}/INDEX.md`;
		await seed(priorRel, makeHandoff({supersededBy: "none"}));
		await seed(
			indexRel,
			"# Handoff chains\n\n| Scope | Head (current, unsuperseded) | Status | Summary |\n|---|---|---|---|\n| topic:alpha | 2026-07-01-alpha-handoff.md | active | old |\n",
		);
		publisherControl.throwAt = 3;
		const newRel = `${HANDOFF_DIR}/2026-07-02-alpha-handoff.md`;
		expect(
			await code(() =>
				createHandoff({
					relativePath: newRel,
					content: makeHandoff(),
					scope: "topic:alpha",
					summary: "new",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("DURABILITY_UNCONFIRMED");
		expect(await exists(join(root, ...newRel.split("/")))).toBe(true);
		expect(await readFile(join(root, ...priorRel.split("/")), "utf8")).toMatch(/SupersededBy:\s+2026-07-02-alpha-handoff\.md/);
		expect(await readFile(join(root, ...indexRel.split("/")), "utf8")).toContain("2026-07-02-alpha-handoff.md | active | new");
	});

	it("stamps the new handoff file trust: trusted", async () => {
		const rel = `${HANDOFF_DIR}/2026-07-02-gamma-handoff.md`;
		const res = await createHandoff({
			relativePath: rel,
			content: makeHandoff(),
			scope: "topic:gamma",
			summary: "g",
			source: "mcp:claude-code",
			aidbRoot: root,
			now: NOW,
		});
		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("trust: trusted");
		expect(onDisk).not.toContain("trust: untrusted");
	});

	it("rejects a poisoned INDEX Head that is not a bare handoff basename (F2 path injection)", async () => {
		// A hand-edited/corrupt Head cell must NOT be used as path material: it
		// would otherwise resolve inside the root (past ESCAPES_ROOT) and clobber a
		// non-handoff live doc on relink.
		const victimRel = "_global/personal/proj/postmortems/2026-01-01-foo-postmortem.md";
		await seed(victimRel, "# untouched postmortem\n");
		await seed(
			`${HANDOFF_DIR}/INDEX.md`,
			[
				"# Handoff chains \u2014 proj",
				"",
				"| Scope | Head (current, unsuperseded) | Status | Summary |",
				"|---|---|---|---|",
				"| topic:alpha | ../postmortems/2026-01-01-foo-postmortem.md | active | poisoned |",
				"",
			].join("\n"),
		);
		const newRel = `${HANDOFF_DIR}/2026-07-02-alpha-handoff.md`;

		expect(
			await code(() =>
				createHandoff({
					relativePath: newRel,
					content: makeHandoff(),
					scope: "topic:alpha",
					summary: "s",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("INVALID_PATH");

		// The traversal target is untouched and no new handoff file was created.
		expect(await readFile(join(root, ...victimRel.split("/")), "utf8")).toBe("# untouched postmortem\n");
		expect(await exists(join(root, ...newRel.split("/")))).toBe(false);
	});

	it("stamps Scope authoritatively from the arg, overriding a contradicting/absent body (F8)", async () => {
		// Body omits Scope AND a second run contradicts it: both must end up equal
		// to the `scope` arg keying the INDEX row.
		const relOmit = `${HANDOFF_DIR}/2026-07-02-omit-handoff.md`;
		const resOmit = await createHandoff({
			relativePath: relOmit,
			content: makeHandoff(), // no Scope: line
			scope: "topic:omit",
			summary: "s",
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		expect(await readFile(resOmit.absolutePath, "utf8")).toMatch(/^Scope:\s+topic:omit$/m);

		const relBad = `${HANDOFF_DIR}/2026-07-02-contradict-handoff.md`;
		// Contradicting Scope in the FRONTMATTER (where it's authoritative).
		const contradicting = makeHandoff().replace(
			"AuthoritativeSrc:  code",
			"Scope:             topic:WRONG\nAuthoritativeSrc:  code",
		);
		const resBad = await createHandoff({
			relativePath: relBad,
			content: contradicting,
			scope: "topic:right",
			summary: "s",
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		const badDoc = await readFile(resBad.absolutePath, "utf8");
		expect(badDoc).toMatch(/^Scope:\s+topic:right$/m);
		expect(badDoc).not.toContain("topic:WRONG");
	});

	it("REPLACES (not duplicates) SupersededBy when the prior head has CRLF line endings (F4)", async () => {
		const priorRel = `${HANDOFF_DIR}/2026-07-01-alpha-handoff.md`;
		const priorCrlf = makeHandoff({supersededBy: "none"}).replace(/\n/g, "\r\n");
		await seed(priorRel, priorCrlf);
		await seed(
			`${HANDOFF_DIR}/INDEX.md`,
			[
				"# Handoff chains \u2014 proj",
				"",
				"| Scope | Head (current, unsuperseded) | Status | Summary |",
				"|---|---|---|---|",
				"| topic:alpha | 2026-07-01-alpha-handoff.md | active | old |",
				"",
			].join("\n"),
		);
		const newRel = `${HANDOFF_DIR}/2026-07-02-alpha-handoff.md`;
		await createHandoff({
			relativePath: newRel,
			content: makeHandoff(),
			scope: "topic:alpha",
			summary: "new",
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		const priorDoc = await readFile(join(root, ...priorRel.split("/")), "utf8");
		const supersededByCount = (priorDoc.match(/^SupersededBy:/gm) ?? []).length;
		expect(supersededByCount).toBe(1);
		expect(priorDoc).toMatch(/SupersededBy:\s+2026-07-02-alpha-handoff\.md/);
	});
});

describe("createHandoff under the connector's deadline", () => {
	const PRIOR = "2026-07-01-alpha-handoff.md";
	const SUCCESSOR = "2026-07-02-alpha-handoff.md";
	const INDEX = "INDEX.md";
	const RESERVE = ROLLBACK_RESERVE_MS;
	const inChain = (name: string) => join(root, ...HANDOFF_DIR.split("/"), name);

	async function seedChain(): Promise<{prior: Buffer; index: Buffer}> {
		await seed(`${HANDOFF_DIR}/${PRIOR}`, makeHandoff({supersededBy: "none"}));
		await seed(
			`${HANDOFF_DIR}/${INDEX}`,
			"# Handoff chains\n\n| Scope | Head (current, unsuperseded) | Status | Summary |\n|---|---|---|---|\n| topic:alpha | 2026-07-01-alpha-handoff.md | active | old |\n",
		);
		return {prior: await readFile(inChain(PRIOR)), index: await readFile(inChain(INDEX))};
	}

	async function expectRolledBack(before: {prior: Buffer; index: Buffer}): Promise<void> {
		expect(await readFile(inChain(PRIOR))).toEqual(before.prior);
		expect(await readFile(inChain(INDEX))).toEqual(before.index);
		expect(await exists(inChain(SUCCESSOR))).toBe(false);
	}

	/** A deadline whose clock moves only when a retry waits. */
	function stepped(budgetMs: number): {deadline: WriteDeadline; waits: string[]; advance: (milliseconds: number) => void; waitForRename: NonNullable<CreateHandoffRequest["waitForRename"]>} {
		let elapsed = 0;
		const waits: string[] = [];
		return {
			deadline: {remainingMs: () => budgetMs - elapsed},
			waits,
			advance: (milliseconds) => {
				elapsed += milliseconds;
			},
			waitForRename: (targetAbs, milliseconds) => {
				waits.push(`${basename(targetAbs)} ${milliseconds}`);
				elapsed += milliseconds;
				return Promise.resolve();
			},
		};
	}

	async function publish(deadline: WriteDeadline | undefined, hooks: Partial<CreateHandoffRequest> = {}): Promise<{code: string; message: string; cause?: unknown}> {
		try {
			await createHandoff({
				relativePath: `${HANDOFF_DIR}/${SUCCESSOR}`,
				content: makeHandoff(),
				scope: "topic:alpha",
				summary: "new",
				source: "mcp:x",
				aidbRoot: root,
				now: NOW,
				platform: "win32",
				...(deadline === undefined ? {} : {deadline}),
				...hooks,
			});
			return {code: "published", message: ""};
		} catch (error) {
			return error instanceof WriteError ? {code: error.code, message: error.message, cause: error.cause} : {code: "OTHER", message: String(error)};
		}
	}

	it.each([
		{name: "expiry while the prior head is held leaves it untouched", held: PRIOR, budget: RESERVE + 100, waits: [`${PRIOR} 50`]},
		{name: "expiry while INDEX is held restores the prior head", held: INDEX, budget: RESERVE + 100, waits: [`${INDEX} 50`]},
		{
			name: "a forward backoff that would cross the rollback reserve is refused before it sleeps",
			held: INDEX,
			budget: RESERVE + 350,
			waits: [`${INDEX} 50`, `${INDEX} 100`, `${INDEX} 200`],
		},
	])("$name", async ({held, budget, waits}) => {
		const before = await seedChain();
		heldFiles.rename = (name) => name === held;
		const clock = stepped(budget);
		expect((await publish(clock.deadline, {waitForRename: clock.waitForRename})).code).toBe("DEADLINE_EXCEEDED");
		expect(clock.waits).toEqual(waits);
		await expectRolledBack(before);
	});

	it("a deadline that passes between steps rolls the chain back", async () => {
		const before = await seedChain();
		const clock = stepped(RESERVE);
		const result = await publish(clock.deadline, {beforeIndexWrite: () => clock.advance(RESERVE)});
		expect(result.code).toBe("DEADLINE_EXCEEDED");
		await expectRolledBack(before);
	});

	it("a held restore retries within the time left and the chain rolls back", async () => {
		const before = await seedChain();
		let priorRenames = 0;
		heldFiles.rename = (name) => name === INDEX || (name === PRIOR && ++priorRenames === 2);
		const clock = stepped(RESERVE + 100);
		expect((await publish(clock.deadline, {waitForRename: clock.waitForRename})).code).toBe("DEADLINE_EXCEEDED");
		expect(clock.waits).toEqual([`${INDEX} 50`, `${PRIOR} 50`]);
		await expectRolledBack(before);
	});

	it("a restore that cannot finish before the reply is due is unconfirmed and names the prior head", async () => {
		const before = await seedChain();
		let priorRenames = 0;
		heldFiles.rename = (name) => name === INDEX || (name === PRIOR && ++priorRenames >= 2);
		const clock = stepped(RESERVE + 100);
		const result = await publish(clock.deadline, {waitForRename: clock.waitForRename});
		expect(result.code).toBe("DURABILITY_UNCONFIRMED");
		expect(result.message).toContain(`${HANDOFF_DIR}/${PRIOR}`);
		expect(clock.waits).toEqual([`${INDEX} 50`, `${PRIOR} 50`, `${PRIOR} 100`, `${PRIOR} 200`, `${PRIOR} 400`, `${PRIOR} 200`]);
		expect(await readFile(inChain(INDEX))).toEqual(before.index);
		expect(await exists(inChain(SUCCESSOR))).toBe(false);
	});

	it("a held successor unlink is retried, then reported unconfirmed by name", async () => {
		const before = await seedChain();
		heldFiles.rename = (name) => name === INDEX;
		heldFiles.unlink = (name) => name === SUCCESSOR;
		const clock = stepped(RESERVE + 100);
		const result = await publish(clock.deadline, {waitForRename: clock.waitForRename});
		expect(result.code).toBe("DURABILITY_UNCONFIRMED");
		expect(result.message).toContain(`${HANDOFF_DIR}/${SUCCESSOR}`);
		expect(clock.waits.filter((wait) => wait.startsWith(SUCCESSOR)).length).toBeGreaterThan(1);
		expect(await readFile(inChain(PRIOR))).toEqual(before.prior);
		expect(await readFile(inChain(INDEX))).toEqual(before.index);
	});

	it("a stale INDEX whose restore fails is unconfirmed, not STALE_INDEX", async () => {
		await seedChain();
		let priorRenames = 0;
		heldFiles.rename = (name) => name === PRIOR && ++priorRenames >= 2;
		const clock = stepped(0);
		const result = await publish(undefined, {
			waitForRename: clock.waitForRename,
			beforeIndexWrite: async () => writeFile(inChain(INDEX), `${(await readFile(inChain(INDEX), "utf8"))}| topic:z | z.md | active | z |\n`),
		});
		expect(result.code).toBe("DURABILITY_UNCONFIRMED");
		expect(result.message).toMatch(/STALE_INDEX/);
		expect(result.message).toContain(`${HANDOFF_DIR}/${PRIOR}`);
		expect(clock.waits).toHaveLength(6);
	});

	it("a held INDEX with enough budget retries and publishes", async () => {
		await seedChain();
		let indexRenames = 0;
		heldFiles.rename = (name) => name === INDEX && ++indexRenames <= 2;
		const clock = stepped(30_000);
		expect((await publish(clock.deadline, {waitForRename: clock.waitForRename})).code).toBe("published");
		expect(clock.waits).toEqual([`${INDEX} 50`, `${INDEX} 100`]);
		expect(await readFile(inChain(INDEX), "utf8")).toContain(`| topic:alpha | ${SUCCESSOR} | active | new |`);
		expect(await readFile(inChain(PRIOR), "utf8")).toMatch(new RegExp(`SupersededBy:\\s+${SUCCESSOR}`));
	});

	it.each([
		{budget: 0, outcome: "DEADLINE_EXCEEDED"},
		{budget: 1, outcome: "published"},
	])("an uncontended write with budget $budget ms: $outcome", async ({budget, outcome}) => {
		const before = await seedChain();
		const clock = stepped(budget);
		expect((await publish(clock.deadline)).code).toBe(outcome);
		if (outcome !== "published") await expectRolledBack(before);
		else expect(await exists(inChain(SUCCESSOR))).toBe(true);
	});

	it("caps the chain lock wait at the time left and refuses with nothing written", async () => {
		const before = await seedChain();
		const holder = new DatabaseSync(process.env.CAIRN_CORPUS_WRITE_LOCK_DB ?? "");
		holder.exec("PRAGMA journal_mode = WAL");
		holder.exec("BEGIN IMMEDIATE");
		try {
			const result = await publish({remainingMs: () => 150});
			expect(result.code).toBe("DEADLINE_EXCEEDED");
			// The lock's own refusal names the wait it was given: 150 ms left, minus the 100 ms reply margin.
			expect(result.cause).toBeInstanceOf(CorpusWriteLockError);
			expect((result.cause as CorpusWriteLockError).message).toContain("for 50ms");
		} finally {
			holder.exec("ROLLBACK");
			holder.close();
		}
		await expectRolledBack(before);
	});
});
