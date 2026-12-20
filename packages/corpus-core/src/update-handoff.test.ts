import {createHash} from "node:crypto";
import {access, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, join} from "node:path";
import {CorpusWriteLockError} from "@cairn/core";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {holdWithoutDeleteSharing} from "../test/support/windows-file-holder.testing.ts";
import {NodeCorpusWriteLock} from "./corpus-write-lock-node.ts";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {WriteError} from "./errors.ts";
import {createHandoff, type CreateHandoffRequest} from "./handoff.ts";
import {aidbUpdate, type UpdateRequest} from "./update.ts";
import {updateSuccessText} from "./write-forwarding.ts";

let root: string;
const NOW = () => new Date("2026-10-09T12:00:00.000Z");
const HANDOFF_DIR = "_global/personal/proj/handoffs";
const HANDOFF = `${HANDOFF_DIR}/2026-10-08-alpha-handoff.md`;
const AGENT_RUNTIME = "AgentRuntime: Tool=claude-code Model=opus WorkingDir=/x MCPServers=[] Skills=[] StateRestore=n/a";

function liveHandoff(): string {
	return [
		"---",
		"trust: trusted",
		"source: mcp:first-writer",
		"cairn_mcp_version: 0.0.1",
		"convention_version: 3",
		"staged_at: 2026-10-08T09:00:00.000Z",
		"ConventionVersion: 3",
		"Author:            Operator",
		"Written:           2026-10-08",
		"Branch:            main @ abc1234",
		"PR:                n/a",
		"Verified:          2026-10-08",
		"Expires:           2026-11-08",
		"Modality:          ai-to-ai",
		"Supersedes:        2026-10-01-alpha-handoff.md",
		"SupersededBy:      none",
		"Scope:             topic:alpha",
		"AuthoritativeSrc:  code",
		"DataClass:         internal",
		"---",
		"# Handoff",
		"",
		AGENT_RUNTIME,
		"",
		"## State of play",
		"First draft.",
	].join("\n");
}

async function seed(rel: string, content: string): Promise<string> {
	const abs = join(root, ...rel.split("/"));
	await mkdir(join(root, ...rel.split("/").slice(0, -1)), {recursive: true});
	await writeFile(abs, content, "utf8");
	return abs;
}

async function exists(absolutePath: string): Promise<boolean> {
	try {
		await access(absolutePath);
		return true;
	} catch {
		return false;
	}
}

async function refusalCode(request: UpdateRequest): Promise<string | undefined> {
	try {
		await aidbUpdate(request);
	} catch (error) {
		return error instanceof WriteError ? error.code : "OTHER";
	}
	return undefined;
}

function frontmatterValue(content: string, key: string): string | undefined {
	const line = content.split("\n").find((candidate) => candidate.startsWith(`${key}:`));
	return line?.slice(key.length + 1).trim();
}

function request(overrides: Partial<UpdateRequest>): UpdateRequest {
	return {
		relativePath: HANDOFF,
		mode: "replace",
		content: `# Handoff\n\n${AGENT_RUNTIME}\n\n## State of play\nRewritten.`,
		source: "mcp:second-writer",
		aidbRoot: root,
		now: NOW,
		...overrides,
	};
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "cairn-update-handoff-"));
	await authorizeRoot(root);
	process.env.CAIRN_CORPUS_WRITE_LOCK_DB = join(root, "corpus-write-lock.db");
});
afterEach(async () => {
	delete process.env.CAIRN_CORPUS_WRITE_LOCK_DB;
	await rm(root, {recursive: true, force: true});
});

describe("aidbUpdate: a live handoff is rewritten in place", () => {
	it("writes the edit to the live file with a fresh provenance stamp and nothing staged", async () => {
		const original = liveHandoff();
		const liveAbs = await seed(HANDOFF, original);

		const result = await aidbUpdate(request({}));

		expect(result.stagedRelativePath).toBe(HANDOFF);
		expect(result.promotesTo).toBe(HANDOFF);
		expect(result.inPlace).toBe(true);
		expect(result.baseSha256).toBe(createHash("sha256").update(original, "utf8").digest("hex"));
		expect(result.absolutePath).toBe(await realpath(liveAbs));

		const onDisk = await readFile(liveAbs, "utf8");
		expect(result.contentSha256).toBe(createHash("sha256").update(onDisk, "utf8").digest("hex"));
		expect(onDisk).toContain("Rewritten.");
		expect(onDisk).not.toContain("First draft.");
		expect(frontmatterValue(onDisk, "trust")).toBe("trusted");
		expect(frontmatterValue(onDisk, "source")).toBe("mcp:second-writer");
		expect(frontmatterValue(onDisk, "staged_at")).toBe("2026-10-09T12:00:00.000Z");
		expect(frontmatterValue(onDisk, "inbox_op")).toBeUndefined();
		expect(await exists(join(root, "_inbox"))).toBe(false);
	});

	it("keeps Supersedes, SupersededBy and Scope as the live file has them", async () => {
		const liveAbs = await seed(HANDOFF, liveHandoff());

		await aidbUpdate(request({mode: "append_section", section: "State of play", content: "More detail."}));

		const onDisk = await readFile(liveAbs, "utf8");
		expect(frontmatterValue(onDisk, "Supersedes")).toBe("2026-10-01-alpha-handoff.md");
		expect(frontmatterValue(onDisk, "SupersededBy")).toBe("none");
		expect(frontmatterValue(onDisk, "Scope")).toBe("topic:alpha");
		expect(onDisk).toContain("First draft.");
		expect(onDisk).toContain("More detail.");
	});

	it("still stages the INDEX beside the handoffs, which is not a handoff", async () => {
		const indexRel = `${HANDOFF_DIR}/INDEX.md`;
		const indexBody = "# Handoff chains\n\n| Scope | Head (current, unsuperseded) | Status | Summary |\n|---|---|---|---|\n";
		const liveAbs = await seed(indexRel, indexBody);

		const result = await aidbUpdate(request({relativePath: indexRel, content: `${indexBody}\nEdited.`}));

		expect(result.stagedRelativePath).toBe(`_inbox/${indexRel}`);
		expect(result.inPlace).toBe(false);
		expect(await readFile(liveAbs, "utf8")).toBe(indexBody);
	});
});

describe("aidbUpdate: a refused live handoff update writes nothing", () => {
	async function expectUntouched(liveAbs: string, original: string): Promise<void> {
		expect(await readFile(liveAbs, "utf8")).toBe(original);
		expect(await exists(join(root, "_inbox"))).toBe(false);
	}

	it("refuses an edit that breaks the handoff convention", async () => {
		const original = liveHandoff();
		const liveAbs = await seed(HANDOFF, original);

		expect(await refusalCode(request({content: "# Handoff\n\nNo runtime block."}))).toBe("CONVENTION_VIOLATION");
		await expectUntouched(liveAbs, original);
	});

	it("refuses token-like content", async () => {
		const original = liveHandoff();
		const liveAbs = await seed(HANDOFF, original);

		expect(await refusalCode(request({content: `# Handoff\n\n${AGENT_RUNTIME}\n\nAKIAIOSFODNN7EXAMPLE`}))).toBe(
			"SECRET_DETECTED",
		);
		await expectUntouched(liveAbs, original);
	});

	it("refuses a handoff file that sits outside a handoffs folder", async () => {
		const strayRel = "_global/personal/proj/notes/2026-10-08-alpha-handoff.md";
		const original = liveHandoff();
		const liveAbs = await seed(strayRel, original);

		expect(await refusalCode(request({relativePath: strayRel}))).toBe("CONVENTION_VIOLATION");
		await expectUntouched(liveAbs, original);
	});

	it("waits on the chain lock create_handoff takes, and writes nothing while another writer holds it", async () => {
		const original = liveHandoff();
		const liveAbs = await seed(HANDOFF, original);
		const held = await new NodeCorpusWriteLock().acquire(`${HANDOFF_DIR}/INDEX.md`);
		let refusal: unknown;
		try {
			await aidbUpdate(request({}));
		} catch (error) {
			refusal = error;
		} finally {
			await held.release();
		}
		expect(refusal).toBeInstanceOf(CorpusWriteLockError);
		expect((refusal as CorpusWriteLockError).code).toBe("BUSY");
		await expectUntouched(liveAbs, original);
	});

	it("refuses a handoff that does not exist yet and points at create_handoff", async () => {
		let message = "";
		try {
			await aidbUpdate(request({}));
		} catch (error) {
			expect(error instanceof WriteError && error.code).toBe("NOT_FOUND");
			message = error instanceof Error ? error.message : "";
		}
		expect(message).toContain("create_handoff");
		expect(await exists(join(root, ...HANDOFF.split("/")))).toBe(false);
		expect(await exists(join(root, "_inbox"))).toBe(false);
	});

	const proposals: Array<[string, Partial<UpdateRequest>]> = [
		["topics", {topics: ["alpha"]}],
		["an empty topics list", {topics: []}],
		["create", {create: true}],
		["status", {status: "Reference"}],
		["clear_status", {clearStatus: true}],
	];
	it.each(proposals)("refuses %s, which only a staged doc takes", async (_label, extra) => {
		const original = liveHandoff();
		const liveAbs = await seed(HANDOFF, original);

		expect(await refusalCode(request(extra))).toBe("PROPOSAL_ON_HANDOFF");
		await expectUntouched(liveAbs, original);
	});
});

describe("aidbUpdate: a superseded handoff is read-only history", () => {
	const SCOPE = "topic:alpha";
	const FIRST = `${HANDOFF_DIR}/2026-10-07-alpha-handoff.md`;
	const SECOND = `${HANDOFF_DIR}/2026-10-08-alpha-handoff.md`;
	const THIRD = `${HANDOFF_DIR}/2026-10-09-alpha-handoff.md`;

	async function publish(rel: string, hooks?: Pick<CreateHandoffRequest, "waitForRename">): Promise<void> {
		await createHandoff({
			relativePath: rel,
			content: liveHandoff(),
			scope: SCOPE,
			summary: "Alpha",
			source: "mcp:chain-writer",
			aidbRoot: root,
			now: NOW,
			...hooks,
		});
	}

	async function refusal(update: UpdateRequest): Promise<WriteError | undefined> {
		try {
			await aidbUpdate(update);
		} catch (error) {
			if (error instanceof WriteError) return error;
			throw error;
		}
		return undefined;
	}

	it("refuses an update of a superseded handoff, names the chain's current head and writes nothing", async () => {
		await publish(FIRST);
		await publish(SECOND);
		await publish(THIRD);
		const firstAbs = join(root, ...FIRST.split("/"));
		const before = await readFile(firstAbs, "utf8");

		const refused = await refusal(
			request({relativePath: FIRST, mode: "append_section", section: "State of play", content: "Changed after supersession."}),
		);

		expect(refused?.code).toBe("HANDOFF_SUPERSEDED");
		expect(refused?.message).toContain("2026-10-09-alpha-handoff.md");
		expect(await readFile(firstAbs, "utf8")).toBe(before);
		expect(await exists(join(root, "_inbox"))).toBe(false);
	});

	it("refuses the update when create_handoff supersedes the target while the update waits for the chain lock", async () => {
		await publish(FIRST);
		const firstAbs = join(root, ...FIRST.split("/"));

		const refused = await refusal(
			request({
				relativePath: FIRST,
				mode: "append_section",
				section: "State of play",
				content: "Changed after supersession.",
				beforeChainLock: () => publish(SECOND),
			}),
		);

		expect(refused?.code).toBe("HANDOFF_SUPERSEDED");
		const after = await readFile(firstAbs, "utf8");
		expect(frontmatterValue(after, "SupersededBy")).toBe("2026-10-08-alpha-handoff.md");
		expect(after).not.toContain("Changed after supersession.");
		expect(await exists(join(root, "_inbox"))).toBe(false);
	});

	const indexWaitSchedule = [50, 100, 200, 400, 800, 1600];

	it("retries a held INDEX and refuses the pending update as superseded", {skip: process.platform !== "win32"}, async () => {
		await publish(FIRST);
		const handoffDir = join(root, HANDOFF_DIR);
		const indexPath = join(handoffDir, "INDEX.md");
		const release = await holdWithoutDeleteSharing(indexPath);
		const indexWaits: number[] = [];
		try {
			const refused = await refusal(request({
				relativePath: FIRST,
				beforeChainLock: () => publish(SECOND, {
					waitForRename: (targetAbs, milliseconds) => {
						if (basename(targetAbs).toLowerCase() !== "index.md") return undefined;
						indexWaits.push(milliseconds);
						return release();
					},
				}),
			}));
			expect(refused?.code, refused?.message).toBe("HANDOFF_SUPERSEDED");
			expect(indexWaits[0]).toBe(50);
			expect(indexWaits).toEqual(indexWaitSchedule.slice(0, indexWaits.length));
			expect(await exists(join(root, SECOND))).toBe(true);
			const index = await readFile(indexPath, "utf8");
			expect(index.split("\n")).toContain(`| ${SCOPE} | ${basename(SECOND)} | active | Alpha |`);
			expect(frontmatterValue(await readFile(join(root, FIRST), "utf8"), "SupersededBy")).toBe(basename(SECOND));
			expect((await readdir(handoffDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
			console.info(`Windows INDEX release: ${refused?.code}, waits ${indexWaits.join(", ")} ms`);
		} finally {
			await release();
		}
	});

	it("restores the handoff chain when INDEX stays held through all retries", {skip: process.platform !== "win32"}, async () => {
		await publish(FIRST);
		const handoffDir = join(root, HANDOFF_DIR);
		const indexPath = join(handoffDir, "INDEX.md");
		const originalIndex = await readFile(indexPath);
		const originalHead = await readFile(join(root, FIRST));
		const release = await holdWithoutDeleteSharing(indexPath);
		const indexWaits: number[] = [];
		try {
			await expect(publish(SECOND, {
				waitForRename: (targetAbs, milliseconds) => {
					if (basename(targetAbs).toLowerCase() !== "index.md") return undefined;
					indexWaits.push(milliseconds);
					return Promise.resolve();
				},
			})).rejects.toMatchObject({code: "IO_ERROR"});
			expect(indexWaits).toEqual(indexWaitSchedule);
			expect(await readFile(indexPath)).toEqual(originalIndex);
			expect(await readFile(join(root, FIRST))).toEqual(originalHead);
			await expect(access(join(root, SECOND))).rejects.toMatchObject({code: "ENOENT"});
			expect((await readdir(handoffDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
			console.info(`Windows INDEX exhaustion: IO_ERROR (EPERM), waits ${indexWaits.join(", ")} ms`);
		} finally {
			await release();
		}
	});
});

describe("aidbUpdate: SupersededBy is read as YAML, not as a line", () => {
	const SUPERSEDED_BY_LINE = "SupersededBy:      none";

	function handoffWith(supersededBy: string): string {
		const original = liveHandoff();
		expect(original).toContain(SUPERSEDED_BY_LINE);
		return original.replace(SUPERSEDED_BY_LINE, supersededBy);
	}

	async function outcome(content: string): Promise<{code: string | undefined; onDisk: string; original: string}> {
		const liveAbs = await seed(HANDOFF, content);
		let code: string | undefined;
		try {
			await aidbUpdate(request({mode: "append_section", section: "State of play", content: "Edited."}));
		} catch (error) {
			if (!(error instanceof WriteError)) throw error;
			code = error.code;
		}
		return {code, onDisk: await readFile(liveAbs, "utf8"), original: content};
	}

	it.each([
		["a block value on the next line", "SupersededBy:\n  2026-10-09-alpha-handoff.md"],
		["a quoted key", '"SupersededBy": 2026-10-09-alpha-handoff.md'],
	])("refuses a handoff superseded through %s, with nothing written", async (_label, supersededBy) => {
		const result = await outcome(handoffWith(supersededBy));
		expect(result.code).toBe("HANDOFF_SUPERSEDED");
		expect(result.onDisk).toBe(result.original);
		expect(await exists(join(root, "_inbox"))).toBe(false);
	});

	it("refuses a header whose last line opens a quote it never closes, with nothing written", async () => {
		const lines = liveHandoff().split("\n");
		lines.splice(lines.indexOf(SUPERSEDED_BY_LINE), 1);
		lines.splice(lines.indexOf("---", 1), 0, 'SupersededBy: "none\\"');
		const content = lines.join("\n");
		expect(content).toContain('SupersededBy: "none\\"\n---');
		const result = await outcome(content);
		expect(result.code).toBe("CONVENTION_VIOLATION");
		expect(result.onDisk).toBe(result.original);
		expect(await exists(join(root, "_inbox"))).toBe(false);
	});

	it("refuses a header with a YAML error as malformed before reading SupersededBy, even when it names a successor", async () => {
		const withSuccessor = handoffWith("SupersededBy:      2026-10-09-alpha-handoff.md");
		const content = withSuccessor.replace("Author:            Operator", "Author:            Operator\nAuthor:            Someone else");
		expect(content).not.toBe(withSuccessor);
		const result = await outcome(content);
		expect(result.code).toBe("CONVENTION_VIOLATION");
		expect(result.onDisk).toBe(result.original);
	});

	it("refuses a handoff whose SupersededBy is a list, with nothing written", async () => {
		const result = await outcome(handoffWith("SupersededBy:\n  - 2026-10-09-alpha-handoff.md"));
		expect(result.code).toBe("HANDOFF_SUPERSEDED");
		expect(result.onDisk).toBe(result.original);
	});

	it("refuses a header that is not valid YAML, such as a repeated SupersededBy, with nothing written", async () => {
		const result = await outcome(handoffWith("SupersededBy:      none\nSupersededBy:      2026-10-09-alpha-handoff.md"));
		expect(result.code).toBe("CONVENTION_VIOLATION");
		expect(result.onDisk).toBe(result.original);
		expect(await exists(join(root, "_inbox"))).toBe(false);
	});

	it.each([
		["a quoted none", 'SupersededBy: "none"'],
		["an empty value", "SupersededBy:"],
	])("updates a chain head whose SupersededBy is %s", async (_label, supersededBy) => {
		const result = await outcome(handoffWith(supersededBy));
		expect(result.code).toBeUndefined();
		expect(result.onDisk).toContain("Edited.");
	});
});

describe("aidbUpdate: a path that differs from the file on disk only in letter case", () => {
	it.each([
		["the filename", `${HANDOFF_DIR}/2026-10-08-alpha-HANDOFF.md`],
		["a folder", "_global/personal/Proj/handoffs/2026-10-08-alpha-handoff.md"],
	])("is refused when %s differs, naming the real path, with nothing written", async (_label, alias) => {
		const original = liveHandoff();
		const liveAbs = await seed(HANDOFF, original);

		let refused: WriteError | undefined;
		try {
			await aidbUpdate(request({relativePath: alias, content: "# No runtime"}));
		} catch (error) {
			if (!(error instanceof WriteError)) throw error;
			refused = error;
		}

		expect(refused?.code).toBe("CONVENTION_VIOLATION");
		expect(refused?.message).toContain(HANDOFF);
		expect(await readFile(liveAbs, "utf8")).toBe(original);
		expect(await exists(join(root, "_inbox"))).toBe(false);
	});
});

describe("updateSuccessText", () => {
	it("says a live handoff update is live and names both hashes", () => {
		const text = updateSuccessText({
			inPlace: true,
			stagedRelativePath: HANDOFF,
			promotesTo: HANDOFF,
			bytesWritten: 42,
			baseSha256: "a".repeat(64),
			contentSha256: "b".repeat(64),
		});
		expect(text).toBe(`Handoff updated live at ${HANDOFF} (42 bytes). sha256=${"b".repeat(64)}. base_sha256=${"a".repeat(64)}.`);
	});
});
