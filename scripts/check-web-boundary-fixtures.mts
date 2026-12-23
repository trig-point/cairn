#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire, builtinModules } from "node:module";
import { dirname, join, relative, resolve, sep, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint, type Linter } from "eslint";
import * as ts from "typescript";
import { findRawColorLiterals, collectSourceFiles, browserSourceRoots } from "../apps/web/test/support/raw-color-scan.mts";
import { cruise } from "dependency-cruiser";
import type { IConfiguration, ICruiseResult } from "dependency-cruiser";

type BoundaryInventory = { browserSourceRoots: string[]; nodeBuiltins: string[]; nodeGlobals: string[]; serverAuthorityPackages: string[]; serverAuthoritySourcePaths: string[] };
type DependencyProof = { fixturePath: string; ruleName: string; expectedRuleHits?: number; configPath?: string; materializeOutsideApp?: boolean; materializeInPackageSource?: string; materializeContractRoot?: boolean; contractRootDependencyFixture?: string; materializeFeature?: boolean; featureCompanionFixtures?: (string | { from: string; name: string })[]; materializedFileName?: string; proveRuleRemoval?: boolean };
type EslintProof = { fixturePath: string; ruleId: string; expectedRuleHits?: number; requiredMessageFragments?: string[]; proveRuleRemoval?: boolean };
const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const fixtureRoot = join(repositoryRoot, "apps/web/src/__boundary_fixtures__");
const mcpFixtureRoot = join(repositoryRoot, "scripts/__boundary_fixtures__/mcp");
const chatViewFixtureRoot = join(repositoryRoot, "scripts/__boundary_fixtures__/chat-view");
const inventoryPath = join(repositoryRoot, "scripts/web-boundary-inventory.json");
const require = createRequire(import.meta.url);
process.env.CAIRN_INCLUDE_WEB_BOUNDARY_FIXTURES = "1";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readStringList(value: unknown, fieldName: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((item) => typeof item === "string" && item.length > 0)
  ) {
    throw new Error(`${fieldName} inventory must be a non-empty string array`);
  }
  const stringValues = value as string[];
  if (new Set(stringValues).size !== stringValues.length) {
    throw new Error(`${fieldName} inventory contains duplicate members`);
  }
  return stringValues;
}

function readBoundaryInventory(rawInventory: string): BoundaryInventory {
  const parsedInventory: unknown = JSON.parse(rawInventory) as unknown;
  if (!isRecord(parsedInventory)) {
    throw new Error("web boundary inventory must be an object");
  }
  return {
    browserSourceRoots: readStringList(parsedInventory.browserSourceRoots, "browserSourceRoots"),
    nodeBuiltins: readStringList(parsedInventory.nodeBuiltins, "nodeBuiltins"),
    nodeGlobals: readStringList(parsedInventory.nodeGlobals, "nodeGlobals"),
    serverAuthorityPackages: readStringList(
      parsedInventory.serverAuthorityPackages,
      "serverAuthorityPackages",
    ),
    serverAuthoritySourcePaths: readStringList(
      parsedInventory.serverAuthoritySourcePaths,
      "serverAuthoritySourcePaths",
    ),
  };
}

function extractSideEffectImports(rawSource: string): string[] {
  const source = ts.createSourceFile("fixture.ts", rawSource, ts.ScriptTarget.Latest, true);
  return source.statements.flatMap(statement => (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier) ? [statement.moduleSpecifier.text] : []);
}

function extractGlobalFixtureMembers(rawSource: string): string[] {
  const source = ts.createSourceFile("fixture.ts", rawSource, ts.ScriptTarget.Latest, true);
  const members: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "boundaryFixtureNodeGlobals" && node.initializer !== undefined && ts.isObjectLiteralExpression(node.initializer)) {
      members.push(...node.initializer.properties.map(property => property.name?.getText(source) ?? ""));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(members.length > 0, "Node global fixture has no members");
  return members;
}

function extractImportedSourceRoots(
  rawSource: string,
  sourcePaths: string[],
): string[] {
  return extractSideEffectImports(rawSource).map((importedModule) => {
    const importedPath = relative(repositoryRoot, resolve(fixtureRoot, importedModule))
      .split(sep)
      .join("/");
    const sourcePath = sourcePaths.find(
      (candidatePath) =>
        importedPath === candidatePath || importedPath.startsWith(`${candidatePath}/`),
    );
    if (sourcePath === undefined) {
      throw new Error(`relative server authority fixture resolves outside inventory: ${importedPath}`);
    }
    return sourcePath;
  });
}

function assertExactMembers(
  matrixName: string,
  expectedMembers: string[],
  actualMembers: string[],
): void {
  const expectedMemberSet = new Set(expectedMembers);
  const actualMemberSet = new Set(actualMembers);
  const missingMembers = expectedMembers.filter((member) => !actualMemberSet.has(member));
  const unexpectedMembers = actualMembers.filter((member) => !expectedMemberSet.has(member));
  const hasDuplicateActualMembers = actualMemberSet.size !== actualMembers.length;
  if (missingMembers.length > 0 || unexpectedMembers.length > 0 || hasDuplicateActualMembers) {
    const missingText = missingMembers.length > 0 ? missingMembers.join(",") : "none";
    const unexpectedText = unexpectedMembers.length > 0 ? unexpectedMembers.join(",") : "none";
    const duplicateText = hasDuplicateActualMembers ? " duplicate members present" : "";
    throw new Error(
      `${matrixName} inventory mismatch: missing=${missingText} unexpected=${unexpectedText}${duplicateText}`,
    );
  }
}

function assertBoundaryInventoryMatrices(boundaryInventory: BoundaryInventory): void {
  const prefixedBuiltinFixture = readFileSync(join(fixtureRoot, "node-builtins.ts"), "utf8");
  const bareBuiltinFixture = readFileSync(join(fixtureRoot, "node-builtins-bare.ts"), "utf8");
  const globalFixture = readFileSync(join(fixtureRoot, "node-globals.ts"), "utf8");
  const serverAuthorityFixture = readFileSync(
    join(fixtureRoot, "sidecar-import.ts"),
    "utf8",
  );
  const relativeServerAuthorityFixture = readFileSync(
    join(fixtureRoot, "sidecar-relative-import.ts"),
    "utf8",
  );
  assertExactMembers(
    "prefixed Node builtin",
    boundaryInventory.nodeBuiltins.map((builtinName) => `node:${builtinName}`),
    extractSideEffectImports(prefixedBuiltinFixture),
  );
  assertExactMembers(
    "bare Node builtin",
    boundaryInventory.nodeBuiltins,
    extractSideEffectImports(bareBuiltinFixture),
  );
  assertExactMembers(
    "Node global",
    boundaryInventory.nodeGlobals,
    extractGlobalFixtureMembers(globalFixture),
  );
  assertExactMembers(
    "server authority package",
    boundaryInventory.serverAuthorityPackages,
    extractSideEffectImports(serverAuthorityFixture),
  );
  assertExactMembers(
    "server authority source path",
    boundaryInventory.serverAuthoritySourcePaths,
    extractImportedSourceRoots(
      relativeServerAuthorityFixture,
      boundaryInventory.serverAuthoritySourcePaths,
    ),
  );
}

function dependencyProofs(boundaryInventory: BoundaryInventory): DependencyProof[] {
  return [
    {
      fixturePath: join(fixtureRoot, "server-packages.ts"),
      ruleName: "no-web-server-packages",
      expectedRuleHits: 2,
    },
    {
      fixturePath: join(fixtureRoot, "contract-config-import.ts"),
      ruleName: "no-web-contract-config-imports",
      expectedRuleHits: 1,
    },
    { fixturePath: join(fixtureRoot, "tracked-work-samples-import.ts"), ruleName: "no-tracked-work-samples-in-source", expectedRuleHits: 2, proveRuleRemoval: true },
    { fixturePath: join(fixtureRoot, "tracked-work-samples-via-story.ts"), ruleName: "no-tracked-work-samples-in-source", expectedRuleHits: 2, proveRuleRemoval: true, materializeFeature: true, featureCompanionFixtures: [{ from: join(fixtureRoot, "tracked-work-samples-import.ts"), name: "tracked-work-samples.stories.tsx" }] },
    {
      fixturePath: join(fixtureRoot, "sidecar-import.ts"),
      ruleName: "no-web-sidecar-imports",
      expectedRuleHits: 2,
    },
    {
      fixturePath: join(fixtureRoot, "sidecar-relative-import.ts"),
      ruleName: "no-web-sidecar-imports",
      expectedRuleHits: 2,
    },
    {
      fixturePath: join(fixtureRoot, "cross-package-source-import.ts"),
      ruleName: "no-cross-package-source-imports",
      expectedRuleHits: 1,
    },
    {
      fixturePath: join(fixtureRoot, "cross-package-source-import.test.mts"),
      ruleName: "no-cross-package-source-imports",
      expectedRuleHits: 1,
      configPath: ".dependency-cruiser.cross-package.cjs",
    },
    {
      fixturePath: join(
        fixtureRoot,
        "packages/cross-package-source-import.test.mts",
      ),
      ruleName: "no-cross-package-source-imports",
      expectedRuleHits: 1,
      configPath: ".dependency-cruiser.cross-package.cjs",
      materializeOutsideApp: true,
    },
    {
      fixturePath: join(mcpFixtureRoot, "sidecar-import.ts"),
      ruleName: "no-mcp-sidecar-imports",
      expectedRuleHits: 1,
      materializeInPackageSource: "packages/mcp/src",
      proveRuleRemoval: true,
    },
    {
      fixturePath: join(mcpFixtureRoot, "sidecar-relative-import.ts"),
      ruleName: "no-mcp-sidecar-imports",
      expectedRuleHits: 1,
      materializeInPackageSource: "packages/mcp/src",
    },
    {
      fixturePath: join(mcpFixtureRoot, "knowledge-store-import.ts"),
      ruleName: "no-mcp-knowledge-store-imports",
      expectedRuleHits: 1,
      materializeInPackageSource: "packages/mcp/src",
      proveRuleRemoval: true,
    },
    {
      fixturePath: join(fixtureRoot, "node-builtins.ts"),
      ruleName: "no-browser-node-builtins",
      expectedRuleHits: boundaryInventory.nodeBuiltins.length,
    },
    {
      fixturePath: join(fixtureRoot, "node-builtins-bare.ts"),
      ruleName: "no-browser-node-builtins",
      expectedRuleHits: boundaryInventory.nodeBuiltins.length,
    },
    {
      fixturePath: join(fixtureRoot, "terminal-transport/query-import.ts"),
      ruleName: "no-terminal-state-libraries",
      expectedRuleHits: 1,
    },
    {
      fixturePath: join(fixtureRoot, "zod-import.ts"),
      ruleName: "no-web-zod-imports",
      expectedRuleHits: 1,
    },
    {
      fixturePath: join(fixtureRoot, "packages/route-tree-leak.ts"),
      ruleName: "no-shared-route-tree-imports",
      expectedRuleHits: 1,
      materializeOutsideApp: true,
    },
    {
      fixturePath: join(fixtureRoot, "feature-sibling-internal-import.ts"),
      ruleName: "no-cross-feature-source-imports",
      expectedRuleHits: 1,
      materializeFeature: true,
      proveRuleRemoval: true,
    },
    {
      fixturePath: join(repositoryRoot, "scripts/__boundary_fixtures__/contract-root/index.ts"),
      ruleName: "no-contract-root-node-imports",
      expectedRuleHits: 1,
      materializeContractRoot: true,
    },
    {
      fixturePath: join(
        repositoryRoot,
        "scripts/__boundary_fixtures__/contract-root/index-node-os.ts",
      ),
      ruleName: "no-contract-root-node-imports",
      expectedRuleHits: 1,
      materializeContractRoot: true,
      contractRootDependencyFixture: "transitive-node-os.ts",
    },
    { fixturePath: join(repositoryRoot, "scripts/__boundary_fixtures__/contract-root/index-node-sqlite.ts"), ruleName: "no-contract-root-node-imports", expectedRuleHits: 1, materializeContractRoot: true, contractRootDependencyFixture: "transitive-node-sqlite.ts" },
  ];
}

function chatViewDependencyProofs(boundaryInventory: BoundaryInventory): DependencyProof[] {
  const inPackage = (fixturePath: string, ruleName: string, expectedRuleHits: number): DependencyProof =>
    ({ fixturePath, ruleName, expectedRuleHits, materializeInPackageSource: "packages/chat-view/src", proveRuleRemoval: true });
  return [
    inPackage(join(chatViewFixtureRoot, "app-import.ts"), "chat-view-imports", 1),
    inPackage(join(chatViewFixtureRoot, "alias-import.ts"), "chat-view-imports", 2),
    // Rule removal is left out: without this rule, the shared cross-package rules still allow an import by name.
    { fixturePath: join(chatViewFixtureRoot, "outside-importer.ts"), ruleName: "chat-view-importers", materializeInPackageSource: "packages/mcp/src" },
    // A package test file is outside the base cruise, so the cross-package run has to hold the rule.
    { ...inPackage(join(chatViewFixtureRoot, "app-import.ts"), "chat-view-imports", 1), materializeInPackageSource: "packages/chat-view/test", materializedFileName: "app-import.test.mts", configPath: ".dependency-cruiser.cross-package.cjs", proveRuleRemoval: false },
    inPackage(join(fixtureRoot, "server-packages.ts"), "no-web-server-packages", 2),
    inPackage(join(fixtureRoot, "contract-config-import.ts"), "no-web-contract-config-imports", 1),
    inPackage(join(fixtureRoot, "sidecar-import.ts"), "no-web-sidecar-imports", 2),
    inPackage(join(fixtureRoot, "node-builtins.ts"), "no-browser-node-builtins", boundaryInventory.nodeBuiltins.length),
  ];
}

function eslintProofs(boundaryInventory: BoundaryInventory): EslintProof[] {
  return [
    {
      fixturePath: join(fixtureRoot, "server-packages.ts"),
      ruleId: "no-restricted-imports",
      expectedRuleHits: 2,
      requiredMessageFragments: ["'@tanstack/react-start/client'"],
    },
    {
      fixturePath: join(fixtureRoot, "contract-config-import.ts"),
      ruleId: "no-restricted-imports",
      expectedRuleHits: 1,
      requiredMessageFragments: ["'@cairn/contract/config'"],
    },
    {
      fixturePath: join(fixtureRoot, "node-builtins.ts"),
      ruleId: "no-restricted-imports",
      expectedRuleHits: boundaryInventory.nodeBuiltins.length,
    },
    {
      fixturePath: join(fixtureRoot, "node-builtins-bare.ts"),
      ruleId: "no-restricted-imports",
      expectedRuleHits: boundaryInventory.nodeBuiltins.length,
    },
    {
      fixturePath: join(fixtureRoot, "node-globals.ts"),
      ruleId: "no-restricted-globals",
      expectedRuleHits: boundaryInventory.nodeGlobals.length,
    },
    {
      fixturePath: join(fixtureRoot, "process-env.ts"),
      ruleId: "no-restricted-globals",
      expectedRuleHits: 1,
    },
    {
      fixturePath: join(fixtureRoot, "feature-barrel-export-star.ts"),
      ruleId: "no-restricted-syntax",
      expectedRuleHits: 1,
      requiredMessageFragments: ["feature barrels must use explicit exports"],
      proveRuleRemoval: true,
    },
  ];
}

type MaterializedDependencyFixture = { fixturePath: string; workingDirectory: string; cleanupPath?: string };

function materializeDependencyFixture(
  proof: DependencyProof,
  proofDirectory: string,
): MaterializedDependencyFixture {
  if (proof.materializeFeature) {
    const featureDirectory = mkdtempSync(
      join(repositoryRoot, "apps/web/src/features/.cairn-web-boundary-proof-"),
    );
    const materializedFileName = proof.materializedFileName ?? basename(proof.fixturePath);
    try {
      copyFileSync(proof.fixturePath, join(featureDirectory, materializedFileName));
      for (const companion of proof.featureCompanionFixtures ?? []) {
        const { from, name } = typeof companion === "string" ? { from: companion, name: basename(companion) } : companion;
        copyFileSync(from, join(featureDirectory, name));
      }
      return {
        fixturePath: relative(repositoryRoot, join(featureDirectory, materializedFileName)),
        workingDirectory: repositoryRoot,
        cleanupPath: featureDirectory,
      };
    } catch (error) {
      rmSync(featureDirectory, { force: true, recursive: true });
      throw error;
    }
  }
  if (proof.materializeContractRoot) {
    const contractSourceDirectory = join(proofDirectory, "packages/contract/src");
    mkdirSync(contractSourceDirectory, { recursive: true });
    copyFileSync(proof.fixturePath, join(contractSourceDirectory, "index.ts"));
    const dependencyFixture = proof.contractRootDependencyFixture ?? "transitive-node-util.ts";
    copyFileSync(
      join(dirname(proof.fixturePath), dependencyFixture),
      join(contractSourceDirectory, dependencyFixture),
    );
    return {
      fixturePath: "packages/contract/src/index.ts",
      workingDirectory: proofDirectory,
    };
  }
  if (proof.materializeInPackageSource !== undefined) {
    const packageFileName = proof.materializedFileName ?? basename(proof.fixturePath);
    const packageProofDirectory = mkdtempSync(
      join(repositoryRoot, proof.materializeInPackageSource, ".cairn-package-boundary-proof-"),
    );
    try {
      copyFileSync(proof.fixturePath, join(packageProofDirectory, packageFileName));
      return {
        fixturePath: relative(repositoryRoot, join(packageProofDirectory, packageFileName)),
        workingDirectory: repositoryRoot,
        cleanupPath: packageProofDirectory,
      };
    } catch (error) {
      rmSync(packageProofDirectory, { force: true, recursive: true });
      throw error;
    }
  }
  if (!proof.materializeOutsideApp) {
    return { fixturePath: proof.fixturePath, workingDirectory: repositoryRoot };
  }
  const materializedPackageRoot = mkdtempSync(
    join(repositoryRoot, "packages", ".cairn-web-boundary-proof-"),
  );
  const materializedPackageDirectory = join(materializedPackageRoot, "test");
  try {
    mkdirSync(materializedPackageDirectory);
    copyFileSync(
      proof.fixturePath,
      join(materializedPackageDirectory, basename(proof.fixturePath)),
    );
    // The route-tree fixture needs a resolvable generated file beside its import.
    copyFileSync(
      join(dirname(proof.fixturePath), "routeTree.gen.ts"),
      join(materializedPackageDirectory, "routeTree.gen.ts"),
    );
    return {
      fixturePath: join(materializedPackageDirectory, basename(proof.fixturePath)),
      workingDirectory: repositoryRoot,
      cleanupPath: materializedPackageRoot,
    };
  } catch (error) {
    rmSync(materializedPackageRoot, { force: true, recursive: true });
    throw error;
  }
}

async function dependencyFindings(proof: DependencyProof, rules: IConfiguration): Promise<ICruiseResult> {
  const proofDirectory = mkdtempSync(join(tmpdir(), "cairn-web-boundary-proof-"));
  const previousDirectory = process.cwd();
  let fixture: MaterializedDependencyFixture | undefined;
  try {
    fixture = materializeDependencyFixture(proof, proofDirectory);
    process.chdir(fixture.workingDirectory);
    const source = relative(fixture.workingDirectory, fixture.fixturePath.startsWith("/") ? fixture.fixturePath : resolve(fixture.workingDirectory, fixture.fixturePath)).split(sep).join("/");
    const { default: extractTSConfig } = await import("dependency-cruiser/config-utl/extract-ts-config");
    const tsConfig = extractTSConfig(join(repositoryRoot, "tsconfig.depcruise.json"));
    const result = await cruise([source], { ...rules.options, ruleSet: rules, validate: true, outputType: "json" }, {}, { tsConfig });
    assert.equal(typeof result.output, "string");
    const report = JSON.parse(result.output as string) as ICruiseResult;
    assert.ok(report.modules.some(module => module.source === source), `empty fixture graph: ${source}`);
    for (const violation of report.summary.violations.filter(violation => violation.rule.name === proof.ruleName)) assert.equal(violation.from, source, proof.fixturePath);
    return report;
  } finally {
    process.chdir(previousDirectory);
    if (fixture?.cleanupPath !== undefined) rmSync(fixture.cleanupPath, { recursive: true, force: true });
    rmSync(proofDirectory, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const config = require("../.dependency-cruiser.cjs") as IConfiguration;
  const inventory = readBoundaryInventory(readFileSync(inventoryPath, "utf8"));
  assertBoundaryInventoryMatrices(inventory);
  for (const name of ["feature-same-feature-import.ts", "feature-sibling-barrel-import.ts", "shared/router-import.ts", join(repositoryRoot, "packages/contract/src/fleet.ts")]) {
    const proof = { fixturePath: resolve(fixtureRoot, name), ruleName: "green", materializeFeature: name.startsWith("feature-"), featureCompanionFixtures: [join(fixtureRoot, "feature-local.ts")] };
    assert.deepEqual((await dependencyFindings(proof, config)).summary.violations.filter(violation => violation.rule.severity === "error"), [], name);
  }
  for (const proof of [...dependencyProofs(inventory), ...chatViewDependencyProofs(inventory)]) {
    const rules = proof.configPath === undefined ? config : (require(join(repositoryRoot, proof.configPath)) as IConfiguration);
    assert.equal((await dependencyFindings(proof, rules)).summary.violations.filter(violation => violation.rule.name === proof.ruleName && violation.rule.severity === "error").length, proof.expectedRuleHits ?? 1, proof.fixturePath);
    if (proof.proveRuleRemoval || proof.materializeContractRoot) {
      const remaining = (await dependencyFindings(proof, { ...rules, forbidden: rules.forbidden!.filter(rule => rule.name !== proof.ruleName) })).summary.violations;
      // A package fixture also trips the package's own import rule, so only the removed rule must fall silent there.
      const inChatView = proof.materializeInPackageSource === "packages/chat-view/src";
      assert.deepEqual(remaining.filter(violation => violation.rule.name === proof.ruleName || (!inChatView && violation.rule.severity === "error")), [], `rule removal: ${proof.fixturePath}`);
    }
    process.stdout.write(`depcruise rejected ${basename(proof.fixturePath)}: ${proof.ruleName}\n`);
  }
  const storyProof = { fixturePath: join(fixtureRoot, "tracked-work-samples-import.ts"), ruleName: "green", materializeFeature: true, materializedFileName: "tracked-work-samples.stories.tsx" };
  assert.deepEqual((await dependencyFindings(storyProof, config)).summary.violations.filter(violation => violation.rule.severity === "error"), [], "a story may import tracked work samples");
  const contractProof = { fixturePath: join(chatViewFixtureRoot, "contract-import.ts"), ruleName: "green", materializeInPackageSource: "packages/chat-view/src" };
  assert.deepEqual((await dependencyFindings(contractProof, config)).summary.violations.filter(violation => violation.rule.severity === "error"), [], "the package may import the contract root");
  const sqlite = dependencyProofs(inventory).find(proof => proof.contractRootDependencyFixture === "transitive-node-sqlite.ts")!;
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const oldPattern = `^(?:node:)?(?:${builtinModules.map(name => name.replace(/^node:/u, "")).map(escape).join("|")})(/|$)`;
  const oldRules: IConfiguration = { ...config, forbidden: config.forbidden!.map(rule => rule.name === sqlite.ruleName ? { ...rule, to: { path: oldPattern, reachable: true } } : rule) };
  assert.deepEqual((await dependencyFindings(sqlite, oldRules)).summary.violations.filter(violation => violation.rule.severity === "error"), [], "optional-prefix rule must demonstrate the sqlite gap");

  const eslint = new ESLint({ cwd: repositoryRoot });
  for (const proof of eslintProofs(inventory)) {
    const text = readFileSync(proof.fixturePath, "utf8");
    const results = await eslint.lintText(text, { filePath: proof.fixturePath });
    const messages = results.flatMap(result => result.messages).filter(message => message.ruleId === proof.ruleId && message.severity === 2);
    assert.equal(messages.length, proof.expectedRuleHits ?? 1, proof.fixturePath);
    for (const fragment of proof.requiredMessageFragments ?? []) assert.ok(messages.some(message => message.message.includes(fragment)), fragment);
    if (proof.proveRuleRemoval) {
      const configUrl = new URL("../eslint.config.mjs", import.meta.url).href;
      const loaded = (await import(configUrl) as { default: Linter.Config[] }).default;
      const disabled = new ESLint({ cwd: repositoryRoot, overrideConfigFile: true, overrideConfig: [...loaded, { rules: { [proof.ruleId]: "off" } }] });
      assert.deepEqual((await disabled.lintText(text, { filePath: proof.fixturePath })).flatMap(result => result.messages), [], `rule removal: ${proof.fixturePath}`);
    }
    process.stdout.write(`ESLint rejected ${basename(proof.fixturePath)}: ${proof.ruleId}\n`);
  }
  // Linted as a package source file that does not exist, so the package's own config blocks apply.
  for (const name of ["browser-globals.ts", "browser-globals.stories.tsx"]) {
    const chatViewLintPath = join(repositoryRoot, "packages/chat-view/src/__boundary_fixtures__", name);
    const chatViewMessages = (await eslint.lintText(readFileSync(join(chatViewFixtureRoot, "browser-globals.ts"), "utf8"), { filePath: chatViewLintPath })).flatMap(result => result.messages);
    assert.deepEqual(chatViewMessages.filter(message => message.severity === 2).map(message => message.ruleId ?? message.message).sort(), ["no-restricted-globals", "no-restricted-imports", "no-restricted-imports"], `package browser lint: ${name}`);
    process.stdout.write(`ESLint rejected chat-view/${name}\n`);
  }

  const greenPath = join(fixtureRoot, "feature-barrel-explicit-export.ts");
  assert.deepEqual((await eslint.lintText(readFileSync(greenPath, "utf8"), { filePath: greenPath })).flatMap(result => result.messages), []);
  const realPath = join(fixtureRoot, "server-packages.ts");
  assert.equal((await eslint.lintFiles([realPath])).flatMap(result => result.messages).filter(message => message.ruleId === "no-restricted-imports" && message.severity === 2).length, 2, "real ESLint config wiring");

  assertProcessRejected("apps/web", join(fixtureRoot, "process-env.ts"));
  assertProcessRejected("packages/chat-view", join(chatViewFixtureRoot, "process-env.ts"));
  await assertRawColorScan();
  process.stdout.write("web boundary fixtures passed\n");
}

function assertProcessRejected(packageDirectory: string, fixturePath: string): void {
  const browserConfig = ts.readConfigFile(join(repositoryRoot, packageDirectory, "tsconfig.json"), path => ts.sys.readFile(path));
  assert.equal(browserConfig.error, undefined);
  const parsed = ts.parseJsonConfigFileContent(browserConfig.config as object, ts.sys, join(repositoryRoot, packageDirectory));
  assert.deepEqual(parsed.errors, []);
  const virtualPath = join(repositoryRoot, packageDirectory, "src/boundary-process-env-proof.ts");
  const host = ts.createCompilerHost(parsed.options);
  const originalRead = host.readFile.bind(host);
  host.readFile = path => resolve(path) === virtualPath ? readFileSync(fixturePath, "utf8") : originalRead(path);
  const originalExists = host.fileExists.bind(host);
  host.fileExists = path => resolve(path) === virtualPath || originalExists(path);
  const program = ts.createProgram([...parsed.fileNames, virtualPath], parsed.options, host);
  assert.ok(program.getSemanticDiagnostics().some(diagnostic => diagnostic.file !== undefined && resolve(diagnostic.file.fileName) === virtualPath && ts.flattenDiagnosticMessageText(diagnostic.messageText, " ").includes("Cannot find name 'process'")), "browser typecheck accepted process.env");
}

async function assertRawColorScan(): Promise<void> {
  const rawFixture = join(fixtureRoot, "raw-color.ts");
  const collected = await collectSourceFiles(join(repositoryRoot, "apps/web/src"), true);
  assert.ok(collected.includes(rawFixture), "raw-color collection missed raw-color.ts");
  assert.deepEqual(findRawColorLiterals(readFileSync(rawFixture, "utf8")), ["#ff00aa"]);
  assert.deepEqual(findRawColorLiterals("const color = 'var(--color-x)';"), []);
  const packageRoot = browserSourceRoots.find(root => root.endsWith(join("chat-view", "src")));
  assert.ok(packageRoot !== undefined, "raw-color scan lost the Chat View package");
  const directory = mkdtempSync(join(packageRoot, ".cairn-raw-color-proof-"));
  try {
    const planted = join(directory, "raw-color.ts");
    copyFileSync(join(chatViewFixtureRoot, "raw-color.ts"), planted);
    assert.ok((await collectSourceFiles(packageRoot)).includes(planted), "raw-color collection missed the package");
    assert.deepEqual(findRawColorLiterals(readFileSync(planted, "utf8")), ["#ff00aa"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
