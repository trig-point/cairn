import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as ts from "typescript";
import { linkDirectory } from "../test-support/symlink.mts";
import * as runner from "./host-deploy-runner.mts";
import { isMainModule } from "./main-module.mts";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

void test("an entry path through a linked directory counts as the module, and another file does not", async () => {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-main-module-")));
  try {
    const realDirectory = join(folder, "real");
    mkdirSync(realDirectory);
    const script = join(realDirectory, "script.mts");
    writeFileSync(script, "");
    writeFileSync(join(realDirectory, "other.mts"), "");
    const linkedDirectory = join(folder, "linked");
    await linkDirectory(realDirectory, linkedDirectory);
    const moduleUrl = pathToFileURL(script).href;
    assert.equal(isMainModule(script, moduleUrl), true, "the real path");
    assert.equal(isMainModule(join(linkedDirectory, "script.mts"), moduleUrl), true, "a path through the link");
    assert.equal(isMainModule(join(linkedDirectory, "other.mts"), moduleUrl), false, "another file");
    assert.equal(isMainModule(join(linkedDirectory, "missing.mts"), moduleUrl), false, "a path that does not exist");
    assert.equal(isMainModule(undefined, moduleUrl), false, "no entry path");
    assert.equal(isMainModule("", moduleUrl), false, "an empty entry path");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

// Files copied and run without the rest of scripts/ cannot import the helper, so they resolve both sides inline.
const installedOutsideCheckout = new Set(["scripts/host-deploy-runner.mts"]);

const comparisonOperators = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

/** Main-module comparisons in one file that do not go through `isMainModule`, as `path:line` strings. */
function mainModuleViolations(relativePath: string, sourceText: string): string[] {
  const source = ts.createSourceFile(relativePath, sourceText, ts.ScriptTarget.Latest, true);
  // Only a path-shaped initializer is an alias; a call passing argv[1] along is not.
  const isPathShaped = (node: ts.Expression): boolean => {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return isPathShaped(node.expression);
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isStringLiteralLike(node)) return true;
    if (ts.isCallExpression(node)) return node.arguments.every(isPathShaped);
    if (ts.isBinaryExpression(node)) return isPathShaped(node.left) && isPathShaped(node.right);
    return false;
  };
  const aliases = new Map<string, ts.Expression>();
  const collectAliases = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined
      && isPathShaped(node.initializer)) aliases.set(node.name.text, node.initializer);
    ts.forEachChild(node, collectAliases);
  };
  collectAliases(source);
  const direct = (node: ts.Node, kind: "entry" | "module", aliasHits: ReadonlySet<string>): boolean => {
    if (kind === "entry" && ts.isElementAccessExpression(node) && node.expression.getText(source) === "process.argv" && node.argumentExpression.getText(source) === "1") return true;
    if (kind === "module" && ts.isPropertyAccessExpression(node) && ["import.meta.url", "import.meta.filename"].includes(node.getText(source))) return true;
    if (ts.isIdentifier(node) && (aliasHits.has(node.text) || (kind === "module" && node.text === "__filename"))) return true;
    return ts.forEachChild(node, (child) => direct(child, kind, aliasHits) || undefined) === true;
  };
  // Aliases are resolved once to a fixed point, so a name is never re-walked at each use.
  const aliasHits = { entry: new Set<string>(), module: new Set<string>() };
  for (const kind of ["entry", "module"] as const) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const [name, initializer] of aliases) {
        if (!aliasHits[kind].has(name) && direct(initializer, kind, aliasHits[kind])) { aliasHits[kind].add(name); changed = true; }
      }
    }
  }
  const mentions = (node: ts.Node, kind: "entry" | "module"): boolean => direct(node, kind, aliasHits[kind]);
  const resolvesSymlinks = (node: ts.Node): boolean =>
    (ts.isCallExpression(node) && /^(?:realpathSync|realpath)(?:\.native)?$/u.test(node.expression.getText(source)))
    || ts.forEachChild(node, (child) => resolvesSymlinks(child) || undefined) === true;
  const mustUseHelper = !relativePath.startsWith("packages/") && !installedOutsideCheckout.has(relativePath);
  const violations: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && comparisonOperators.has(node.operatorToken.kind)) {
      const sides = [node.left, node.right];
      const isMainCheck = sides.some((side) => mentions(side, "entry")) && sides.some((side) => mentions(side, "module"));
      if (isMainCheck && (mustUseHelper || !sides.every(resolvesSymlinks))) {
        violations.push(`${relativePath}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
}

void test("the main-module guard rejects an unresolved comparison and accepts the shared check", () => {
  const unresolved = 'import { fileURLToPath } from "node:url";\nif (process.argv[1] === fileURLToPath(import.meta.url)) main();\n';
  const resolvedOnOneSide = 'const entry = process.argv[1];\nif (entry && realpathSync(entry) === fileURLToPath(import.meta.url)) main();\n';
  const shared = 'import { isMainModule } from "./main-module.mts";\nif (isMainModule(process.argv[1], import.meta.url)) main();\n';
  const resolvedInPackage = "if (process.argv[1] !== undefined && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) main();\n";
  assert.deepEqual(mainModuleViolations("scripts/example.mts", unresolved), ["scripts/example.mts:2"]);
  assert.deepEqual(mainModuleViolations("packages/example/src/example.mts", unresolved), ["packages/example/src/example.mts:2"]);
  assert.deepEqual(mainModuleViolations("packages/example/src/example.mts", resolvedOnOneSide), ["packages/example/src/example.mts:2"]);
  assert.deepEqual(mainModuleViolations("scripts/example.mts", resolvedInPackage), ["scripts/example.mts:1"]);
  assert.deepEqual(mainModuleViolations("scripts/example.mts", shared), []);
  assert.deepEqual(mainModuleViolations("packages/example/src/example.mts", resolvedInPackage), []);
  assert.deepEqual(mainModuleViolations("scripts/host-deploy-runner.mts", unresolved), ["scripts/host-deploy-runner.mts:2"]);
  assert.deepEqual(mainModuleViolations("scripts/host-deploy-runner.mts", resolvedInPackage), []);
});

const sourceFilePattern = /\.(?:[cm]?ts)$/u;
const testFilePattern = /\.(?:test|spec)\.[cm]?ts$/u;
const skippedDirectories = new Set(["node_modules", "dist", "__eslint_rule_fixtures__"]);

function sourceFiles(directory: string): string[] {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries.flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return skippedDirectories.has(entry.name) ? [] : sourceFiles(path);
    return entry.isFile() && sourceFilePattern.test(entry.name) && !testFilePattern.test(entry.name) ? [path] : [];
  });
}

void test("every script and package source file checks its main module through the shared check", () => {
  const packageSources = readdirSync(join(repositoryRoot, "packages")).map((name) => join(repositoryRoot, "packages", name, "src"));
  const roots = [...["scripts", "ci"].map((name) => join(repositoryRoot, name)), ...packageSources];
  const files = roots.flatMap(sourceFiles).filter((path) => path !== fileURLToPath(new URL("./main-module.mts", import.meta.url)));
  assert.ok(files.length > 100, `scanned only ${files.length} files`);
  const violations = files.flatMap((path) => mainModuleViolations(relative(repositoryRoot, path).split(sep).join("/"), readFileSync(path, "utf8")));
  assert.deepEqual(violations, [], "use isMainModule from scripts/main-module.mts, or realpath both sides where a package build cannot import it");
});

void test("the runner loads from an empty folder with its journal and hashes both files", async context => {
  const folder = mkdtempSync(join(tmpdir(), "cairn-runner-copy-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const runnerPath = join(folder, "host-deploy-runner.mts");
  const journalPath = join(folder, runner.RUN_JOURNAL_FILENAME);
  copyFileSync(new URL("./host-deploy-runner.mts", import.meta.url), runnerPath);
  copyFileSync(runner.runnerJournalSource(), journalPath);
  const copied = await import(pathToFileURL(runnerPath).href) as typeof runner;
  const expected = runner.runnerBundleHash();
  assert.equal(copied.runnerBundleHash(), expected);
  writeFileSync(journalPath, "// changed journal");
  assert.notEqual(copied.runnerBundleHash(), expected);
  assert.equal(runner.combineRunnerHashes(runner.sha256(readFileSync(runnerPath)), null), null);
});
