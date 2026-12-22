#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";

import * as ts from "typescript";

export type NodeImportClosureFinding = {
  readonly importerPath: string;
  readonly line: number;
  readonly specifier: string;
  readonly reason: string;
};

type RuntimeModuleReference = {
  readonly moduleSpecifier: ts.StringLiteralLike;
};

type NodeModuleResolution =
  | { readonly kind: "missing"; readonly reason: string }
  | { readonly kind: "file"; readonly filePath: string };

function getScriptKind(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (filePath.endsWith(".js")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function hasRuntimeImportBinding(importDeclaration: ts.ImportDeclaration): boolean {
  const importClause = importDeclaration.importClause;
  if (importClause === undefined || importClause.isTypeOnly) return importClause === undefined;

  const namedBindings = importClause.namedBindings;
  if (namedBindings === undefined || ts.isNamespaceImport(namedBindings)) return true;
  return namedBindings.elements.some((importSpecifier) => !importSpecifier.isTypeOnly);
}

function hasRuntimeExportBinding(exportDeclaration: ts.ExportDeclaration): boolean {
  if (exportDeclaration.isTypeOnly) return false;

  const exportClause = exportDeclaration.exportClause;
  if (exportClause === undefined || ts.isNamespaceExport(exportClause)) return true;
  return exportClause.elements.some((exportSpecifier) => !exportSpecifier.isTypeOnly);
}

function collectRuntimeModuleReferences(sourceFile: ts.SourceFile): RuntimeModuleReference[] {
  const references: RuntimeModuleReference[] = [];

  function visit(syntaxNode: ts.Node): void {
    if (ts.isImportDeclaration(syntaxNode)) {
      if (hasRuntimeImportBinding(syntaxNode) && ts.isStringLiteralLike(syntaxNode.moduleSpecifier)) {
        references.push({ moduleSpecifier: syntaxNode.moduleSpecifier });
      }
    } else if (ts.isExportDeclaration(syntaxNode)) {
      const moduleSpecifier = syntaxNode.moduleSpecifier;
      if (
        hasRuntimeExportBinding(syntaxNode) &&
        moduleSpecifier !== undefined &&
        ts.isStringLiteralLike(moduleSpecifier)
      ) {
        references.push({ moduleSpecifier });
      }
    } else if (ts.isImportEqualsDeclaration(syntaxNode)) {
      const moduleReference = syntaxNode.moduleReference;
      if (
        ts.isExternalModuleReference(moduleReference) &&
        ts.isStringLiteralLike(moduleReference.expression)
      ) {
        references.push({ moduleSpecifier: moduleReference.expression });
      }
    } else if (
      ts.isCallExpression(syntaxNode) &&
      syntaxNode.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const importArgument = syntaxNode.arguments[0];
      if (importArgument !== undefined && ts.isStringLiteralLike(importArgument)) {
        references.push({ moduleSpecifier: importArgument });
      }
    }

    ts.forEachChild(syntaxNode, visit);
  }

  visit(sourceFile);
  return references;
}

function resolveNodeModule(importerPath: string, specifier: string): NodeModuleResolution {
  const extension = extname(specifier);
  if (extension === "") {
    return {
      kind: "missing",
      reason: "Node does not resolve extensionless relative imports",
    };
  }

  const targetPath = resolve(importerPath, "..", specifier);
  if (!existsSync(targetPath) || !statSync(targetPath).isFile()) {
    return {
      kind: "missing",
      reason: `Node cannot resolve the ${extension} relative import to a file`,
    };
  }

  return { kind: "file", filePath: targetPath };
}

const FOLLOWED_PACKAGE = { name: "@cairn/chat-view", directory: "packages/chat-view" };

// Node tests load this package's source through its exports map, so its subpaths belong to the closure.
function resolvePackageSubpath(repositoryRoot: string, specifier: string): NodeModuleResolution {
  const packageRoot = resolve(repositoryRoot, FOLLOWED_PACKAGE.directory);
  const manifest = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8")) as { exports?: Record<string, string> };
  const target = manifest.exports?.[`.${specifier.slice(FOLLOWED_PACKAGE.name.length)}`];
  if (target === undefined) return { kind: "missing", reason: "The package exports no such subpath" };
  const targetPath = resolve(packageRoot, target);
  if (!existsSync(targetPath) || !statSync(targetPath).isFile()) return { kind: "missing", reason: "The exported file does not exist" };
  return { kind: "file", filePath: targetPath };
}

function addFinding(
  findings: NodeImportClosureFinding[],
  importerPath: string,
  sourceFile: ts.SourceFile,
  moduleSpecifier: ts.StringLiteralLike,
  reason: string,
): void {
  const sourceLocation = sourceFile.getLineAndCharacterOfPosition(
    moduleSpecifier.getStart(sourceFile),
  );
  findings.push({
    importerPath,
    line: sourceLocation.line + 1,
    specifier: moduleSpecifier.text,
    reason,
  });
}

function inspectNodeModule(
  repositoryRoot: string,
  importerPath: string,
  moduleQueue: string[],
  findings: NodeImportClosureFinding[],
): void {
  const sourceText = readFileSync(importerPath, "utf8");
  const sourceFile = ts.createSourceFile(
    importerPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(importerPath),
  );
  for (const reference of collectRuntimeModuleReferences(sourceFile)) {
    const specifier = reference.moduleSpecifier.text;
    const followed = specifier.startsWith(`${FOLLOWED_PACKAGE.name}/`);
    if (!followed && !specifier.startsWith("./") && !specifier.startsWith("../")) {
      continue;
    }
    const resolution = followed ? resolvePackageSubpath(repositoryRoot, specifier) : resolveNodeModule(importerPath, specifier);
    if (resolution.kind === "missing") {
      addFinding(findings, importerPath, sourceFile, reference.moduleSpecifier, resolution.reason);
      continue;
    }
    if (resolution.filePath.endsWith(".tsx")) {
      addFinding(
        findings,
        importerPath,
        sourceFile,
        reference.moduleSpecifier,
        "Node cannot load .tsx files in a node-run import closure",
      );
      continue;
    }
    if (
      resolution.filePath.endsWith(".js")
      || resolution.filePath.endsWith(".ts")
      || resolution.filePath.endsWith(".mts")
    ) {
      moduleQueue.push(resolution.filePath);
    }
  }
}

export function inspectNodeTestEntry(
  entryPath: string,
  repositoryRoot: string,
): NodeImportClosureFinding[] {
  const findings: NodeImportClosureFinding[] = [];
  const moduleQueue = [resolve(entryPath)];
  const absoluteRepositoryRoot = resolve(repositoryRoot);
  const visitedModulePaths = new Set<string>();
  let nextQueueIndex = 0;

  while (nextQueueIndex < moduleQueue.length) {
    const importerPath = moduleQueue[nextQueueIndex];
    nextQueueIndex += 1;
    if (importerPath === undefined || visitedModulePaths.has(importerPath)) continue;
    visitedModulePaths.add(importerPath);

    const relativeImporterPath = relative(absoluteRepositoryRoot, importerPath);
    if (relativeImporterPath.startsWith("..") || isAbsolute(relativeImporterPath)) {
      continue;
    }
    if (!existsSync(importerPath) || !statSync(importerPath).isFile()) continue;

    inspectNodeModule(absoluteRepositoryRoot, importerPath, moduleQueue, findings);
  }

  return findings.map((finding) => ({
    ...finding,
    importerPath: relative(absoluteRepositoryRoot, finding.importerPath),
  }));
}
