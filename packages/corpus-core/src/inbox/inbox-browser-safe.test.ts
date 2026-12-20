/*
 * The desktop webview imports `@cairn/corpus-core/inbox`, and a webview has no Node builtins. The rest of
 * this package is a Node server, so one careless import would carry `node:fs` into the desktop bundle.
 * This walks the real import graph with the TypeScript parser from each browser entry point and fails
 * on any specifier that leaves the inbox directory for anything but the allowed packages.
 */
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join, relative, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import ts from "typescript";
import {afterEach, describe, expect, it} from "vitest";

const INBOX_DIR = dirname(fileURLToPath(import.meta.url));

/** Packages the webview already bundles: `@cairn/core` is a desktop dependency, `diff` is pure JS. */
const ALLOWED_PACKAGES = new Set(["@cairn/core", "diff"]);

const BROWSER_ENTRIES = ["index.ts", "corpus-replace.testing.ts"];

function moduleSpecifiers(filePath: string): string[] {
	const source = ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, true);
	const specifiers: string[] = [];
	const visit = (node: ts.Node): void => {
		const isStaticModuleReference = ts.isImportDeclaration(node) || ts.isExportDeclaration(node);
		if (isStaticModuleReference && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
			specifiers.push(node.moduleSpecifier.text);
		}
		const isDynamicImport = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
		if (isDynamicImport) {
			const [argument] = node.arguments;
			specifiers.push(argument !== undefined && ts.isStringLiteral(argument) ? argument.text : "<non-literal dynamic import>");
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return specifiers;
}

/** Every import that would leave the browser-safe graph, as `<file>: <specifier>`. */
function browserSafetyViolations(rootDir: string, entries: readonly string[]): string[] {
	const violations: string[] = [];
	const visited = new Set<string>();
	const pending = entries.map((entry) => resolve(rootDir, entry));
	while (pending.length > 0) {
		const filePath = pending.pop() as string;
		if (visited.has(filePath)) continue;
		visited.add(filePath);
		for (const specifier of moduleSpecifiers(filePath)) {
			if (ALLOWED_PACKAGES.has(specifier)) continue;
			const target = specifier.startsWith(".") ? resolve(dirname(filePath), specifier) : null;
			const staysInside = target !== null && !relative(rootDir, target).startsWith("..");
			if (target !== null && staysInside && target.endsWith(".ts")) {
				pending.push(target);
				continue;
			}
			violations.push(`${relative(rootDir, filePath)}: ${specifier}`);
		}
	}
	return violations;
}

describe("the inbox entry point stays browser-safe (CAI-1902)", () => {
	let scratch: string | null = null;
	afterEach(() => {
		if (scratch !== null) rmSync(scratch, {recursive: true, force: true});
		scratch = null;
	});

	it("reaches no Node builtin and nothing outside the inbox directory", () => {
		expect(browserSafetyViolations(INBOX_DIR, BROWSER_ENTRIES)).toEqual([]);
	});

	it("flags a Node builtin, a sibling corpus-core module and a bare package reached through a relative import", () => {
		scratch = mkdtempSync(join(tmpdir(), "inbox-browser-safe-"));
		writeFileSync(join(scratch, "index.ts"), 'export {helper} from "./helper.ts";\nimport "diff";\n');
		writeFileSync(
			join(scratch, "helper.ts"),
			'import {readFile} from "node:fs/promises";\nimport {WriteError} from "../errors.ts";\nimport "zod";\nexport const helper = [readFile, WriteError];\n',
		);
		expect(browserSafetyViolations(scratch, ["index.ts"]).sort()).toEqual([
			"helper.ts: ../errors.ts",
			"helper.ts: node:fs/promises",
			"helper.ts: zod",
		]);
	});
});
