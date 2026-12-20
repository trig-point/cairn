#!/usr/bin/env node
import { cpSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { bootstrapName } from "./archive-names.mts";

function runtimeImports(path: string): string[] {
  const compiled = ts.transpileModule(readFileSync(path, "utf8"), {
    fileName: path, reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, verbatimModuleSyntax: true },
  });
  const errors = compiled.diagnostics?.filter(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error) ?? [];
  if (errors.length > 0) throw new Error(`Cannot parse bootstrap source ${path}: ${ts.flattenDiagnosticMessageText(errors[0]!.messageText, " ")}`);
  const source = ts.createSourceFile(path, compiled.outputText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const imports: string[] = [];
  function visit(node: ts.Node): void {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined) {
      if (!ts.isStringLiteralLike(node.moduleSpecifier)) throw new Error(`Nonliteral bootstrap import: ${path}`);
      imports.push(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const argument = node.arguments[0];
      if (argument === undefined || !ts.isStringLiteralLike(argument)) throw new Error(`Nonliteral bootstrap import: ${path}`);
      imports.push(argument.text);
    }
    if (ts.isIdentifier(node) && ["require", "createRequire"].includes(node.text)) throw new Error(`Unsupported bootstrap loader ${node.text}: ${path}`);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return imports;
}

/** Only runtime imports become public source files; a new external dependency must be resolved before publishing. */
export function bootstrapFiles(checkout: string): string[] {
  const root = realpathSync(checkout);
  const pending = ["scripts/bootstrap-tools.mts"];
  const files = new Set<string>();
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (files.has(file)) continue;
    if (!/^(?:scripts\/[^/]+\.mts|packages\/[^/]+\/src\/(?:[^/]+\/)*[^/]+\.ts)$/u.test(file) || /(?:^|\/)\.{1,2}(?:\/|$)|\.(?:test|spec)\./u.test(file)) {
      throw new Error(`Bootstrap import is outside publishable source: ${file}`);
    }
    const path = join(root, file);
    if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw new Error(`Bootstrap source is not a regular file: ${file}`);
    files.add(file);
    for (const specifier of runtimeImports(path)) {
      if (isBuiltin(specifier)) continue;
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) throw new Error(`External bootstrap import ${specifier}: ${file}`);
      pending.push(relative(root, resolve(dirname(path), specifier)).split(sep).join("/"));
    }
  }
  return [...files, "install.sh", "install.ps1", "install.cmd", "scripts/bootstrap-copy-files.txt", "scripts/bootstrap-source-commit.txt", "scripts/bootstrap-downloads-url.txt"].sort();
}

export function stageBootstrap(checkout: string, commit: string, out: string, downloads: string): { stage: string; files: string[] } {
  const url = new URL(downloads);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") throw new Error("Bootstrap downloads require an https URL");
  const root = realpathSync(checkout);
  const stage = join(out, bootstrapName(commit).replace(/\.tar\.gz$/u, ""));
  const files = bootstrapFiles(root);
  rmSync(stage, { recursive: true, force: true });
  for (const file of files) {
    const target = join(stage, file);
    mkdirSync(dirname(target), { recursive: true });
    if (file === "scripts/bootstrap-copy-files.txt") writeFileSync(target, `${files.filter(entry => entry.startsWith("packages/") || entry.startsWith("scripts/") && entry !== file).join("\n")}\n`);
    else if (file === "scripts/bootstrap-source-commit.txt") writeFileSync(target, `${commit}\n`);
    else if (file === "scripts/bootstrap-downloads-url.txt") writeFileSync(target, `${downloads}\n`);
    else {
      const source = join(root, file);
      if (!lstatSync(source).isFile() || realpathSync(source) !== resolve(source)) throw new Error(`Bootstrap source is not a regular file: ${file}`);
      cpSync(source, target);
    }
  }
  return { stage, files };
}
