#!/usr/bin/env node
import { posix } from "node:path";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as ts from "typescript";
import { completeGuardScan, recordGuardCatch } from "../../guard-catches.mts";
import { isMainModule } from "../../main-module.mts";

type Finding = { identity: string; line: number };
type Note = { line: number; text: string };
type Input = { path: string; source: string; readFile: (path: string) => string | undefined };
type Unresolved = { kind: "unresolved"; reason: string };
type Binding = { kind: "case" | "group" | "namespace" | "wrapper" | "unresolved"; reason?: string; titles?: (string | number)[]; factory?: boolean; structural?: boolean; playwright?: boolean; module?: Finder };
type FunctionNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;
const runners = new Set(["node:test", "vitest", "@playwright/test"]);
const modifiers = new Set(["only", "skip", "todo", "concurrent", "sequential", "serial", "fails"]);
const factories = new Set(["each", "for", "skipIf", "runIf", "extend"]);

export function isTestFile(path: string): boolean {
  return /\.[cm]?[jt]sx?$/u.test(path) && (/(?:^|\/)(?:test|tests|__tests__|test-support)(?:\/|$)/u.test(path) || /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(path));
}

export function normalizeCaseName(text: string): string {
  return text.trim().replace(/\s+/gu, " ");
}

export function usesTestRunner(source: string): boolean {
  const parsed = ts.createSourceFile("module.mts", source, ts.ScriptTarget.Latest, true);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) && runners.has(node.text) && (ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent) || ts.isLiteralTypeNode(node.parent) && ts.isImportTypeNode(node.parent.parent) || ts.isCallExpression(node.parent) && node.parent.arguments[0] === node)) found = true;
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
}

export function parseNameStatus(output: string): { status: string; path: string; beforePath?: string }[] {
  if (output === "") return [];
  const fields = output.split("\0");
  if (fields.pop() !== "") throw new Error("Malformed git name-status output: missing NUL terminator");
  const changes: { status: string; path: string; beforePath?: string }[] = [];
  while (fields.length) {
    const status = fields.shift()!;
    if (!/^(?:[ADMT]|[RC]\d{3})$/u.test(status)) throw new Error(`Unsupported git name-status entry: ${status}`);
    const firstPath = fields.shift();
    const moved = status.startsWith("R") || status.startsWith("C");
    const path = moved ? fields.shift() : firstPath;
    if (!firstPath || !path) throw new Error("Malformed git name-status output: missing path");
    changes.push({ status, path, ...(status !== "A" && !status.startsWith("C") ? { beforePath: firstPath } : {}) });
  }
  return changes;
}

function unwrap(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isNonNullExpression(expression) || ts.isTypeAssertionExpression(expression)) expression = expression.expression;
  return expression;
}

function registrationKind(name: string, playwright = false): Binding | undefined {
  if (name === "test" || name === "it") return { kind: "case", playwright };
  if (name === "describe" || name === "suite") return { kind: "group", playwright };
  return undefined;
}

function runnerModuleReference(node: ts.Node): boolean {
  const moduleName = ts.isExportDeclaration(node) ? node.moduleSpecifier : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require") ? node.arguments[0] : undefined;
  return moduleName !== undefined && ts.isStringLiteral(moduleName) && runners.has(moduleName.text);
}

class Finder {
  readonly file: ts.SourceFile;
  readonly checker: ts.TypeChecker;
  readonly resolving = new Set<ts.Symbol>();
  readonly wrappers = new Map<FunctionNode, Binding | undefined>();
  readonly input: Input;
  readonly depth: number;
  readonly modules: Map<string, Finder | Unresolved | undefined>;
  constructor(input: Input, depth: number, modules: Map<string, Finder | Unresolved | undefined>) {
    this.input = input;
    this.depth = depth;
    this.modules = modules;
    this.file = ts.createSourceFile(input.path, input.source, ts.ScriptTarget.Latest, true);
    const options = { noLib: true, noResolve: true, allowJs: true };
    const host = ts.createCompilerHost(options);
    host.getSourceFile = (path) => path === input.path ? this.file : undefined;
    const program = ts.createProgram([input.path], options, host);
    const diagnostics = program.getSyntacticDiagnostics(this.file);
    if (diagnostics.length) throw new Error(`${input.path}: parse error: ${ts.flattenDiagnosticMessageText(diagnostics[0]!.messageText, " ")}`);
    this.checker = program.getTypeChecker();
  }

  symbol(node: ts.Node): ts.Symbol | undefined {
    return ts.isExportSpecifier(node.parent) ? this.checker.getExportSpecifierLocalTargetSymbol(node.parent) : this.checker.getSymbolAtLocation(node);
  }
  line(node: ts.Node): number { return this.file.getLineAndCharacterOfPosition(node.getStart(this.file)).line + 1; }
  identity(node: ts.Expression): string { return normalizeCaseName(ts.isStringLiteral(node) ? node.text : node.getText(this.file)); }
  callback(node: ts.Expression, playwright = false): boolean {
    node = unwrap(node);
    // Unresolved imports still require evidence.
    const nonCallableTypes = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
    return ts.isArrowFunction(node) || ts.isFunctionExpression(node)
      || (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) && (!playwright || (this.checker.getTypeAtLocation(node).flags & nonCallableTypes) === 0);
  }

  // Playwright annotations share registration names but have no test body.
  registration(call: ts.CallExpression, binding: Binding | undefined): boolean {
    return binding?.kind === "case" && !binding.factory && (!(binding.structural === true || binding.playwright === true) || call.arguments.slice(1).some((argument) => this.callback(argument, binding.playwright)));
  }

  support(specifier: string): Finder | Unresolved | undefined {
    if (this.depth >= 2) return { kind: "unresolved", reason: "relative import depth exceeds two" };
    const stem = posix.normalize(posix.join(posix.dirname(this.input.path), specifier));
    for (const path of [stem, stem.replace(/\.js$/u, ".ts"), `${stem}.mts`, `${stem}.ts`, `${stem}/index.mts`, `${stem}/index.ts`]) {
      if (this.modules.has(path)) return this.modules.get(path);
      const source = this.input.readFile(path);
      if (source === undefined) continue;
      this.modules.set(path, undefined);
      try {
        const finder = new Finder({ ...this.input, path, source }, this.depth + 1, this.modules);
        this.modules.set(path, finder);
        return finder;
      } catch {
        const failure: Unresolved = { kind: "unresolved", reason: `support parse failed: ${path}` };
        this.modules.set(path, failure);
        return failure;
      }
    }
    return undefined;
  }

  relativeExport(specifier: string, name: string): Binding | undefined {
    const support = this.support(specifier);
    return support instanceof Finder ? support.exported(name) : support;
  }

  imported(declaration: ts.ImportSpecifier | ts.ImportClause | ts.NamespaceImport): Binding | undefined {
    const clause = ts.isImportClause(declaration) ? declaration : declaration.parent && ts.isImportClause(declaration.parent) ? declaration.parent : declaration.parent.parent;
    if (clause.isTypeOnly || (ts.isImportSpecifier(declaration) && declaration.isTypeOnly)) return undefined;
    const statement = clause.parent;
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return undefined;
    const moduleName = statement.moduleSpecifier.text;
    const name = ts.isImportSpecifier(declaration) ? (declaration.propertyName ?? declaration.name).text : "default";
    const playwright = moduleName === "@playwright/test";
    if (runners.has(moduleName)) return ts.isNamespaceImport(declaration) ? { kind: "namespace", playwright } : name === "default" ? { kind: "case", playwright } : registrationKind(name, playwright);
    if (!moduleName.startsWith(".")) return undefined;
    // Journey cases need evidence even when the fixture implementation is unavailable.
    if (name === "test" && posix.normalize(posix.join(posix.dirname(this.input.path), moduleName)) === "packages/journeys/support/fixtures.mts") return { kind: "case", playwright: true };
    const support = this.support(moduleName);
    return support instanceof Finder ? ts.isNamespaceImport(declaration) ? { kind: "namespace", module: support } : support.exported(name) : support;
  }

  exportEntry(statement: ts.ExportDeclaration, entry: ts.ExportSpecifier): Binding | undefined {
    if (statement.isTypeOnly || entry.isTypeOnly) return undefined;
    if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
      const exportedName = (entry.propertyName ?? entry.name).text;
      const moduleName = statement.moduleSpecifier.text;
      const playwright = moduleName === "@playwright/test";
      return runners.has(moduleName) ? exportedName === "default" ? { kind: "case", playwright } : registrationKind(exportedName, playwright) : this.relativeExport(moduleName, exportedName);
    }
    return this.binding(entry.propertyName ?? entry.name);
  }

  isExportedFunction(statement: ts.Statement, name: string): statement is ts.FunctionDeclaration {
    if (!ts.isFunctionDeclaration(statement) || !statement.body || !statement.name) return false;
    return statement.name.text === name || name === "default" && !!ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword);
  }

  exported(name: string): Binding | undefined {
    for (const statement of this.file.statements) {
      if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        const entry = statement.exportClause.elements.find((element) => element.name.text === name);
        if (entry) return this.exportEntry(statement, entry);
      }
      if (!ts.canHaveModifiers(statement) || !ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
      if (this.isExportedFunction(statement, name)) return this.functionBinding(statement);
      if (ts.isVariableStatement(statement)) {
        const entry = statement.declarationList.declarations.find((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name);
        if (entry?.initializer) return this.binding(entry.initializer);
      }
    }
    return undefined;
  }

  functionBinding(node: FunctionNode): Binding | undefined {
    if (!this.wrappers.has(node)) {
      this.wrappers.set(node, undefined);
      const parameters = node.parameters.map((parameter) => this.symbol(parameter.name));
      const titles: (string | number)[] = [];
      const visit = (child: ts.Node): void => {
        if (ts.isFunctionDeclaration(child) || ts.isFunctionExpression(child) || ts.isArrowFunction(child)) return;
        if (ts.isCallExpression(child)) {
          const binding = this.binding(child.expression);
          const title = child.arguments[0];
          if (title && this.registration(child, binding)) {
            const index = parameters.indexOf(this.symbol(title));
            if (index >= 0 && parameters[index]) titles.push(index);
            else if (ts.isStringLiteralLike(title)) titles.push(this.identity(title));
          }
        }
        ts.forEachChild(child, visit);
      };
      if (node.body) visit(node.body);
      if (titles.length) this.wrappers.set(node, { kind: "wrapper", titles });
    }
    return this.wrappers.get(node);
  }

  callBinding(expression: ts.CallExpression): Binding | undefined {
    if (expression.expression.kind === ts.SyntaxKind.ImportKeyword && expression.arguments[0] && ts.isStringLiteral(expression.arguments[0])) {
      const moduleName = expression.arguments[0].text;
      if (moduleName.startsWith(".")) {
        const support = this.support(moduleName);
        if (support) return support instanceof Finder ? { kind: "namespace", module: support } : support;
      }
    }
    const callee = this.binding(expression.expression);
    return callee?.factory ? { ...callee, factory: false } : undefined;
  }

  propertyBinding(expression: ts.PropertyAccessExpression): Binding | undefined {
    const parent = this.binding(expression.expression);
    const name = expression.name.text;
    if (parent?.kind === "unresolved") return parent;
    if (parent?.kind === "namespace") return parent.module ? parent.module.exported(name) ?? { kind: "unresolved", reason: "unsupported relative module member" } : registrationKind(name, parent.playwright);
    if (parent && (parent.kind === "case" || parent.kind === "group")) {
      if (modifiers.has(name) || parent.playwright && name === "fixme") return parent;
      if (factories.has(name)) return { ...parent, factory: true };
      return registrationKind(name, parent.playwright);
    }
    if (name === "test" || name === "it") return { kind: "case", structural: true };
    return undefined;
  }

  declarationBinding(declaration: ts.Declaration): Binding | undefined {
    if (ts.isImportSpecifier(declaration) || ts.isImportClause(declaration) || ts.isNamespaceImport(declaration)) return this.imported(declaration);
    if (ts.isFunctionDeclaration(declaration) && declaration.body) return this.functionBinding(declaration);
    if (ts.isVariableDeclaration(declaration) && declaration.initializer) return this.binding(declaration.initializer);
    if (ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent) && ts.isVariableDeclaration(declaration.parent.parent) && declaration.parent.parent.initializer) {
      const namespace = this.binding(declaration.parent.parent.initializer);
      return namespace?.kind === "namespace" ? namespace.module?.exported((declaration.propertyName ?? declaration.name).getText()) : namespace?.kind === "unresolved" ? namespace : undefined;
    }
    return undefined;
  }

  identifierBinding(expression: ts.Identifier): Binding | undefined {
    const symbol = this.symbol(expression);
    if (!symbol || this.resolving.has(symbol)) return undefined;
    this.resolving.add(symbol);
    let result: Binding | undefined;
    for (const declaration of symbol.declarations ?? []) {
      result = this.declarationBinding(declaration);
      if (result) break;
    }
    this.resolving.delete(symbol);
    return result;
  }

  binding(expression: ts.Expression): Binding | undefined {
    expression = unwrap(expression);
    if (ts.isAwaitExpression(expression)) return this.binding(expression.expression);
    if (ts.isCallExpression(expression)) return this.callBinding(expression);
    if (ts.isTaggedTemplateExpression(expression)) {
      const callee = this.binding(expression.tag);
      return callee?.factory ? { ...callee, factory: false } : undefined;
    }
    if (ts.isPropertyAccessExpression(expression)) return this.propertyBinding(expression);
    if (ts.isFunctionExpression(expression) || ts.isArrowFunction(expression)) return this.functionBinding(expression);
    return ts.isIdentifier(expression) ? this.identifierBinding(expression) : undefined;
  }

  advisory(expression: ts.Expression): boolean {
    expression = unwrap(expression);
    if (!ts.isIdentifier(expression)) return false;
    return (this.symbol(expression)?.declarations ?? []).some((declaration) => {
      if (ts.isFunctionDeclaration(declaration) || ts.isVariableDeclaration(declaration)) return true;
      if (!ts.isImportSpecifier(declaration) && !ts.isImportClause(declaration)) return false;
      const clause = ts.isImportClause(declaration) ? declaration : declaration.parent.parent;
      return ts.isImportDeclaration(clause.parent) && ts.isStringLiteral(clause.parent.moduleSpecifier) && clause.parent.moduleSpecifier.text.startsWith(".");
    });
  }

  referenceNotes(node: ts.Node, covered: { start: number; end: number }[], notes: Note[]): void {
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
    if (covered.some((range) => node.getStart(this.file) >= range.start && node.end <= range.end)) return;
    if (runnerModuleReference(node)) {
      notes.push({ line: this.line(node), text: `Unresolved test reference: ${normalizeCaseName(node.getText(this.file))}` });
      return;
    }
    const binding = ts.isExpression(node) && !ts.isArrowFunction(node) && !ts.isFunctionExpression(node) ? this.binding(node) : undefined;
    if (binding?.kind === "group" || binding?.kind === "namespace" || binding?.factory) return;
    if (binding && !binding.structural) {
      const declaration = ts.isIdentifier(node) && "name" in node.parent && node.parent.name === node;
      const hook = ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node && ["before", "after", "beforeEach", "afterEach", "mock"].includes(node.parent.name.text);
      if (!declaration && !hook) {
        const reference = ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node ? node.parent : node;
        notes.push({ line: this.line(reference), text: `Unresolved test reference: ${normalizeCaseName(reference.getText(this.file))}${binding.reason ? ` (${binding.reason})` : ""}` });
        return;
      }
    }
    ts.forEachChild(node, (child) => { this.referenceNotes(child, covered, notes); });
  }

  wrapperCases(call: ts.CallExpression, titles: (string | number)[], cases: Finding[]): void {
    for (const title of titles) {
      const argument = typeof title === "number" ? call.arguments[title] : undefined;
      if (typeof title === "string" || argument) cases.push({ identity: typeof title === "string" ? title : this.identity(argument!), line: this.line(call) });
    }
  }

  unprovenWrapper(call: ts.CallExpression, title: ts.Expression, binding: Binding | undefined): boolean {
    return !binding && this.advisory(call.expression) && (ts.isStringLiteralLike(title) || ts.isTemplateExpression(title)) && !!call.arguments.at(-1) && (ts.isArrowFunction(call.arguments.at(-1)!) || ts.isFunctionExpression(call.arguments.at(-1)!));
  }

  scanCall(call: ts.CallExpression, covered: { start: number; end: number }[], cases: Finding[], notes: Note[]): void {
    const binding = this.binding(call.expression);
    if (binding?.kind === "group" || binding?.factory || binding?.playwright && !this.registration(call, binding)) covered.push({ start: call.expression.getStart(this.file), end: call.expression.end });
    if (binding?.kind === "unresolved") {
      notes.push({ line: this.line(call), text: `Unresolved test reference: ${normalizeCaseName(call.expression.getText(this.file))} (${binding.reason})` });
      covered.push({ start: call.expression.getStart(this.file), end: call.expression.end });
      return;
    }
    if (binding?.titles) {
      covered.push({ start: call.expression.getStart(this.file), end: call.expression.end });
      this.wrapperCases(call, binding.titles, cases);
      return;
    }
    const title = call.arguments[0];
    if (!title || binding?.factory || binding?.kind === "group" || binding?.kind === "namespace") return;
    if (this.registration(call, binding)) { cases.push({ identity: this.identity(title), line: this.line(call) }); covered.push({ start: call.expression.getStart(this.file), end: call.expression.end }); }
    else if (this.unprovenWrapper(call, title, binding)) notes.push({ line: this.line(call), text: `Unproven test wrapper: ${normalizeCaseName(call.expression.getText(this.file))}(${this.identity(title)})` });
  }

  scan(): { cases: Finding[]; notes: Note[] } {
    const calls: ts.CallExpression[] = [];
    const collect = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) || (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) && ts.isVariableDeclaration(node.parent)) this.functionBinding(node);
      if (ts.isCallExpression(node)) calls.push(node);
      ts.forEachChild(node, collect);
    };
    collect(this.file);
    const covered: { start: number; end: number }[] = [];
    const cases: Finding[] = [];
    const notes: Note[] = [];
    for (const call of calls) this.scanCall(call, covered, cases, notes);
    this.referenceNotes(this.file, covered, notes);
    return { cases, notes };
  }
}

export function findTestCases(input: Input): { cases: Finding[]; notes: Note[] } {
  const started = process.hrtime.bigint();
  const result = new Finder(input, 0, new Map()).scan();
  for (const note of result.notes) recordGuardCatch({ guard: "test-cases", file: input.path, line: note.line, shape: note.text.startsWith("Unresolved") ? "unresolved-reference" : "unproven-wrapper" }, started);
  return result;
}
if (isMainModule(process.argv[1], import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2] !== "--scan") throw new Error("Expected --scan");
  const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 16_777_216, windowsHide: true }).split("\0").filter(Boolean);
  if (files.length === 0) throw new Error("No tracked files for test reference scan");
  const tracked = new Set(files);
  for (const path of files.filter(isTestFile)) findTestCases({ path, source: readFileSync(path, "utf8"), readFile: target => tracked.has(target) ? readFileSync(target, "utf8") : undefined });
  completeGuardScan("references");
}
