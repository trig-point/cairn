#!/usr/bin/env node
// Exact-name references are a tripwire; aggregate config flows need behavioural invariance checks.
// Scope is packages/*/src; root scripts, packages/notify/deploy and apps/web/src are excluded.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";
import { r3ReferenceFixtures, staticReferenceFixtures } from "./retired-key-reference-fixtures.mts";
import { isMainModule } from "./main-module.mts";

type Row = readonly [file: string, owner: string, operation: string, count: number];
const allowlist: readonly Row[] = [
  ["contract/src/config.ts", "module", "declaration", 3],
  ["contract/src/config.ts", "parseExistingConfig", "message", 1],
  ["contract/src/config.ts", "stripRetiredAgentCredentials", "presence-call", 1],
  ["contract/src/config.ts", "stripRetiredAgentCredentials", "delete", 1],
  ["contract/src/config.ts", "namesRetiredAgentCredentials", "has-own", 1],
  ["contract/src/config-writer.ts", "module", "import", 1],
  ["contract/src/config-writer.ts", "module", "boolean-field", 1],
  ["contract/src/config-writer.ts", "inspectExistingConfigFile", "boolean-local", 1],
  ["contract/src/config-writer.ts", "inspectExistingConfigFile", "boolean-return", 1],
  ["contract/src/config-writer.ts", "inspectExistingConfigFile", "has-own", 1],
  ["sidecar/src/connector-uplink/registry-reload-report.ts", "module", "import", 1],
  ["sidecar/src/connector-uplink/registry-reload-report.ts", "stripRetiredKey", "has-own", 1],
  ["sidecar/src/connector-uplink/registry-reload-report.ts", "stripRetiredKey", "delete", 1],
  ["sidecar/src/connector-uplink/registry-reload-report.ts", "stripRetiredKey", "message", 1],
  ["cli/src/admit.ts", "module", "import", 2],
  ["cli/src/admit.ts", "readHostState", "presence-call", 1],
  ["cli/src/admit.ts", "readHostState", "message", 1],
  ["cli/src/corpus-preflight.ts", "module", "import", 2],
  ["cli/src/corpus-preflight.ts", "preflightCorpusBootstrapInputs", "presence-call", 1],
  ["cli/src/corpus-preflight.ts", "preflightCorpusBootstrapInputs", "message", 1],
  ["cli/src/host-install-config.ts", "module", "import", 1],
  ["cli/src/host-install-config.ts", "readExisting", "has-own", 1],
  ["cli/src/host-install-config.ts", "readExisting", "message", 1],
  ["cli/src/install-host.ts", "module", "import", 1],
  ["cli/src/install-host.ts", "runHostInstall", "boolean-read", 1],
  ["cli/src/install-host.ts", "runHostInstall", "message", 1],
  ["cli/src/member-install-config.ts", "module", "import", 1],
  ["cli/src/member-install-config.ts", "parseExistingMember", "has-own", 1],
  ["cli/src/member-install-config.ts", "parseExistingMember", "delete", 1],
  ["cli/src/member-config-legacy.ts", "module", "import", 1],
  ["cli/src/member-config-legacy.ts", "object", "scanner-name", 1],
  ["cli/src/member-config-render.ts", "module", "import", 1],
  ["cli/src/member-config-render.ts", "parseEffectiveMemberConfigText", "delete", 1],
  ["cli/src/member-config-render.ts", "renderMemberConfig", "member-name", 1],
];
const keyName = "agentRuntimeCredentials";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const configFile = "packages/contract/src/config.ts";

function canonicalSymbol(checker: ts.TypeChecker, node: ts.Node): ts.Symbol | undefined {
  const owner = node.parent;
  const symbol = ts.isShorthandPropertyAssignment(owner) && owner.name === node ? checker.getShorthandAssignmentValueSymbol(owner) :
    checker.getSymbolAtLocation(ts.isImportSpecifier(owner) || ts.isExportSpecifier(owner) ? owner.name : node);
  return symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
}

function ownerOf(node: ts.Node, operation: string): string {
  if (["import", "export", "declaration"].includes(operation)) return "module";
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) return parent.name !== undefined && ts.isIdentifier(parent.name) ? parent.name.text : "anonymous";
  }
  return "module";
}

function isDiagnosticTemplate(node: ts.Node): boolean {
  const span = node.parent;
  if (!ts.isTemplateSpan(span) || span.expression !== node || !ts.isTemplateExpression(span.parent)) return false;
  const template = span.parent;
  const context = template.parent;
  if (ts.isCallExpression(context) && context.arguments[0] === template) {
    const callee = context.expression;
    return (ts.isIdentifier(callee) && ["deliverWarning", "onWarning"].includes(callee.text)) ||
      (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "problems" && callee.name.text === "push");
  }
  if (ts.isNewExpression(context) && context.arguments?.[0] === template && ts.isIdentifier(context.expression) && context.expression.text === "Error") return true;
  if (ts.isVariableDeclaration(context) && context.initializer === template && ts.isIdentifier(context.name) && context.name.text === "refusal") return true;
  return ts.isPropertyAssignment(context) && context.initializer === template && ts.isIdentifier(context.name) && context.name.text === "reason" &&
    ts.isObjectLiteralExpression(context.parent) && ts.isReturnStatement(context.parent.parent);
}

type BooleanResult = { field?: ts.PropertySignature; local?: ts.VariableDeclaration };

function booleanOperationOf(node: ts.Node, checker: ts.TypeChecker, result: BooleanResult): string | undefined {
  const parent = node.parent;
  const declarations = canonicalSymbol(checker, node)?.declarations;
  if (result.field !== undefined && declarations?.includes(result.field)) {
    if (parent === result.field && result.field.name === node) return "boolean-field";
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return "boolean-read";
  }
  if (result.local !== undefined && declarations?.includes(result.local)) {
    if (parent === result.local && result.local.name === node) return "boolean-local";
    if (ts.isShorthandPropertyAssignment(parent) && ts.isObjectLiteralExpression(parent.parent) && ts.isReturnStatement(parent.parent.parent)) return "boolean-return";
  }
  return undefined;
}

function isDecodedNameComparison(node: ts.Node, checker: ts.TypeChecker, key: ts.Symbol): boolean {
  const comparison = node.parent;
  if (!ts.isBinaryExpression(comparison) || comparison.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken || canonicalSymbol(checker, node) !== key) return false;
  const name = comparison.left === node ? comparison.right : comparison.left;
  const declaration = ts.isIdentifier(name) ? canonicalSymbol(checker, name)?.valueDeclaration : undefined;
  if (declaration === undefined || !ts.isVariableDeclaration(declaration) || declaration.initializer === undefined) return false;
  const decode = ts.isConditionalExpression(declaration.initializer) ? declaration.initializer.whenTrue : declaration.initializer;
  return ts.isCallExpression(decode) && ts.isPropertyAccessExpression(decode.expression) && decode.expression.name.text === "parse" &&
    ts.isIdentifier(decode.expression.expression) && decode.expression.expression.text === "JSON" &&
    checker.getSymbolAtLocation(decode.expression.expression) === checker.resolveName("JSON", undefined, ts.SymbolFlags.Value, false);
}

function operationOf(node: ts.Node, checker: ts.TypeChecker, key: ts.Symbol, presence: ts.Symbol, result: BooleanResult): string {
  const parent = node.parent;
  if (ts.isImportSpecifier(parent)) return "import";
  if (ts.isExportSpecifier(parent)) return "export";
  if ((ts.isVariableDeclaration(parent) && canonicalSymbol(checker, parent.name) === key && (parent.name === node || parent.initializer === node)) ||
    (ts.isFunctionDeclaration(parent) && parent.name === node && canonicalSymbol(checker, node) === presence)) return "declaration";
  const expression = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node;
  const call = expression.parent;
  if (ts.isCallExpression(call) && call.expression === expression && canonicalSymbol(checker, node) === presence) return "presence-call";
  if (canonicalSymbol(checker, node) === presence) return "forbidden";
  const booleanOperation = booleanOperationOf(node, checker, result);
  if (booleanOperation !== undefined) return booleanOperation;
  if (isDiagnosticTemplate(node)) return "message";
  if (isDecodedNameComparison(node, checker, key)) return "scanner-name";
  if (ts.isTemplateSpan(parent) && parent.expression === node && ts.isTemplateExpression(parent.parent) &&
    parent.parent.head.text === '"' && parent.literal.text === '": ' && parent.parent.templateSpans.length === 2 &&
    parent.parent.templateSpans[1]?.literal.text === "" && canonicalSymbol(checker, node) === key) return "member-name";
  if (ts.isCallExpression(parent) && parent.arguments.length === 2 && parent.arguments[1] === node &&
    ts.isPropertyAccessExpression(parent.expression) && parent.expression.name.text === "hasOwn" &&
    ts.isIdentifier(parent.expression.expression) && parent.expression.expression.text === "Object" &&
    checker.getSymbolAtLocation(parent.expression.expression) === checker.resolveName("Object", undefined, ts.SymbolFlags.Value, false)) return "has-own";
  if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node && ts.isDeleteExpression(parent.parent)) return "delete";
  return "forbidden";
}

export function retiredKeyProblems(overrides: ReadonlyMap<string, string> = new Map(), rows: readonly Row[] = allowlist): string[] {
  const compilerOptions = readCompilerOptions();
  const paths = ts.sys.readDirectory(join(root, "packages"), [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"], undefined, ["*/src/**/*"]);
  if (paths.length === 0) throw new Error("retired key guard scanned zero production files");
  const sources = new Map(paths.map(path => [relative(root, path).split(sep).join("/"), readFileSync(path, "utf8")]));
  return retiredKeyFixtureProblems(new Map([...sources, ...overrides]), rows, compilerOptions);
}

function readCompilerOptions(): ts.CompilerOptions {
  const config = ts.readConfigFile(join(root, "tsconfig.strict.json"), path => ts.sys.readFile(path));
  if (config.error !== undefined) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  if (parsed.errors.length > 0) throw new Error("retired key guard could not read compiler options");
  return parsed.options;
}

export function retiredKeyFixtureProblems(texts: ReadonlyMap<string, string>, rows: readonly Row[] = allowlist, compilerOptions: ts.CompilerOptions = readCompilerOptions()): string[] {
  const sources = [...texts.keys()].map(path => resolve(root, path));
  const options = { ...compilerOptions, allowJs: true, noResolve: true, noLib: true, types: [] };
  const host = ts.createCompilerHost(options);
  const libraries = ["lib.es5.d.ts", "lib.es2022.object.d.ts"].map(file => join(dirname(ts.getDefaultLibFilePath(options)), file));
  const libraryTexts = new Map(libraries.map(path => [resolve(path), readFileSync(path, "utf8")]));
  host.readFile = path => texts.get(relative(root, path).split(sep).join("/")) ?? libraryTexts.get(resolve(path));
  host.fileExists = path => host.readFile(path) !== undefined;
  const program = ts.createProgram([...sources, ...libraries], options, host);
  const checker = program.getTypeChecker();
  const contract = program.getSourceFile(join(root, configFile));
  const moduleSymbol = contract === undefined ? undefined : checker.getSymbolAtLocation(contract);
  if (moduleSymbol === undefined) throw new Error("retired key guard is missing the contract module");
  const exports = checker.getExportsOfModule(moduleSymbol);
  const key = exports.find(symbol => symbol.name === "RETIRED_AGENT_CREDENTIALS_KEY");
  const presence = exports.find(symbol => symbol.name === "namesRetiredAgentCredentials");
  if (key === undefined || presence === undefined) throw new Error("retired key guard is missing its guarded symbols");
  const names = new Set([keyName, key.name, presence.name]);
  const sourceFiles = sources.map(path => {
    const source = program.getSourceFile(path);
    if (source === undefined) throw new Error(`retired key guard could not parse ${path}`);
    return source;
  });
  const aliases = new Set<string>();
  function collectAliases(node: ts.Node): void {
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      const symbol = canonicalSymbol(checker, node.name);
      if (symbol === key || symbol === presence) aliases.add(node.name.text);
    }
    ts.forEachChild(node, collectAliases);
  }
  sourceFiles.forEach(source => collectAliases(source));
  const booleanResult: BooleanResult = {};
  const writer = program.getSourceFile(join(root, "packages/contract/src/config-writer.ts"));
  function findBooleanResult(node: ts.Node): void {
    if ((ts.isPropertySignature(node) || ts.isVariableDeclaration(node)) && ts.isIdentifier(node.name) && node.name.text === presence!.name &&
      (checker.getTypeAtLocation(node.name).flags & ts.TypeFlags.BooleanLike) !== 0) {
      if (ts.isPropertySignature(node)) booleanResult.field = node;
      if (ts.isVariableDeclaration(node) && ownerOf(node, "forbidden") === "inspectExistingConfigFile") booleanResult.local = node;
    }
    ts.forEachChild(node, findBooleanResult);
  }
  if (writer !== undefined) findBooleanResult(writer);
  const counts = new Map<string, number>();
  const problems: string[] = [];
  for (const source of sourceFiles) {
    const file = relative(join(root, "packages"), source.fileName).split(sep).join("/");
    for (const diagnostic of program.getSyntacticDiagnostics(source)) problems.push(`${file}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`);
    function recordReference(node: ts.Node, operation: string): void {
      const rowKey = [file, ownerOf(node, operation), operation].join(":");
      counts.set(rowKey, (counts.get(rowKey) ?? 0) + 1);
      if (!rows.some(row => row.slice(0, 3).join(":") === rowKey)) {
        problems.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: retired key reference not allowed (${operation})`);
      }
    }
    function visit(node: ts.Node): void {
      const named = ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node);
      const symbol = named && aliases.has(node.text) ? canonicalSymbol(checker, node) : undefined;
      if (named && (names.has(node.text) || symbol === key || symbol === presence)) {
        recordReference(node, operationOf(node, checker, key!, presence!, booleanResult));
      }
      if (ts.isExportDeclaration(node) && (node.exportClause === undefined || ts.isNamespaceExport(node.exportClause)) && node.moduleSpecifier !== undefined) {
        const moduleSymbol = checker.getSymbolAtLocation(node.moduleSpecifier);
        if (moduleSymbol !== undefined && checker.getExportsOfModule(moduleSymbol).some(exported => {
          const target = (exported.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(exported) : exported;
          return target === key || target === presence;
        })) {
          recordReference(node, "export");
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  for (const [file, owner, operation, expected] of rows) {
    const rowKey = [file, owner, operation].join(":");
    const actual = counts.get(rowKey) ?? 0;
    if (actual !== expected) problems.push(`${rowKey}: expected ${expected} references, found ${actual}`);
  }
  return problems;
}

export function retiredKeyFixtureSources(): Map<string, string> {
  return new Map([...new Set(allowlist.map(([file]) => `packages/${file}`))].map(path => [path, readFileSync(join(root, path), "utf8")]));
}

export function proveRetiredKeyGuardRed(check = retiredKeyProblems): void {
  const fixture = "packages/contract/src/retired-key-proof.ts";
  const reads = ["return raw.agentRuntimeCredentials;", "const { agentRuntimeCredentials } = raw;", "return raw[\"agentRuntimeCredentials\"];", "return raw[key];",
    'return raw[`${key}`];', 'return raw[config["RETIRED_AGENT_CREDENTIALS_KEY"]];'];
  for (const read of reads) {
    const source = `import { RETIRED_AGENT_CREDENTIALS_KEY as key } from "./config.ts"; import * as config from "./config.ts";\nexport function proof(raw: Record<string, unknown>) { ${read} }`;
    assert.ok(check(new Map([[fixture, source]])).some(problem => problem.startsWith("contract/src/retired-key-proof.ts:2:") && problem.includes("(forbidden)")), `guard accepted ${read}`);
    process.stdout.write(`retired key red proof rejected ${read}\n`);
  }
  assert.ok(check(new Map([
    ["packages/core/src/index.ts", 'export * from "@cairn/contract/config";'],
    [fixture, 'import { RETIRED_AGENT_CREDENTIALS_KEY as alias } from "@cairn/core";\nexport function proof(raw: Record<string, unknown>) { return raw[alias]; }'],
  ])).some(problem => problem.startsWith("contract/src/retired-key-proof.ts:1:") && problem.includes("(import)")), "guard accepted an unresolved guarded import");
  process.stdout.write("retired key red proof rejected unresolved guarded import\n");
  const references = [...staticReferenceFixtures, ...r3ReferenceFixtures];
  const referenceProblems = check(new Map(references.map(([name, source]) => [`packages/contract/src/${name}.ts`, source])));
  for (const [name, , line, operation] of references) {
    assert.ok(referenceProblems.some(problem => problem.startsWith(`contract/src/${name}.ts:${line}:`) && problem.includes(`(${operation})`)), `guard accepted ${name}`);
    process.stdout.write(`retired key red proof rejected ${name}\n`);
  }
  const green = 'export const beforeRETIRED_AGENT_CREDENTIALS_KEYAfter = "prefix-agentRuntimeCredentials-suffix"; export const namesRetiredAgentCredentialsSuffix = `prefix-namesRetiredAgentCredentials-suffix`;';
  assert.deepEqual(check(new Map([[fixture, green]])), [], "guard rejected substrings");
  process.stdout.write("retired key green proof accepted substrings\n");
  const hostPath = "packages/cli/src/install-host.ts";
  const hostSource = readFileSync(join(root, hostPath), "utf8");
  const hostImport = hostSource.replace("import { configSchema,", "import { namesRetiredAgentCredentials, configSchema,");
  const guardedCall = hostImport.replace('  const manager =', '  namesRetiredAgentCredentials(existing);\n  const manager =');
  assert.notEqual(guardedCall, hostImport);
  const callLine = guardedCall.split("\n").findIndex(line => line.includes("namesRetiredAgentCredentials(existing)")) + 1;
  assert.ok(check(new Map([[hostPath, guardedCall]])).some(problem => problem.startsWith(`cli/src/install-host.ts:${callLine}:`) && problem.includes("(presence-call)")), "boolean row accepted a guarded function call");
  const extraBoolean = hostSource.replace("&& existing.namesRetiredAgentCredentials)", "&& existing.namesRetiredAgentCredentials && existing.namesRetiredAgentCredentials)");
  assert.notEqual(extraBoolean, hostSource);
  assert.ok(check(new Map([[hostPath, extraBoolean]])).includes("cli/src/install-host.ts:runHostInstall:boolean-read: expected 1 references, found 2"), "guard accepted a fifth boolean use");
  process.stdout.write("retired key red proof rejected guarded call and fifth boolean use\n");
  const original = readFileSync(join(root, configFile), "utf8");
  const deletion = "delete parsedConfig[RETIRED_AGENT_CREDENTIALS_KEY]";
  assert.equal(original.split(deletion).length, 2);
  assert.ok(check(new Map([[configFile, original.replace(deletion, "parsedConfig[RETIRED_AGENT_CREDENTIALS_KEY]")]])).some(problem => problem.includes("(forbidden)")), "guard accepted a deletion changed to a read");
  assert.ok(check(new Map(), [...allowlist, ["absent.ts", "module", "import", 1]]).some(problem => problem === "absent.ts:module:import: expected 1 references, found 0"), "guard accepted a stale row");
  process.stdout.write("retired key red proof rejected changed deletion and stale row\n");
}

if (isMainModule(process.argv[1], import.meta.url)) {
  try {
    assert.ok(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--prove-red"), "usage: node scripts/check-retired-key-guard.mts [--prove-red]");
    if (process.argv[2] === "--prove-red") proveRetiredKeyGuardRed();
    const problems = retiredKeyProblems();
    if (problems.length > 0) throw new Error(problems.join("\n"));
    process.stdout.write("retired key guard passed\n");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
