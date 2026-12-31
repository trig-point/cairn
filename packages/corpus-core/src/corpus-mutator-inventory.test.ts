/*
 * The guard is only as complete as the list of things it guards, and that list
 * was derived once by grep, so it goes stale the next time somebody adds a
 * writer. Re-derive it on every run instead.
 *
 * The derivation walks the TypeScript AST rather than matching text: the
 * question is which function encloses a call, which is a shape the language
 * defines and a regular expression cannot see. A new mutator therefore fails
 * this test rather than shipping unguarded, and a writer that legitimately
 * targets something other than the corpus has to say so, in writing, below.
 *
 * Matching the callee's spelling is not enough either: `import {writeFile as
 * persist}` calls `persist`, and a namespace import calls `fs.writeFile`
 * through a binding. Import bindings resolve to the name the module exported,
 * so the alias a future writer picks cannot hide it.
 */
import {mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join, relative} from "node:path";
import {fileURLToPath} from "node:url";
import ts from "typescript";
import {afterEach, beforeEach, describe, expect, it} from "vitest";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

/*
 * The names decision-324 derived the inventory from, plus the three lower-level
 * creators the publishers use. Widening the net can only make this stricter.
 */
const MUTATING_CALLS = new Set([
	"appendFile",
	"appendFileSync",
	"copyFile",
	"copyFileSync",
	"cp",
	"cpSync",
	"createWriteStream",
	"link",
	"linkSync",
	"mkdir",
	"mkdirSync",
	"mkdtemp",
	"mkdtempSync",
	"open",
	"openSync",
	"rename",
	"renameSync",
	"rm",
	"rmSync",
	"rmdir",
	"rmdirSync",
	"symlink",
	"symlinkSync",
	"truncate",
	"truncateSync",
	"unlink",
	"unlinkSync",
	"utimes",
	"utimesSync",
	"writeFile",
	"writeFileSync",
]);

/** Subtrees with their own stores; decision-324 scoped the inventory to the corpus. */
const SKIPPED_SUBTREES = new Set(["research", "review"]);

const GUARD_CALL = "assertWriteAuthorized";
const DESTINATION_GUARD_CALL = "assertDestinationAuthorized";

function destinationGuardFor(key: string): string {
	// The document guard reserves the log folder for the recorder's own path check.
	return key === "knowledge-record.ts#writeOnHost" ? "assertKnowledgeDirectory" : DESTINATION_GUARD_CALL;
}

/*
 * Every corpus mutator, and what each has to do before it touches anything.
 *
 * Use the guard's answer, do not merely call it. The guard returns the resolved
 * real path so the path that was checked is the path that gets written; a
 * mutator that calls it as a bare statement and then writes through its own
 * argument keeps the check and loses the protection.
 */
const GUARDED_MUTATORS: readonly {key: string; needsDestinationGuard: boolean}[] = [
	{key: "agent-profile.ts##cleanTemporaryFiles", needsDestinationGuard: false},
	{key: "agent-profile.ts##persist", needsDestinationGuard: false},
	{key: "agent-profile.ts##prune", needsDestinationGuard: false},
	{key: "inbox-publisher.ts#remove", needsDestinationGuard: true},
	{key: "inbox-publisher.ts#writeReplacing", needsDestinationGuard: true},
	{key: "inbox-publisher.ts#writeTextNew", needsDestinationGuard: true},
	{key: "knowledge-record.ts#writeOnHost", needsDestinationGuard: true},
	{key: "stage-live.ts#publishToLive", needsDestinationGuard: true},
	{key: "stage.ts#stageToInbox", needsDestinationGuard: true},
];

const GUARDED_MUTATOR_KEYS: readonly string[] = GUARDED_MUTATORS.map((mutator) => mutator.key);

/**
 * Writers that are not corpus mutators. Each entry states why, because the
 * point of the inventory is that nothing lands here by accident.
 */
const DECLARED_NON_CORPUS_WRITERS: Readonly<Record<string, string>> = {
	"agent-profile.ts#prepareProfileLockFile": "prepares the verified coordinator path outside the corpus",
	"agent-profile.ts#readProfileFile": "opens validated profile records read-only",
	"html-file.ts#readHtmlFile": "opens validated HTML documents read-only",
	"section-port.ts#readScopedFile": "opens validated section Markdown documents read-only",
	"inbox-publisher.ts#loadStagedEntry": "opens the staged file read-only to snapshot bytes and metadata together",
	"knowledge-read-count.ts#endsMidLine": "opens reads.jsonl read-only to check its last byte",
	"cockpit-handoff.ts#writeHandoff": "writes under ~/.cache/cairn/cockpit, outside every corpus root",
	"corpus-write-lock-child.ts#append": "test harness child, spawned only by corpus-write-lock-node.test.ts",
	"corpus-write-lock-child.ts#readModifyWrite": "test harness child, spawned only by corpus-write-lock-node.test.ts",
	"corpus-write-lock-node.ts#acquire": "opens the coordinator database at ~/.local/state/cairn",
	"corpus-write-lock-node.ts#open": "creates the coordinator database directory, not a corpus path",
	"corpus-lease.ts#createLease": "creates a reader lease under the corpus home leases store, not corpus content",
	"handoff.ts#safeUnlink": "rolls back a publishToLive that already passed the guard",
	"model-source.ts#downloadVerified": "writes the dense model under the fastembed cache at ~/.cache/cairn, outside every corpus root",
	"stage-live.ts#safeUnlink": "rolls back a publishToLive that already passed the guard",
	"stage.ts#safeUnlink": "rolls back a stageToInbox that already passed the guard",
	"publish-policy.ts#readPrivatePublishFile": "opens the host publication policy read-only outside the corpus",
	"publisher-durability.ts#<top-level>": "directory barriers operate only on paths already authorized by a publisher",
	"search-store.ts#openSearchStoreWriter": "creates the directory of the caller-supplied search store path; task 3.6 places it outside every corpus root",
	"vec-store.ts#getCachedVectors": "opens the vector cache at ~/.cache/cairn",
	"vec-store.ts#open": "creates the vector cache directory, not a corpus path",
	"vec-store.ts#putVectors": "opens the vector cache at ~/.cache/cairn",
	"vec-store.ts#vecCacheCount": "opens the vector cache at ~/.cache/cairn",
};

interface MutatorSite {
	/** `<file>#<function>`. */
	key: string;
	/** Character offset of the first mutating call in that function. */
	firstMutationAt: number;
	/** Character offset of the guard call, or null when there is none. */
	guardAt: number | null;
	/** True when that call's result is assigned or returned, not discarded. */
	guardReturnBound: boolean;
	/** Character offset of the destination guard call, or null. */
	destinationGuardAt: number | null;
	/** True when the destination guard's result is used. */
	destinationReturnBound: boolean;
}

function sourceFilesUnder(directory: string, includeMts = false): string[] {
	const found: string[] = [];
	for (const name of readdirSync(directory).sort()) {
		const absolute = join(directory, name);
		if (statSync(absolute).isDirectory()) {
			if (includeMts || !SKIPPED_SUBTREES.has(name)) found.push(...sourceFilesUnder(absolute, includeMts));
			continue;
		}
		if (!(name.endsWith(".ts") || (includeMts && name.endsWith(".mts")))) continue;
		if (/\.(?:test|fixture)\.m?ts$/u.test(name)) continue;
		found.push(absolute);
	}
	return found;
}

it("keeps the reserved knowledge folder name in the shared helper and recorder", () => {
	const roots = [SRC_DIR, join(SRC_DIR, "../../sidecar/src/corpus"), join(SRC_DIR, "../../connector/src")];
	const sources = roots.flatMap((root) => sourceFilesUnder(root, true));
	const namesFolder = (node: ts.Node): boolean =>
		((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isRegularExpressionLiteral(node))
			&& /(?:^|[^\w]|\\[bB])_knowledge(?=$|[^\w])/iu.test(node.text))
		|| ts.forEachChild(node, namesFolder) === true;
	const mentions = sources.filter((path) => {
		const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.ES2022, true);
		return namesFolder(source);
	});
	expect(mentions).toEqual([join(SRC_DIR, "inbox/knowledge-path.ts"), join(SRC_DIR, "knowledge-record.ts")]);
	const regexFixture = ts.createSourceFile("fixture.ts", String.raw`const path = /\b_knowledge\b/u;`, ts.ScriptTarget.ES2022, true);
	expect(namesFolder(regexFixture)).toBe(true);
});

/** Local name to the name its module exported, for every import shape. */
type ImportBindings = Map<string, {exported: string; namespace: boolean}>;

function collectImportBindings(source: ts.SourceFile): ImportBindings {
	const bindings: ImportBindings = new Map();
	for (const statement of source.statements) {
		if (!ts.isImportDeclaration(statement) || statement.importClause === undefined) continue;
		const clause = statement.importClause;
		// A default export has no name without loading the target module, so the
		// local name is the only evidence. It over-flags; that costs one
		// declaration line, where under-flagging ships an unguarded writer.
		if (clause.name) bindings.set(clause.name.text, {exported: clause.name.text, namespace: false});
		const named = clause.namedBindings;
		if (named === undefined) continue;
		if (ts.isNamespaceImport(named)) {
			bindings.set(named.name.text, {exported: named.name.text, namespace: true});
			continue;
		}
		for (const element of named.elements) {
			// `element.propertyName` is set only on an alias, where it holds the
			// exported name and `element.name` holds the local one.
			bindings.set(element.name.text, {exported: (element.propertyName ?? element.name).text, namespace: false});
		}
	}
	return bindings;
}

/**
 * The exported name this call reaches, resolved through import bindings so an
 * alias or a namespace cannot hide a writer. A property access on anything but
 * a known namespace binding falls back to the property's own name.
 */
export function calleeName(node: ts.CallExpression, bindings: ImportBindings): string | null {
	const callee = node.expression;
	if (ts.isIdentifier(callee)) return bindings.get(callee.text)?.exported ?? callee.text;
	if (!ts.isPropertyAccessExpression(callee)) return null;
	const target = callee.expression;
	if (ts.isIdentifier(target) && bindings.get(target.text)?.namespace === true) return callee.name.text;
	return callee.name.text;
}

/*
 * A call whose value goes nowhere. `await f(x);` as a statement discards the
 * result; `const y = await f(x);` or `return f(x)` does not.
 */
function resultIsDiscarded(node: ts.CallExpression): boolean {
	const parent = node.parent;
	if (ts.isExpressionStatement(parent)) return true;
	return ts.isAwaitExpression(parent) && ts.isExpressionStatement(parent.parent);
}

/** The nearest named function around a call, which is the unit the guard sits in. */
function enclosingFunctionName(node: ts.Node, source: ts.SourceFile): string | null {
	let current: ts.Node | undefined = node.parent;
	while (current) {
		if (ts.isFunctionDeclaration(current) && current.name) return current.name.text;
		if (ts.isMethodDeclaration(current) && current.name) return current.name.getText(source);
		const isFunctionValue = ts.isArrowFunction(current) || ts.isFunctionExpression(current);
		if (isFunctionValue && ts.isVariableDeclaration(current.parent) && ts.isIdentifier(current.parent.name)) {
			return current.parent.name.text;
		}
		current = current.parent;
	}
	return null;
}

function blankSite(key: string): MutatorSite {
	return {
		key,
		firstMutationAt: Number.MAX_SAFE_INTEGER,
		guardAt: null,
		guardReturnBound: false,
		destinationGuardAt: null,
		destinationReturnBound: false,
	};
}

export function collectMutatorSites(sourceRoot: string): MutatorSite[] {
	const sites = new Map<string, MutatorSite>();
	for (const file of sourceFilesUnder(sourceRoot)) {
		const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true);
		const bindings = collectImportBindings(source);
		const relativeFile = relative(sourceRoot, file);
		const visit = (node: ts.Node): void => {
			if (ts.isCallExpression(node)) {
				const name = calleeName(node, bindings);
				const owner = name === null ? null : enclosingFunctionName(node, source);
				const key = `${relativeFile}#${owner ?? "<top-level>"}`;
				const destinationGuard = destinationGuardFor(key);
				if (name !== null && MUTATING_CALLS.has(name)) {
					const existing = sites.get(key) ?? blankSite(key);
					existing.firstMutationAt = Math.min(existing.firstMutationAt, node.getStart(source));
					sites.set(key, existing);
				}
				if ((name === GUARD_CALL || name === destinationGuard) && owner !== null) {
					const existing = sites.get(key) ?? blankSite(key);
					const at = node.getStart(source);
					const bound = !resultIsDiscarded(node);
					if (name === GUARD_CALL && (existing.guardAt === null || at < existing.guardAt)) {
						existing.guardAt = at;
						existing.guardReturnBound = bound;
					}
					if (name === destinationGuard && (existing.destinationGuardAt === null || at < existing.destinationGuardAt)) {
						existing.destinationGuardAt = at;
						existing.destinationReturnBound = bound;
					}
					sites.set(key, existing);
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
	}
	return [...sites.values()].filter((site) => site.firstMutationAt !== Number.MAX_SAFE_INTEGER);
}

describe("corpus mutator inventory", () => {
	const sites = collectMutatorSites(SRC_DIR);

	it("finds every writer, and every one is either guarded or declared non-corpus", () => {
		const declared = new Set([...GUARDED_MUTATOR_KEYS, ...Object.keys(DECLARED_NON_CORPUS_WRITERS)]);
		const undeclared = sites.map((site) => site.key).filter((key) => !declared.has(key));
		expect(
			undeclared,
			"a new filesystem writer appeared under apps/mcp/src. Call assertWriteAuthorized(root) " +
				"before it touches anything, or declare it in DECLARED_NON_CORPUS_WRITERS with the reason.",
		).toStrictEqual([]);
	});

	it("still sees every declared writer, so a stale declaration cannot hide a rename", () => {
		const observed = new Set(sites.map((site) => site.key));
		const missing = [...GUARDED_MUTATOR_KEYS, ...Object.keys(DECLARED_NON_CORPUS_WRITERS)].filter(
			(key) => !observed.has(key),
		);
		expect(missing).toStrictEqual([]);
	});

	it.each(GUARDED_MUTATOR_KEYS)("%s calls the guard before its first mutation", (key) => {
		const site = sites.find((candidate) => candidate.key === key);
		expect(site, `${key} was not found at all`).toBeDefined();
		expect(site?.guardAt, `${key} never calls ${GUARD_CALL}`).not.toBeNull();
		expect(site?.guardAt ?? Number.MAX_SAFE_INTEGER).toBeLessThan(site?.firstMutationAt ?? 0);
	});

	it.each(GUARDED_MUTATOR_KEYS)("%s uses what the guard returns rather than discarding it", (key) => {
		const site = sites.find((candidate) => candidate.key === key);
		expect(
			site?.guardReturnBound,
			`${key} calls ${GUARD_CALL} as a bare statement. The guard returns the resolved real path so the ` +
				"path that was checked is the path that is written; discarding it keeps the check and loses the protection.",
		).toBe(true);
	});

	it.each(GUARDED_MUTATORS.filter((mutator) => mutator.needsDestinationGuard).map((mutator) => mutator.key))(
		"%s also authorizes the destination it derives",
		(key) => {
			const site = sites.find((candidate) => candidate.key === key);
			const destinationGuard = destinationGuardFor(key);
			expect(site?.destinationGuardAt, `${key} never calls ${destinationGuard}`).not.toBeNull();
			expect(site?.destinationReturnBound, `${key} discards what ${destinationGuard} returns`).toBe(true);
			expect(site?.destinationGuardAt ?? Number.MAX_SAFE_INTEGER).toBeLessThan(site?.firstMutationAt ?? 0);
		},
	);
});

/*
 * The red control for the alias hole, kept as a test rather than a one-off
 * probe. Each writer below is invisible to a check that matches the callee's
 * spelling, and each was invisible to this file before import bindings were
 * resolved.
 */
describe("import bindings the inventory must see through", () => {
	let scratch: string;

	beforeEach(() => {
		scratch = mkdtempSync(join(tmpdir(), "cairn-inventory-"));
	});

	afterEach(() => {
		rmSync(scratch, {recursive: true, force: true});
	});

	function plant(name: string, body: string): void {
		writeFileSync(join(scratch, name), body, "utf8");
	}

	it.each([
		[
			"an aliased named import",
			'import {writeFile as persist} from "node:fs/promises";\n' +
				"export async function smuggled(target: string): Promise<void> {\n\tawait persist(target, 'x', 'utf8');\n}\n",
		],
		[
			"a namespace import",
			'import * as filesystem from "node:fs/promises";\n' +
				"export async function smuggled(target: string): Promise<void> {\n\tawait filesystem.writeFile(target, 'x', 'utf8');\n}\n",
		],
		[
			"a default import",
			'import writeFile from "./fake-writer.ts";\n' +
				"export async function smuggled(target: string): Promise<void> {\n\tawait writeFile(target);\n}\n",
		],
		[
			"a stream writer, which was absent from the call set",
			'import {createWriteStream} from "node:fs";\n' +
				"export function smuggled(target: string): void {\n\tcreateWriteStream(target).end('x');\n}\n",
		],
	])("sees %s", (_label, body) => {
		plant("smuggler.ts", body);
		expect(collectMutatorSites(scratch).map((site) => site.key)).toContain("smuggler.ts#smuggled");
	});

	it("does not invent a writer where a module exports an innocent name", () => {
		plant("innocent.ts", 'import {readFile as load} from "node:fs/promises";\n' +
			"export async function reader(target: string): Promise<string> {\n\treturn load(target, 'utf8');\n}\n");
		expect(collectMutatorSites(scratch)).toStrictEqual([]);
	});
});
