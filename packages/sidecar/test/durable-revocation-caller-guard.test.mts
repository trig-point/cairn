import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, relative, sep } from "node:path";
import test from "node:test";
import * as ts from "typescript";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const sidecarRoot = resolve(repositoryRoot, "packages/sidecar");
const buildConfigPath = resolve(sidecarRoot, "tsconfig.build.json");
const expectedCallerPath = "packages/sidecar/src/connector-uplink/registry-reload.ts";

type Caller = Readonly<{ path: string; line: number; column: number }>;

function productionRoots(): readonly string[] {
  const configRead = ts.readConfigFile(buildConfigPath, (path) => ts.sys.readFile(path));
  assert.equal(configRead.error, undefined, "sidecar build config must be readable");
  const parsed = ts.parseJsonConfigFileContent(
    configRead.config,
    ts.sys,
    sidecarRoot,
    undefined,
    buildConfigPath,
  );
  assert.deepEqual(parsed.errors, [], "sidecar production source graph must parse");
  const roots = parsed.fileNames.map((filePath) => resolve(filePath));
  assert.ok(roots.length > 0, "sidecar production source inventory must not be empty");
  assert.ok(
    roots.every((filePath) => filePath.startsWith(`${resolve(sidecarRoot, "src")}${sep}`)),
    "sidecar build roots must stay within src",
  );
  return roots;
}

function targetCommitSymbols(program: ts.Program, productionSources: ReadonlySet<string>): ReadonlySet<ts.Symbol> {
  const checker = program.getTypeChecker();
  const targetSymbols = new Set<ts.Symbol>();
  let durableStoreClassFound = false;
  let revocationStoreInterfaceFound = false;

  for (const sourceFile of program.getSourceFiles()) {
    if (!productionSources.has(resolve(sourceFile.fileName))) {
      continue;
    }
    for (const statement of sourceFile.statements) {
      if (ts.isClassDeclaration(statement) && statement.name?.text === "DurableRevocationStore") {
        durableStoreClassFound = true;
        addCommitMemberSymbols(statement.members, checker, targetSymbols);
      }
      if (ts.isInterfaceDeclaration(statement) && statement.name.text === "RevocationStore") {
        revocationStoreInterfaceFound = true;
        addCommitMemberSymbols(statement.members, checker, targetSymbols);
      }
    }
  }

  assert.ok(durableStoreClassFound, "production graph must contain DurableRevocationStore");
  assert.ok(revocationStoreInterfaceFound, "production graph must contain RevocationStore");
  assert.ok(targetSymbols.size >= 2, "class and interface commit symbols must resolve");
  return targetSymbols;
}

function addCommitMemberSymbols(
  members: ts.NodeArray<ts.ClassElement | ts.TypeElement>,
  checker: ts.TypeChecker,
  targetSymbols: Set<ts.Symbol>,
): void {
  for (const member of members) {
    if (!("name" in member) || member.name === undefined || !ts.isIdentifier(member.name)) {
      continue;
    }
    if (member.name.text !== "commit") {
      continue;
    }
    const symbol = checker.getSymbolAtLocation(member.name);
    assert.ok(symbol, "commit declaration must have a resolved symbol");
    targetSymbols.add(resolveAlias(symbol, checker));
  }
}

function resolveAlias(symbol: ts.Symbol, checker: ts.TypeChecker): ts.Symbol {
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

function productionCommitCallers(extraSources: ReadonlyMap<string, string> = new Map()): readonly Caller[] {
  const buildRoots = productionRoots();
  const productionSources = new Set([...buildRoots, ...extraSources.keys()].map((filePath) => resolve(filePath)));
  const roots = [...productionSources];
  const options = ts.getParsedCommandLineOfConfigFile(
    buildConfigPath,
    { noEmit: true },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (diagnostic) => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); } },
  );
  assert.ok(options, "sidecar build compiler options must resolve");
  const host = ts.createCompilerHost(options.options);
  const originalFileExists = host.fileExists.bind(host);
  const originalReadFile = host.readFile.bind(host);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  host.fileExists = (filePath) => extraSources.has(resolve(filePath)) || originalFileExists(filePath);
  host.readFile = (filePath) => extraSources.get(resolve(filePath)) ?? originalReadFile(filePath);
  host.getSourceFile = (filePath, languageVersion, onError, shouldCreateNewSourceFile) => {
    const fixture = extraSources.get(resolve(filePath));
    if (fixture !== undefined) {
      return ts.createSourceFile(filePath, fixture, languageVersion, true);
    }
    return originalGetSourceFile(filePath, languageVersion, onError, shouldCreateNewSourceFile);
  };

  const program = ts.createProgram({ rootNames: roots, options: options.options, host });
  const checker = program.getTypeChecker();
  const targetSymbols = targetCommitSymbols(program, productionSources);
  const callers: Caller[] = [];

  for (const sourceFile of program.getSourceFiles()) {
    if (!productionSources.has(resolve(sourceFile.fileName))) {
      continue;
    }
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const signature = checker.getResolvedSignature(node);
        const declaration = signature?.declaration;
        const signatureSymbol = declaration !== undefined && "name" in declaration && declaration.name !== undefined
          ? checker.getSymbolAtLocation(declaration.name)
          : undefined;
        const calledSymbol = callTargetSymbol(node, checker);
        if (
          (signatureSymbol !== undefined && targetSymbols.has(resolveAlias(signatureSymbol, checker)))
          || (calledSymbol !== undefined && targetSymbols.has(resolveAlias(calledSymbol, checker)))
        ) {
          const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          callers.push({
            path: relative(repositoryRoot, sourceFile.fileName).split(sep).join("/"),
            line: position.line + 1,
            column: position.character + 1,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return callers;
}

function callTargetSymbol(call: ts.CallExpression, checker: ts.TypeChecker): ts.Symbol | undefined {
  const callee = unwrapExpression(call.expression);
  const symbol = checker.getSymbolAtLocation(callee);
  return symbol === undefined ? undefined : resolveAlias(symbol, checker);
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expression)
    || ts.isAsExpression(expression)
    || ts.isTypeAssertionExpression(expression)
    || ts.isNonNullExpression(expression)
  ) {
    expression = expression.expression;
  }
  return expression;
}

function assertOnlyExpectedCaller(callers: readonly Caller[]): void {
  assert.ok(callers.length > 0, "production commit caller inventory must not be empty");
  assert.deepEqual(
    callers.map(({ path }) => path),
    [expectedCallerPath],
    `expected only ${expectedCallerPath} to commit DurableRevocationStore`,
  );
  const source = readFileSync(resolve(repositoryRoot, expectedCallerPath), "utf8");
  const sourceFile = ts.createSourceFile(expectedCallerPath, source, ts.ScriptTarget.Latest, true);
  const callNode = findExpectedReloaderCall(sourceFile);
  assert.ok(callNode, "inventory must identify the reloader's actual store.commit(next) call");
  const position = sourceFile.getLineAndCharacterOfPosition(callNode.getStart(sourceFile));
  assert.equal(callers[0]?.line, position.line + 1);
}

function findExpectedReloaderCall(sourceFile: ts.SourceFile): ts.CallExpression | undefined {
  let result: ts.CallExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "commit"
      && ts.isPropertyAccessExpression(node.expression.expression)
      && node.expression.expression.name.text === "store"
      && ts.isPropertyAccessExpression(node.expression.expression.expression)
      && node.expression.expression.expression.name.text === "options"
      && node.expression.expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword
      && node.arguments.length === 1
      && ts.isIdentifier(node.arguments[0])
      && node.arguments[0].text === "next"
    ) {
      result = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return result;
}

void test("the production graph has exactly the reloader's durable commit call", () => {
  const callers = productionCommitCallers();
  assertOnlyExpectedCaller(callers);
  console.log(`positive inventory: ${callers.map(({ path, line }) => `${path}:${line}`).join(", ")}`);
});
