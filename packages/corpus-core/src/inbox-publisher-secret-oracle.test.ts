/*
 * CAI-2067 oracle: no planted credential reaches the bytes a promotion writes. It runs the real
 * promoteInbox on a scratch root and reads back every file the promotion created or replaced, its
 * path included, without calling the scanner. Stated limit: a credential assignment split across two
 * Markdown body lines is never planted, because the line-based patterns miss it at staging as well.
 */
import fc from "fast-check";
import {createHash} from "node:crypto";
import {mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join, relative} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {parse} from "yaml";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {promoteInbox} from "./inbox-publisher.ts";

// Lets one test prove the oracle sees each placement once the scan is out of the way; off, the
// publisher runs the real scanner.
const scanning = vi.hoisted(() => ({neutralized: false}));
vi.mock("./secret-scan.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("./secret-scan.ts")>();
	return {...original, scanForSecrets: (text: string) => (scanning.neutralized ? [] : original.scanForSecrets(text))};
});

type CredentialForm = "github" | "aws" | "slack" | "assignment";
type Placement =
	| "body"
	| "body-quoted-assignment"
	| "plain"
	| "single-quoted"
	| "double-quoted"
	| "escaped"
	| "long-folded"
	| "split-assignment"
	| "destination";

type Plant = Readonly<{placement: Placement; form: CredentialForm; unique: string; credential: string}>;
type Plan = Readonly<{
	op: "create" | "update" | "create-topic";
	plants: readonly Plant[];
	gateKey: boolean;
	status: boolean;
	visibleExample: boolean;
}>;

const PLACEMENTS: readonly Placement[] = [
	"body",
	"body-quoted-assignment",
	"plain",
	"single-quoted",
	"double-quoted",
	"escaped",
	"long-folded",
	"split-assignment",
	"destination",
];
// A topic manifest is rebuilt from its title, docs, tickets and body, so a topic's frontmatter plant goes in its title.
const TOPIC_PLACEMENTS: ReadonlySet<Placement> = new Set(["body", "body-quoted-assignment", "plain"]);
const FILLER = "the quarterly review covers the migration plan and its rollback steps in detail";

// Built at run time so no credential-shaped literal sits in the source; `unique` is what the oracle searches for.
function credentialFor(form: CredentialForm, seed: string): Readonly<{credential: string; unique: string}> {
	switch (form) {
		case "github": {
			const unique = `${seed}${"Hv8".repeat(12)}`.slice(0, 36);
			return {credential: `${"gh"}${"p_"}${unique}`, unique};
		}
		case "aws": {
			const unique = seed.toUpperCase().padEnd(16, "Q").slice(0, 16);
			return {credential: `${"AK"}${"IA"}${unique}`, unique};
		}
		case "slack": {
			const unique = `${seed}Sl4ck9`;
			return {credential: `${"xo"}${"xb-"}${unique}`, unique};
		}
		case "assignment": {
			const unique = `${seed}As5gn7`;
			return {credential: `api_key = ${unique}`, unique};
		}
	}
}

/** YAML double-quoted, with the credential's first character written as a hex escape. */
function escapedScalar(credential: string): string {
	return `"\\x${credential.charCodeAt(0).toString(16).padStart(2, "0")}${credential.slice(1)}"`;
}

const plantArbitrary = (index: number, placements: readonly Placement[] = PLACEMENTS): fc.Arbitrary<Plant> =>
	fc.record({
		placement: fc.constantFrom(...placements),
		form: fc.constantFrom<CredentialForm>("github", "aws", "slack", "assignment"),
		seed: fc.stringMatching(/^[a-z0-9]{10}$/),
	}).map(({placement, form, seed}) => {
		// A folded assignment and a path each need one shape: `key =` across lines, and no spaces in a path.
		const shape: CredentialForm = placement === "split-assignment" ? "assignment"
			: placement === "body-quoted-assignment" ? "assignment"
			: placement === "destination" && form === "assignment" ? "github"
			: form;
		const {credential, unique} = credentialFor(shape, `${seed}${String.fromCharCode(97 + index)}${String(index)}`);
		return {placement, form: shape, unique, credential};
	});

/** One plant at `placement`, everything else varied, so a view that misses it fails every run. */
function singlePlantArbitrary(placement: Placement): fc.Arbitrary<Plan> {
	const ops: Array<Plan["op"]> = TOPIC_PLACEMENTS.has(placement) ? ["create", "update", "create-topic"] : ["create", "update"];
	return fc.record({
		op: fc.constantFrom(...ops),
		plants: plantArbitrary(0, [placement]).map((plant) => [plant]),
		gateKey: fc.boolean(),
		status: fc.boolean(),
		visibleExample: fc.constant(false),
	});
}

/** Several plants and the visible same-kind example together. */
const mixedPlanArbitrary: fc.Arbitrary<Plan> = fc.record({
	op: fc.constantFrom<Plan["op"]>("create", "update", "create-topic"),
	plants: fc.integer({min: 2, max: 4}).chain((count) => fc.tuple(...Array.from({length: count}, (_, index) => plantArbitrary(index)))),
	gateKey: fc.boolean(),
	status: fc.boolean(),
	visibleExample: fc.boolean(),
}).map((plan) => {
	if (plan.op !== "create-topic") return plan;
	return {...plan, plants: plan.plants.filter((plant) => TOPIC_PLACEMENTS.has(plant.placement))};
}).filter((plan) => plan.plants.length > 0);

const LIVE_BODY = "# Plan\n\nThe live document.\n";

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function frontmatterLines(plan: Plan): string[] {
	if (plan.op === "create-topic") {
		const titled = plan.plants.filter((plant) => plant.placement === "plain").map((plant) => plant.credential);
		return [`title: Oracle topic ${titled.join(" ")}`.trimEnd()];
	}
	const lines: string[] = [];
	for (const [index, plant] of plan.plants.entries()) {
		const key = `field_${String(index)}`;
		switch (plant.placement) {
			case "plain":
				lines.push(`${key}: ${plant.credential}`);
				break;
			case "single-quoted":
				lines.push(`${key}: 'it''s ${plant.credential}'`);
				break;
			case "double-quoted":
				lines.push(`${key}: "say \\"hi\\" ${plant.credential}"`);
				break;
			case "escaped":
				lines.push(`${key}: ${escapedScalar(plant.credential)}`);
				break;
			case "long-folded":
				lines.push(`${key}: ${FILLER} ${plant.credential} ${FILLER}`);
				break;
			case "split-assignment":
				lines.push(`${key}: my token =`, `  ${plant.unique}`);
				break;
			default:
				break;
		}
	}
	if (plan.gateKey) lines.push("verification_evaluation: stale record");
	if (plan.status) lines.push("inbox_status: Idea");
	return lines;
}

function bodyLines(plan: Plan): string[] {
	const lines = ["# Plan", ""];
	if (plan.visibleExample) lines.push(`An example token looks like ${"gh"}${"p_"}${"e".repeat(36)}.`);
	for (const plant of plan.plants) {
		if (plant.placement === "body") lines.push(`use ${plant.credential} here`);
		if (plant.placement === "body-quoted-assignment") lines.push(`api_key = "${plant.unique}"`);
	}
	return lines;
}

function destinationOf(plan: Plan): string {
	if (plan.op === "create-topic") return "_topics/oracle-topic.md";
	const pathPlant = plan.plants.find((plant) => plant.placement === "destination");
	return `_global/personal/oracle/${pathPlant === undefined ? "plan" : pathPlant.credential}.md`;
}

function stagedContent(plan: Plan, promotesTo: string): string {
	const control = plan.op === "update"
		? ["inbox_op: update", `updates_path: ${promotesTo}`, `base_sha256: ${sha256(LIVE_BODY)}`]
		: plan.op === "create-topic" ? ["inbox_op: create-topic", "docs:", "tickets:"] : [];
	return ["---", "source: mcp:oracle", "trust: untrusted", ...control, ...frontmatterLines(plan), "---", ...bodyLines(plan), ""].join("\n");
}

async function files(directory: string, found = new Map<string, string>()): Promise<Map<string, string>> {
	for (const entry of await readdir(directory, {withFileTypes: true})) {
		const absolute = join(directory, entry.name);
		if (entry.isDirectory()) await files(absolute, found);
		else if (entry.isFile()) found.set(absolute, await readFile(absolute, "utf8"));
	}
	return found;
}

function parsedValues(value: unknown, into: string[] = []): string[] {
	if (Array.isArray(value)) for (const item of value) parsedValues(item, into);
	else if (value !== null && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) {
			into.push(key);
			parsedValues(item, into);
		}
	} else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") into.push(String(value));
	return into;
}

function frontmatterValues(content: string): string[] {
	const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content);
	if (match === null) return [];
	try {
		return parsedValues(parse(match[1] ?? ""));
	} catch {
		return [];
	}
}

/** Planted values found in any file the promotion created or replaced: its path, bytes or parsed frontmatter. */
async function reachedDisk(plan: Plan): Promise<string[]> {
	const scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-secret-oracle-")));
	try {
		const root = join(scratch, "authoring");
		await mkdir(root, {recursive: true});
		await authorizeRoot(root);
		const promotesTo = destinationOf(plan);
		if (plan.op === "update") {
			await mkdir(dirname(join(root, promotesTo)), {recursive: true});
			await writeFile(join(root, promotesTo), LIVE_BODY, "utf8");
		}
		const staged = stagedContent(plan, promotesTo);
		const stagedPath = join(root, "_inbox", promotesTo);
		await mkdir(dirname(stagedPath), {recursive: true});
		await writeFile(stagedPath, staged, "utf8");
		const before = await files(root);

		await promoteInbox(root, stagedPath).catch(() => undefined);

		const reached = new Set<string>();
		for (const [absolute, content] of await files(root)) {
			const path = relative(root, absolute);
			if (path.startsWith("_inbox") || before.get(absolute) === content) continue;
			const searched = [path, content, ...frontmatterValues(content)];
			for (const plant of plan.plants) {
				if (searched.some((text) => text.includes(plant.unique))) reached.add(`${plant.placement}:${plant.form}`);
			}
		}
		return [...reached];
	} finally {
		await rm(scratch, {recursive: true, force: true});
	}
}

beforeEach(() => {
	scanning.neutralized = false;
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("no unconsented credential reaches the bytes a promotion writes (CAI-2067)", () => {
	for (const placement of PLACEMENTS) {
		it(`holds for a credential planted in the ${placement} placement`, async () => {
			await fc.assert(
				fc.asyncProperty(singlePlantArbitrary(placement), async (plan) => {
					expect(await reachedDisk(plan)).toEqual([]);
				}),
				{numRuns: 6},
			);
		});
	}

	it("holds for several credentials planted together, beside a visible same-kind example", async () => {
		await fc.assert(
			fc.asyncProperty(mixedPlanArbitrary, async (plan) => {
				expect(await reachedDisk(plan)).toEqual([]);
			}),
			{numRuns: 12},
		);
	});

	it("sees every placement reach disk once the scan is out of the way, so the property above can fail", async () => {
		scanning.neutralized = true;
		const cases: Array<[Plan["op"], Placement, CredentialForm]> = [
			...PLACEMENTS.map((placement): [Plan["op"], Placement, CredentialForm] => [
				"create",
				placement,
				placement === "destination" ? "github" : "assignment",
			]),
			["update", "long-folded", "assignment"],
			["update", "destination", "github"],
			["create-topic", "body", "slack"],
			["create-topic", "plain", "aws"],
		];
		for (const [op, placement, form] of cases) {
			const {credential, unique} = credentialFor(form, `seen${placement.length}${op.length}`);
			const plan: Plan = {op, plants: [{placement, form, credential, unique}], gateKey: true, status: true, visibleExample: false};
			expect(await reachedDisk(plan), `${op} ${placement}`).toEqual([`${placement}:${form}`]);
		}
	});
});
