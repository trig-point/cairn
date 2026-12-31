#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";
import { isPair, isScalar, parseDocument, visit } from "yaml";
import { completeGuardScan, recordGuardCatch } from "./guard-catches.mts";
import { checkCiKeels, type KeelCheckIO } from "./ci-keel-check.mts";
import { isMainModule } from "./main-module.mts";
import { FINDINGS_EXIT, READ_PREFIX } from "./push-checks.mts";
export type ConfigGuardClass = "home path" | "hostname" | "key material" | "owner identity" | "personal home join";
type AllowlistedGuardClass = "home path" | "hostname";
export type ConfigGuardHit = Readonly<{ className: ConfigGuardClass; line: number; column: number; excerpt: string; }>;
type LiteralNodeContext = Readonly<{ text: string; textStartOffset: number; startsAtValue: boolean; ownerName?: string | undefined; }>;
type LiteralMatchContext = LiteralNodeContext & Readonly<{ matchOffset: number; }>;
type StringScanMode = "raw" | "shell" | "yaml-plain";
type LineMatch = Readonly<{ line: number; lineText: string; start: number; sourceOffset: number; column: number; value: string; literalContext?: LiteralMatchContext; disableCodeExemption?: boolean; yamlContext?: Readonly<{text: string; matchOffset: number; ownerName?: string | undefined; quoted: boolean; mode: StringScanMode}>; }>;
export type ConfigGuardParseRefusal = Readonly<{ path: string; line: number; message: string; }>;
type ConfigGuardFinding = ConfigGuardHit & Readonly<{ path: string; detectedValue: string; lineHash: string; }>;
type DetectorHit = ConfigGuardHit & Readonly<{ detectedValue: string; }>;
type AllowlistRule = Readonly<{ className: AllowlistedGuardClass; values: readonly string[]; reason: string; }>;
type AllowlistRules = readonly AllowlistRule[];
export type ConfigGuardSource = Readonly<{ path: string; sourceText: string; }>;
export type ConfigGuardScanResult = Readonly<{ filesScanned: number; hits: ConfigGuardFinding[]; allowlistEntriesApplied: number; parseRefusals: ConfigGuardParseRefusal[]; }>;
type SourceFileWithParseDiagnostics = ts.SourceFile & Readonly<{ parseDiagnostics: readonly ts.Diagnostic[]; }>;
const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const fixtureDirectoryPath = "scripts/__config_guard_fixtures__";
const baselinePath = "scripts/config-guard-baseline.json";
const ownerTokenExemptPaths = new Set(["scripts/check-config-guard.mts", "scripts/check-config-guard.test.mts", ".github/CODEOWNERS"]);
const defaultOwnerTokens = [
  ["owner", "workstation", "sentinel"].join("-"),
  ["owner", "surname", "sentinel"].join("-"),
  ["net", "owner-surname-sentinel"].join("."),
  ["com", "owner-handle-sentinel"].join("."),
];
const configuredOwnerTokens = (process.env.CAIRN_CONFIG_GUARD_OWNER_TOKENS ?? "")
  .split(",")
  .map((token) => token.trim())
  .filter((token) => token.length > 0);
const ownerTokens = [...new Set([...defaultOwnerTokens, ...configuredOwnerTokens])];
const ownerTokenPattern = new RegExp(`(?:${[...ownerTokens].sort((first, second) => second.length - first.length).map(escapeRegExp).join("|")})`, "giu");
const parserSourceFileExtensions = new Set([ ".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ]);
const excludedConfigModulePaths = new Set([ "packages/contract/src/config.ts", "packages/contract/src/config-schema.ts", ]);
export function parseAllowlist(rawContent: string): ReadonlyMap<string, AllowlistRules> {
  let parsed: unknown;
  try { parsed = JSON.parse(rawContent); }
  catch { throw new Error("invalid config guard allowlist entry: document is not JSON"); }
  if (!Array.isArray(parsed)) throw new Error("invalid config guard allowlist entry: document must be an array");
  const entries = new Map<string, AllowlistRules>();
  for (const [index, entry] of (parsed as unknown[]).entries()) {
    const label = Array.isArray(entry) && typeof entry[0] === "string" && entry[0].trim().length > 0 ? entry[0] : `#${index + 1}`;
    const invalid = (): never => { throw new Error(`invalid config guard allowlist entry: ${label}`); };
    if (!Array.isArray(entry) || entry.length !== 2) invalid();
    const [path, rules] = entry as unknown[];
    if (typeof path !== "string" || path.trim().length === 0 || entries.has(path) || !Array.isArray(rules) || rules.length === 0) invalid();
    const validated: AllowlistRule[] = [];
    for (const rule of rules as unknown[]) {
      if (typeof rule !== "object" || rule === null ||
        !("className" in rule) || (rule.className !== "home path" && rule.className !== "hostname") ||
        !("values" in rule) || !Array.isArray(rule.values) || rule.values.length === 0 ||
        !rule.values.every((value: unknown) => typeof value === "string" && value.trim().length > 0) ||
        !("reason" in rule) || typeof rule.reason !== "string" || rule.reason.trim().length === 0) invalid();
      const valid = rule as AllowlistRule;
      validated.push({ className: valid.className, values: [...valid.values], reason: valid.reason });
    }
    entries.set(path as string, validated);
  }
  return entries;
}
const configPathAllowlist = parseAllowlist(readFileSync(new URL("./config-guard-allowlist.json", import.meta.url), "utf8"));
export const EXEMPT_CODE_PATHS = [
  // The browser helper's Vite define key is executable code.
  { segments: ["import", "meta", "env", "VITE_CAIRN_TUNNEL_ORIGIN"] },
  // The browser helper replaces that key with a browser expression.
  { segments: ["window", "location", "origin"] },
  // The wave-10 primer names Node's Windows-incompatible API.
  { segments: ["process", "getuid"] },
  // The fake Docker source reads its argument array.
  { segments: ["process", "argv"] },
  // The fake Docker source simulates a terminated process.
  { segments: ["process", "kill"] },
  // The fake Docker source supplies its PID to the termination call.
  { segments: ["process", "pid"] },
  // The Docker fixture and Windows smoke helper print subprocess results.
  { segments: ["process", "stdout", "write"] },
  // The fake Docker source reads this environment variable.
  { segments: ["process", "env", "DOCKER_HOST"] },
] as const;
const likelyFileExtensions = new Set([ "cjs", "css", "cts", "gif", "html", "ico", "jpeg", "jpg", "js", "json", "jsonl", "jsx", "map", "md", "mjs", "mts", "png", "svg", "toml", "ts", "tsx", "txt", "wasm", "webp", "yaml", "yml", ]);
const commonHostnameSuffixes = new Set([ "ai", "app", "biz", "build", "cloud", "co", "com", "dev", "edu", "gov", "info", "io", "me", "mil", "net", "org", "pro", "site", "tech", "test", "tv", "uk", "us", "xyz", ]);
const hostnameLabelSource = "(?:\\*|[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)";
const hostnameFinalLabelSource = "(?:[A-Za-z](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)";
const sourceFileReferencePattern = new RegExp(`(?<![A-Za-z0-9_*])${hostnameLabelSource}(?:\\.${hostnameLabelSource})*\\.${hostnameFinalLabelSource}(?![A-Za-z0-9_*])`, "gu");
const ipv4OctetSource = "(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])";
const ipv4AddressPattern = new RegExp(`(?<![0-9A-Za-z])${ipv4OctetSource}(?:\\.${ipv4OctetSource}){3}(?![0-9A-Za-z])`, "gu");
const ipv6AddressPattern = /(?<![0-9A-Za-z])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![0-9A-Za-z])/gu;
const allowedProtocolAddresses = new Set(["127.0.0.1", "::1", "0.0.0.0", "::"]);
const estateMachineNames = [
  ["owner", "workstation", "sentinel"].join("-"),
  ...(process.env.CAIRN_CONFIG_GUARD_ESTATE_MACHINES ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0),
];
const macHomeSegment = ["User", "s"].join("");
const unixHomeSegment = ["ho", "me"].join("");
const windowsPathSeparator = String.fromCharCode(92);
const tildePathPrefix = ["~", "/"].join("");
const pathStartPatternSource = "(?:^|[\\s\"'`([{=,:])";
const literalHomePathPatterns = [
  new RegExp(`${escapeRegExp("/")}${escapeRegExp(macHomeSegment)}${escapeRegExp("/")}[A-Za-z0-9._-]+`, "gu"),
  new RegExp(`${escapeRegExp("/")}${escapeRegExp(unixHomeSegment)}${escapeRegExp("/")}[A-Za-z0-9._-]+`, "gu"),
  new RegExp(`${pathStartPatternSource}${escapeRegExp(tildePathPrefix)}[A-Za-z0-9._/-]*`, "gu"),
  new RegExp(`${escapeRegExp("C:")}${escapeRegExp(windowsPathSeparator)}+${escapeRegExp(macHomeSegment)}${escapeRegExp(windowsPathSeparator)}+[A-Za-z0-9._-]+`, "gu"),
];
const stringLiteralPattern = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/gu;
const urlParserIgnoredCharactersPattern = /[\t\n\r]/gu;
const urlParserBase = ["https://", "base", ".", "invalid", "/"].join("");
const urlParserBaseHostname = ["base", ".", "invalid"].join("");
function normalizeHostnameForComparison(hostname: string): string {
  return hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
}
const genericKeyTokenPattern = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/gu;
const keyMarkerBoundaryPrefix = "(?<![A-Za-z0-9_-])";
const keyMarkerBoundarySuffix = "(?![A-Za-z0-9_-])";
const keyMarkerTokenRun = "[A-Za-z0-9_-]*";
const keyMarkerPatterns = [
  new RegExp(`${keyMarkerBoundaryPrefix}${escapeRegExp(["s", "k-"].join(""))}${keyMarkerTokenRun}${keyMarkerBoundarySuffix}`, "gu"),
  new RegExp(`${keyMarkerBoundaryPrefix}${escapeRegExp(["gh", "p_"].join(""))}${keyMarkerTokenRun}${keyMarkerBoundarySuffix}`, "gu"),
  new RegExp(`${keyMarkerBoundaryPrefix}${escapeRegExp(["github", "_pat_"].join(""))}${keyMarkerTokenRun}${keyMarkerBoundarySuffix}`, "gu"),
  new RegExp(`${keyMarkerBoundaryPrefix}${escapeRegExp("xox")}[abp]${escapeRegExp("-")}${keyMarkerTokenRun}${keyMarkerBoundarySuffix}`, "gu"),
  new RegExp(`${keyMarkerBoundaryPrefix}${escapeRegExp(["AK", "IA"].join(""))}${keyMarkerTokenRun}${keyMarkerBoundarySuffix}`, "gu"),
];
const pemBlockPattern = new RegExp([ "-----BEGIN ", "[A-Z0-9][A-Z0-9 ]*", "-----[\\s\\S]*?-----END ", "[A-Z0-9][A-Z0-9 ]*", "-----", ].join(""), "gu");
const keyValueValuePrefixPattern = /(?:^|[,\x7b\x5b]|-)\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[A-Za-z_][A-Za-z0-9_.-]*)\s*[:=]\s*$/u;
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function compactExcerpt(lineText: string): string {
  return lineText.trim().replace(/\s+/gu, " ").slice(0, 240);
}
function nextLineStartOffset(sourceText: string, lineStartOffset: number, lineText: string): number {
  const newlineOffset = lineStartOffset + lineText.length;
  if (sourceText[newlineOffset] === "\r" && sourceText[newlineOffset + 1] === "\n") return newlineOffset + 2;
  return sourceText[newlineOffset] === "\n" ? newlineOffset + 1 : newlineOffset;
}
function findLineMatches(sourceText: string, pattern: RegExp): LineMatch[] {
  const lineMatches: LineMatch[] = [];
  const sourceLines = sourceText.split(/\r?\n/u);
  let lineStartOffset = 0;
  for (const [lineIndex, lineText] of sourceLines.entries()) {
    for (const match of lineText.matchAll(pattern)) {
      const matchValue = match[0];
      if (matchValue === undefined) continue;
      lineMatches.push({
        line: lineIndex + 1,
        lineText,
        start: match.index ?? 0,
        sourceOffset: lineStartOffset,
        column: (match.index ?? 0) + 1,
        value: matchValue,
      });
    }
    lineStartOffset = nextLineStartOffset(sourceText, lineStartOffset, lineText);
  }
  return lineMatches;
}
function createHit(className: ConfigGuardClass, lineMatch: LineMatch): DetectorHit {
  return {
    className, line: lineMatch.line, column: lineMatch.column,
    excerpt: compactExcerpt(lineMatch.lineText), detectedValue: lineMatch.value,
  };
}
function redactKeyExcerpt(lineText: string, matchedValues: readonly string[]): string {
  let redactedLine = lineText;
  for (const literalMatch of lineText.matchAll(stringLiteralPattern)) {
    const literalValue = literalMatch[0];
    if (literalValue !== undefined &&
      matchedValues.some((matchedValue) => literalValue.includes(matchedValue))) {
      redactedLine = redactedLine.replace(literalValue, "[REDACTED]");
    }
  }
  for (const matchedValue of matchedValues) {
    if (matchedValue.length > 0) {
      const redactionPattern = new RegExp(`${escapeRegExp(matchedValue)}[A-Za-z0-9_+\\/=-]*`, "gu");
      redactedLine = redactedLine.replace(redactionPattern, "[REDACTED]");
    }
  }
  return compactExcerpt(redactedLine);
}
function createKeyHit(lineMatch: LineMatch, matchedValues: readonly string[]): DetectorHit {
  return {
    className: "key material",
    line: lineMatch.line,
    column: lineMatch.column,
    excerpt: redactKeyExcerpt(lineMatch.lineText, matchedValues),
    detectedValue: lineMatch.value,
  };
}
function sortHits(hits: readonly DetectorHit[]): DetectorHit[] {
  const classOrder: Readonly<Record<ConfigGuardClass, number>> = {
    "home path": 0,
    hostname: 1,
    "key material": 2,
    "owner identity": 3,
    "personal home join": 4,
  };
  return [...hits].sort((firstHit, secondHit) => {
    const lineDifference = firstHit.line - secondHit.line;
    if (lineDifference !== 0) return lineDifference;
    const classDifference = classOrder[firstHit.className] - classOrder[secondHit.className];
    if (classDifference !== 0) return classDifference;
    return firstHit.excerpt.localeCompare(secondHit.excerpt);
  });
}
function findLiteralHomePathHits(sourceText: string): DetectorHit[] {
  const hits = literalHomePathPatterns.flatMap((pattern) => findLineMatches(sourceText, pattern).map((lineMatch) => createHit("home path", lineMatch)));
  return sortHits(hits);
}
function isLikelyFileReference(hostname: string): boolean {
  const hostnameParts = hostname.split(".");
  const finalLabel = hostnameParts.at(-1);
  return finalLabel !== undefined && likelyFileExtensions.has(finalLabel.toLowerCase());
}
function hasMixedCaseFinalLabel(hostname: string): boolean {
  const finalLabel = hostname.split(".").at(-1);
  return finalLabel !== undefined && /[a-z][A-Z]/u.test(finalLabel);
}
function isPathReference(lineMatch: LineMatch): boolean {
  const precedingText = lineMatch.lineText.slice(0, lineMatch.start);
  return (precedingText.endsWith("./") ||
    precedingText.endsWith("../") ||
    precedingText.endsWith("/") ||
    precedingText.endsWith(windowsPathSeparator));
}
function scriptKindForPath(filePath: string): ts.ScriptKind | undefined {
  const extension = extname(filePath).toLowerCase();
  if (!parserSourceFileExtensions.has(extension)) return undefined;
  if (extension === ".js" || extension === ".mjs" || extension === ".cjs") return ts.ScriptKind.JS;
  if (extension === ".tsx") return ts.ScriptKind.TSX;
  return ts.ScriptKind.TS;
}
function parseSourceFile(filePath: string, sourceText: string): ts.SourceFile | ConfigGuardParseRefusal | undefined {
  const started = process.hrtime.bigint();
  const scriptKind = scriptKindForPath(filePath);
  if (scriptKind === undefined) return undefined;
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const sourceFileWithDiagnostics = sourceFile as SourceFileWithParseDiagnostics;
  const firstDiagnostic = sourceFileWithDiagnostics.parseDiagnostics[0];
  if (firstDiagnostic === undefined) return sourceFile;
  const diagnosticPosition = sourceFile.getLineAndCharacterOfPosition(Math.min(firstDiagnostic.start ?? 0, sourceText.length));
  recordGuardCatch({ guard: "config-guard", file: filePath, line: diagnosticPosition.line + 1, shape: `parse:${firstDiagnostic.code}` }, started);
  return {
    path: filePath,
    line: diagnosticPosition.line + 1,
    message: ts.flattenDiagnosticMessageText(firstDiagnostic.messageText, " "),
  };
}
function isParseRefusal(parseResult: ts.SourceFile | ConfigGuardParseRefusal): parseResult is ConfigGuardParseRefusal {
  return "message" in parseResult;
}
function isStaticLiteralNode(node: ts.Node): boolean {
  return (node.kind === ts.SyntaxKind.StringLiteral ||
    node.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral ||
    node.kind === ts.SyntaxKind.TemplateHead ||
    node.kind === ts.SyntaxKind.TemplateMiddle ||
    node.kind === ts.SyntaxKind.TemplateTail);
}
function literalOwnerName(node: ts.Node): string | undefined {
  const parent = node.parent;
  if (ts.isTemplateExpression(parent)) return literalOwnerName(parent);
  if (ts.isTemplateSpan(parent)) return literalOwnerName(parent.parent);
  if (ts.isVariableDeclaration(parent)) return parent.name.getText();
  if (ts.isPropertyAssignment(parent)) return parent.name === node ? undefined :
    ts.isStringLiteral(parent.name) ? parent.name.text : parent.name.getText();
  if (ts.isCallExpression(parent)) return parent.expression.getText();
  return undefined;
}
function getLiteralNodeContext(sourceFile: ts.SourceFile, node: ts.Node): LiteralNodeContext {
  if (!isStaticLiteralNode(node)) throw new Error(`unsupported static literal node kind: ${node.kind}`);
  const interpolationStart = node.kind === ts.SyntaxKind.TemplateHead || node.kind === ts.SyntaxKind.TemplateMiddle;
  return {
    text: node.getText(sourceFile).slice(1, interpolationStart ? -2 : -1),
    textStartOffset: node.getStart(sourceFile) + 1,
    startsAtValue: node.kind !== ts.SyntaxKind.TemplateMiddle && node.kind !== ts.SyntaxKind.TemplateTail,
    ownerName: literalOwnerName(node),
  };
}
function findLiteralNodeMatches(sourceFile: ts.SourceFile, pattern: RegExp): LineMatch[] {
  const literalMatches: LineMatch[] = [];
  function visit(node: ts.Node): void {
    if (isStaticLiteralNode(node)) {
      const literalNodeContext = getLiteralNodeContext(sourceFile, node);
      for (const match of literalNodeContext.text.matchAll(pattern)) {
        const matchValue = match[0];
        const relativeMatchOffset = match.index;
        if (matchValue === undefined || relativeMatchOffset === undefined) continue;
        const matchOffset = literalNodeContext.textStartOffset + relativeMatchOffset;
        const position = sourceFile.getLineAndCharacterOfPosition(matchOffset);
        literalMatches.push({
          line: position.line + 1,
          lineText: lineTextAtNumber(sourceFile.text, position.line + 1),
          start: position.character,
          sourceOffset: sourceFile.text.lastIndexOf("\n", matchOffset - 1) + 1,
          column: position.character + 1,
          value: matchValue,
          literalContext: {
            ...literalNodeContext,
            matchOffset: relativeMatchOffset,
          },
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return literalMatches;
}
const regexAfterIdentifierKeywords = new Set(["await", "case", "delete", "do", "else", "in", "instanceof", "new", "of", "return", "throw", "typeof", "void", "yield"]);
const regexPrefixCharacters = new Set("!%&(*+,-:;<=>?[^{|~");
function isInsideStringLiteral(sourceText: string, characterIndex: number, mode: StringScanMode = "raw"): boolean {
  const contexts: string[] = [];
  const depths: number[] = [];
  let canStartRegex = true;
  let regexClass = false;
  let cursor = 0;
  function consumeRegex(character: string): void {
    if (character === "[") regexClass = true;
    else if (character === "]") regexClass = false;
    else if ((character === "/" && !regexClass) || character === "\n" || character === "\r") {
      contexts.pop();
      canStartRegex = character !== "/";
      regexClass = false;
    }
  }
  function consumeQuoted(context: string, character: string, next: string | undefined): void {
    if (character === context) {
      contexts.pop();
      canStartRegex = false;
    } else if (context === "`" && character === "$" && next === "{" && cursor + 1 < characterIndex) {
      contexts.push("interpolation");
      depths.push(1);
      canStartRegex = true;
      cursor += 2;
      return;
    }
  }
  function consumeSlash(next: string | undefined): void {
    if (next === "/" || next === "*") {
      const end = sourceText.indexOf(next === "/" ? "\n" : "*/", cursor + 2);
      if (end === -1 || end >= characterIndex) { cursor = characterIndex; return; }
      cursor = end + (next === "/" ? 1 : 2);
      return;
    }
    if (canStartRegex) {
      contexts.push("regex");
      regexClass = false;
    } else canStartRegex = true;
  }
  function consumeInterpolation(character: string): void {
    const depthIndex = depths.length - 1;
    const depth = depths[depthIndex];
    if (depth === undefined) throw new Error("template interpolation state is inconsistent");
    depths[depthIndex] = depth + (character === "{" ? 1 : -1);
    if (depths[depthIndex] === 0) {
      depths.pop();
      contexts.pop();
    }
    canStartRegex = character === "{";
  }
  function consumeCode(context: string | undefined, character: string, next: string | undefined): void {
    if (mode === "shell" && character === "#" && (cursor === 0 || /[\s;|&()<>]/u.test(sourceText[cursor - 1] ?? ""))) {
      const end = sourceText.indexOf("\n", cursor);
      cursor = end < 0 ? characterIndex : Math.min(end + 1, characterIndex);
      canStartRegex = true;
    } else if (character === "/") consumeSlash(next);
    else if (character === "'" || character === '"' || character === "`") {
      if (mode === "yaml-plain" && character === "'" &&
          /[A-Za-z]/u.test(sourceText[cursor - 1] ?? "") &&
          /^'(?:s|t|d|m|ll|re|ve)(?![\w'/]|\.\w)/iu.test(sourceText.slice(cursor, cursor + 5))) return;
      contexts.push(character);
      canStartRegex = false;
    } else if (context === "interpolation" && (character === "{" || character === "}")) consumeInterpolation(character);
    else if (/[A-Za-z0-9_$]/u.test(character)) {
      const start = cursor;
      while (cursor < characterIndex && /[A-Za-z0-9_$]/u.test(sourceText[cursor] ?? "")) cursor += 1;
      canStartRegex = regexAfterIdentifierKeywords.has(sourceText.slice(start, cursor));
    } else if (regexPrefixCharacters.has(character)) canStartRegex = true;
    else if (character === ")" || character === "]") canStartRegex = false;
  }
  while (cursor < characterIndex) {
    const context = contexts.at(-1);
    const character = sourceText[cursor];
    const next = sourceText[cursor + 1];
    if (character === undefined) break;
    const quoted = context === "'" || context === '"' || context === "`";
    if ((quoted || context === "regex") && character === "\\") {
      if (cursor + 1 >= characterIndex) break;
      cursor += 2;
      continue;
    }
    if (context === "regex") consumeRegex(character);
    else if (quoted) {
      const previousCursor = cursor;
      consumeQuoted(context, character, next);
      if (cursor !== previousCursor) continue;
    } else {
      const previousCursor = cursor;
      consumeCode(context, character, next);
      if (cursor !== previousCursor) continue;
    }
    cursor += 1;
  }
  return ["'", '"', "`"].includes(contexts.at(-1) ?? "");
}
function removeStringLiterals(lineText: string): string {
  let outsideStringLine = lineText;
  const stringLiteralMatches = [...lineText.matchAll(stringLiteralPattern)];
  for (const stringLiteralMatch of stringLiteralMatches) {
    const literalValue = stringLiteralMatch[0];
    const literalStart = stringLiteralMatch.index;
    if (literalValue === undefined || literalStart === undefined) continue;
    outsideStringLine =
      outsideStringLine.slice(0, literalStart) +
        " ".repeat(literalValue.length) +
        outsideStringLine.slice(literalStart + literalValue.length);
  }
  return outsideStringLine;
}
function isKeyValueValueContext(lineText: string, characterIndex: number): boolean {
  return keyValueValuePrefixPattern.test(lineText.slice(0, characterIndex));
}
function isInsideCommentText(lineText: string, characterIndex: number): boolean {
  let quote: string | undefined;
  let escaped = false;
  let block = false;
  for (let cursor = 0; cursor < characterIndex; cursor += 1) {
    const character = lineText[cursor];
    const next = lineText[cursor + 1];
    if (block) {
      if (character === "*" && next === "/") { block = false; cursor += 1; }
    } else if (escaped) escaped = false;
    else if (quote !== undefined) {
      if (character === "\\") escaped = true;
      else if (character === quote) quote = undefined;
    } else if (character === "'" || character === '"' || character === "`") quote = character;
    else if (character === "/" && next === "*") { block = true; cursor += 1; }
    else if (character === "/" && next === "/" && lineText[cursor - 1] !== ":") return true;
    else if (character === "#" && (lineText[cursor - 1] === undefined || /\s/u.test(lineText[cursor - 1] ?? ""))) return true;
  }
  return block;
}
function isUrlContext(lineMatch: LineMatch): boolean {
  const literalContext = lineMatch.literalContext;
  if (literalContext !== undefined) {
    const literalTextBeforeCandidate = literalContext.text.slice(0, literalContext.matchOffset);
    if (literalTextBeforeCandidate.includes("://")) return true;
    if (!literalContext.startsAtValue) return false;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(literalContext.text, urlParserBase);
    }
    catch {
      return false;
    }
    if (parsedUrl.hostname === urlParserBaseHostname) return false;
    const normalizedLiteralText = literalContext.text.replace(urlParserIgnoredCharactersPattern, "");
    const normalizedMatchOffset = literalContext.text
      .slice(0, literalContext.matchOffset)
      .replace(urlParserIgnoredCharactersPattern, "")
      .length;
    const normalizedCandidate = normalizedLiteralText.slice(normalizedMatchOffset, normalizedMatchOffset + lineMatch.value.length);
    return (normalizeHostnameForComparison(normalizedCandidate).toLowerCase() ===
      normalizeHostnameForComparison(parsedUrl.hostname).toLowerCase());
  }
  const precedingText = lineMatch.lineText.slice(0, lineMatch.start);
  return precedingText.includes("://") || /["'`]\/\/$/u.test(precedingText);
}
function hasHostnameName(lineMatch: LineMatch): boolean {
  const outsideStringLine = removeStringLiterals(lineMatch.lineText);
  const candidateEnd = lineMatch.start + lineMatch.value.length;
  const lineWithoutCandidate = outsideStringLine.slice(0, lineMatch.start) +
    " ".repeat(lineMatch.value.length) +
    outsideStringLine.slice(candidateEnd);
  if (/(?:host|hostname|url|origin|endpoint|address|server|relay|domain)/iu.test(lineWithoutCandidate)) return true;
  for (const stringLiteralMatch of lineMatch.lineText.matchAll(stringLiteralPattern)) {
    const literalValue = stringLiteralMatch[0];
    const literalStart = stringLiteralMatch.index;
    if (literalValue === undefined || literalStart === undefined) continue;
    const textAfterLiteral = lineMatch.lineText.slice(literalStart + literalValue.length);
    if (/^\s*:/u.test(textAfterLiteral) && /(?:host|hostname|url|origin|endpoint|address|server|relay|domain)/iu.test(literalValue)) return true;
  }
  return false;
}
function isStandaloneHostnameText(lineMatch: LineMatch): boolean {
  const precedingText = lineMatch.lineText.slice(0, lineMatch.start).trim();
  const followingText = lineMatch.lineText.slice(lineMatch.start + lineMatch.value.length).trim();
  return ((precedingText.length === 0 && followingText.length === 0) ||
    (/^[/#*-]+$/u.test(precedingText) && followingText.length === 0));
}
function scanCodePath(text: string, start: number): Readonly<{segments: string[]; end: number}> {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text.slice(start));
  const segments: string[] = [];
  let end = 0;
  let token = scanner.scan();
  while ([ts.SyntaxKind.Identifier, ts.SyntaxKind.ImportKeyword, ts.SyntaxKind.ThisKeyword].includes(token)) {
    segments.push(scanner.getTokenText());
    end = scanner.getTextPos();
    if (scanner.scan() !== ts.SyntaxKind.DotToken) break;
    token = scanner.scan();
  }
  return {segments, end: start + end};
}
function codePathEntry(segments: readonly string[]): typeof EXEMPT_CODE_PATHS[number] | undefined {
  return EXEMPT_CODE_PATHS.find(entry => entry.segments.length === segments.length &&
    entry.segments.every((segment, index) => segment === segments[index]));
}
function closedPathHasHostnameName(lineMatch: LineMatch): boolean {
  const context = lineMatch.yamlContext ?? lineMatch.literalContext;
  if (context !== undefined) {
    const owner = context.ownerName;
    if (owner === undefined) return false;
    const path = scanCodePath(owner, 0);
    if (path.end === owner.length && codePathEntry(path.segments) !== undefined) return false;
    return /(?:host|hostname|url|origin|endpoint|address|server|relay|domain)/iu.test(owner);
  }
  const before = lineMatch.lineText.lastIndexOf("`", lineMatch.start);
  const after = lineMatch.lineText.indexOf("`", lineMatch.start + lineMatch.value.length);
  if (before >= 0 && after >= 0 && lineMatch.lineText.slice(0, before + 1).split("`").length % 2 === 0) return hasHostnameName({
    ...lineMatch, lineText: lineMatch.lineText.slice(before + 1, after), start: lineMatch.start - before - 1,
  });
  return hasHostnameName(lineMatch);
}
function isExemptCodePath(lineMatch: LineMatch): boolean {
  if (lineMatch.disableCodeExemption) return false;
  const context = lineMatch.yamlContext ?? lineMatch.literalContext;
  const text = context?.text ?? lineMatch.lineText;
  const start = context?.matchOffset ?? lineMatch.start;
  const path = scanCodePath(text, start);
  if (path.end < start + lineMatch.value.length) return false;
  const entry = codePathEntry(path.segments);
  if (entry === undefined || closedPathHasHostnameName(lineMatch)) return false;
  return true;
}
type YamlScalarContext = Readonly<{start: number; end: number; text: string; ownerName?: string | undefined; quoted: boolean; plain: boolean}>;
function yamlScalarContexts(sourceText: string, sourcePath?: string): readonly YamlScalarContext[] | undefined {
  if (sourcePath === undefined || ![".yml", ".yaml"].includes(extname(sourcePath))) return [];
  const document = parseDocument(sourceText);
  if (document.errors.length > 0) return undefined;
  const scalars: YamlScalarContext[] = [];
  visit(document, { Scalar(_key, node, path) {
    if (typeof node.value !== "string" || node.range == null) return;
    const parent = path.at(-1);
    const ownerName = isPair(parent) && parent.value === node && isScalar(parent.key) && typeof parent.key.value === "string"
      ? parent.key.value : undefined;
    scalars.push({start: node.range[0], end: node.range[1], text: node.value, ownerName, quoted: node.type === "QUOTE_DOUBLE" || node.type === "QUOTE_SINGLE", plain: node.type === "PLAIN"});
  }});
  return scalars;
}
function withYamlContext(lineMatch: LineMatch, sourceText: string, scalars: readonly YamlScalarContext[]): LineMatch {
  const offset = lineMatch.sourceOffset + lineMatch.start;
  const scalar = scalars.find(entry => entry.start <= offset && offset < entry.end);
  if (scalar === undefined) return lineMatch;
  const occurrence = sourceText.slice(scalar.start, offset).split(lineMatch.value).length;
  let matchOffset = -1;
  for (let index = 0; index < occurrence; index += 1) {
    matchOffset = scalar.text.indexOf(lineMatch.value, matchOffset + 1);
    if (matchOffset < 0) return lineMatch;
  }
  const mode = scalar.ownerName === "run" ? "shell" : scalar.plain ? "yaml-plain" : "raw";
  return {...lineMatch, yamlContext: {text: scalar.text, matchOffset, ownerName: scalar.ownerName, quoted: scalar.quoted, mode}};
}
function isHostnameMatch(lineMatch: LineMatch, sourceText: string, isParserLiteral: boolean): boolean {
  const hostnameParts = lineMatch.value.split(".");
  const finalLabel = hostnameParts.at(-1)?.toLowerCase();
  if (finalLabel === undefined || isLikelyFileReference(lineMatch.value) || (isPathReference(lineMatch) && !isUrlContext(lineMatch))) return false;
  if (!isParserLiteral && isInsideCommentText(lineMatch.lineText, lineMatch.start)) return false;
  const yamlScalar = lineMatch.yamlContext;
  // Tokenizing one YAML scalar at a time keeps a comment's apostrophe from changing later quoting,
  // while shell quotes inside a run script still count.
  const isStringLiteral = isParserLiteral || (yamlScalar === undefined
    ? isInsideStringLiteral(sourceText, lineMatch.sourceOffset + lineMatch.start)
    : yamlScalar.quoted || isInsideStringLiteral(yamlScalar.text, yamlScalar.matchOffset, yamlScalar.mode));
  const isUrl = isUrlContext(lineMatch);
  if (!isUrl && isExemptCodePath(lineMatch)) return false;
  const isStandaloneText = isStandaloneHostnameText(lineMatch);
  const isKeyValue = isKeyValueValueContext(lineMatch.lineText, lineMatch.start);
  const hasRecognizedSuffix = commonHostnameSuffixes.has(finalLabel) ||
    finalLabel === "local" ||
    finalLabel === "internal" ||
    finalLabel === "lan";
  if (hasMixedCaseFinalLabel(lineMatch.value) && !hasRecognizedSuffix && !isUrl) return false;
  const isExplicitUnquotedHostname = isUrl || (hasRecognizedSuffix && (isKeyValue || isStandaloneText));
  if (!isStringLiteral && !isExplicitUnquotedHostname) return false;
  const isStandaloneLiteralText = isStringLiteral && isStandaloneText;
  if (!hasRecognizedSuffix && !isUrl && !hasHostnameName(lineMatch) && !isStandaloneLiteralText) return false;
  if (!isStringLiteral && !isUrl && /[A-Z]/u.test(lineMatch.value)) return false;
  return true;
}
function addressMatchesAreAllowed(address: string): boolean {
  return allowedProtocolAddresses.has(address);
}
function isValidIpv6Address(address: string): boolean {
  const addressGroups = address.split(":");
  const hasCompression = address.includes("::");
  const nonEmptyGroups = addressGroups.filter((addressGroup) => addressGroup.length > 0);
  if (hasCompression) {
    return (address.indexOf("::") === address.lastIndexOf("::") &&
      nonEmptyGroups.length <= 7 &&
      addressGroups.every((addressGroup) => /^[0-9A-Fa-f]{0,4}$/u.test(addressGroup)));
  }
  return (addressGroups.length === 8 &&
    addressGroups.every((addressGroup) => /^[0-9A-Fa-f]{1,4}$/u.test(addressGroup)));
}
function findHostnameHits(sourceText: string, sourceFile?: ts.SourceFile, sourcePath?: string): DetectorHit[] {
  const scalars = yamlScalarContexts(sourceText, sourcePath);
  const isParserLiteral = sourceFile !== undefined;
  const findMatches = (pattern: RegExp): LineMatch[] => sourceFile === undefined
    ? findLineMatches(sourceText, pattern)
    : findLiteralNodeMatches(sourceFile, pattern);
  const hostnameHits = findMatches(sourceFileReferencePattern)
    .map(lineMatch => scalars === undefined ? {...lineMatch, disableCodeExemption: true} : withYamlContext(lineMatch, sourceText, scalars))
    .filter((lineMatch) => isHostnameMatch(lineMatch, sourceText, isParserLiteral))
    .map((lineMatch) => createHit("hostname", lineMatch));
  const estateMachineHits = estateMachineNames.flatMap((machineName) => {
    const machineNamePattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(machineName)}(?![A-Za-z0-9_-])`, "giu");
    return findMatches(machineNamePattern).map((lineMatch) => createHit("hostname", lineMatch));
  });
  const ipv4Hits = findMatches(ipv4AddressPattern)
    .filter((lineMatch) => !addressMatchesAreAllowed(lineMatch.value))
    .map((lineMatch) => createHit("hostname", lineMatch));
  const ipv6Hits = findMatches(ipv6AddressPattern)
    .filter((lineMatch) => /[0-9A-Fa-f]/u.test(lineMatch.value))
    .filter((lineMatch) => isValidIpv6Address(lineMatch.value))
    .filter((lineMatch) => !addressMatchesAreAllowed(lineMatch.value))
    .map((lineMatch) => createHit("hostname", lineMatch));
  return sortHits([...hostnameHits, ...estateMachineHits, ...ipv4Hits, ...ipv6Hits]);
}
function lineNumberAtOffset(sourceText: string, offset: number): number {
  return sourceText.slice(0, offset).split(/\r?\n/u).length;
}
function lineTextAtNumber(sourceText: string, lineNumber: number): string {
  return sourceText.split(/\r?\n/u)[lineNumber - 1] ?? "";
}
const sensitiveNameParts = new Set(["token", "secret", "key", "password", "credential"]);
function identifierContainsSensitiveName(identifier: string): boolean {
  const identifierParts = identifier
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .split(/[_-]+/u)
    .map((identifierPart) => identifierPart.toLowerCase());
  return identifierParts.some((identifierPart) => sensitiveNameParts.has(identifierPart));
}
function hasSensitiveNameOutsideStrings(lineText: string): boolean {
  const outsideStringLine = removeStringLiterals(lineText);
  const stringLiteralMatches = [...lineText.matchAll(stringLiteralPattern)];
  for (const identifierMatch of outsideStringLine.matchAll(/[A-Za-z][A-Za-z0-9_-]*/gu)) {
    const identifierValue = identifierMatch[0];
    if (identifierValue !== undefined && identifierContainsSensitiveName(identifierValue)) return true;
  }
  for (const stringLiteralMatch of stringLiteralMatches) {
    const literalValue = stringLiteralMatch[0];
    const literalStart = stringLiteralMatch.index;
    if (literalValue === undefined || literalStart === undefined) continue;
    const textAfterLiteral = lineText.slice(literalStart + literalValue.length);
    if (/^\s*:/u.test(textAfterLiteral)) {
      const literalContents = literalValue.slice(1, -1);
      if (identifierContainsSensitiveName(literalContents)) return true;
    }
  }
  return false;
}
function detectGenericKeyTokens(sourceText: string): DetectorHit[] {
  const hits: DetectorHit[] = [];
  const sourceLines = sourceText.split(/\r?\n/u);
  let lineStartOffset = 0;
  for (const [lineIndex, lineText] of sourceLines.entries()) {
    if (!hasSensitiveNameOutsideStrings(lineText)) {
      lineStartOffset = nextLineStartOffset(sourceText, lineStartOffset, lineText);
      continue;
    }
    for (const stringLiteralMatch of lineText.matchAll(stringLiteralPattern)) {
      const literalValue = stringLiteralMatch[0];
      if (literalValue === undefined || literalValue.length < 2) continue;
      const literalContents = literalValue.slice(1, -1);
      for (const tokenMatch of literalContents.matchAll(genericKeyTokenPattern)) {
        const tokenValue = tokenMatch[0];
        if (tokenValue === undefined) continue;
        hits.push(createKeyHit({
          line: lineIndex + 1,
          lineText,
          start: stringLiteralMatch.index ?? 0,
          sourceOffset: lineStartOffset,
          column: (stringLiteralMatch.index ?? 0) + 1,
          value: tokenValue,
        }, [tokenValue]));
      }
    }
    for (const tokenMatch of lineText.matchAll(genericKeyTokenPattern)) {
      const tokenValue = tokenMatch[0];
      const tokenStart = tokenMatch.index;
      if (tokenValue === undefined ||
        tokenStart === undefined ||
        isInsideStringLiteral(lineText, tokenStart) ||
        !isKeyValueValueContext(lineText, tokenStart)) {
        continue;
      }
      hits.push(createKeyHit({
        line: lineIndex + 1,
        lineText,
        start: tokenStart,
        sourceOffset: lineStartOffset,
        column: tokenStart + 1,
        value: tokenValue,
      }, [tokenValue]));
    }
    lineStartOffset = nextLineStartOffset(sourceText, lineStartOffset, lineText);
  }
  return hits;
}
function detectPemBlocks(sourceText: string): DetectorHit[] {
  const hits: DetectorHit[] = [];
  for (const pemMatch of sourceText.matchAll(pemBlockPattern)) {
    const pemValue = pemMatch[0];
    const matchIndex = pemMatch.index;
    if (pemValue === undefined || matchIndex === undefined) continue;
    const lineNumber = lineNumberAtOffset(sourceText, matchIndex);
    const lineStartOffset = sourceText.lastIndexOf("\n", matchIndex - 1) + 1;
    hits.push(createKeyHit({
      line: lineNumber,
      lineText: lineTextAtNumber(sourceText, lineNumber),
      start: 0,
      sourceOffset: lineStartOffset,
      column: 1,
      value: pemValue,
    }, [pemValue]));
  }
  return hits;
}
function findKeyMaterialHits(sourceText: string): DetectorHit[] {
  const markerHits = keyMarkerPatterns.flatMap((pattern) => findLineMatches(sourceText, pattern).map((lineMatch) => createKeyHit(lineMatch, [lineMatch.value])));
  return sortHits([
    ...markerHits,
    ...detectGenericKeyTokens(sourceText),
    ...detectPemBlocks(sourceText),
  ]);
}
function findDetectorHits(sourceText: string, sourceFile?: ts.SourceFile, sourcePath?: string): DetectorHit[] {
  return sortHits([
    ...findLiteralHomePathHits(sourceText),
    ...findHostnameHits(sourceText, sourceFile, sourcePath),
    ...findKeyMaterialHits(sourceText),
  ]);
}
export function isTextContent(content: Uint8Array): boolean {
  return !content.subarray(0, 8192).includes(0);
}
function isFixturePath(filePath: string): boolean {
  return filePath === fixtureDirectoryPath || filePath.startsWith(`${fixtureDirectoryPath}/`);
}
function findOwnerHits(sourceText: string, sourceFile: ts.SourceFile | undefined, sourcePath: string, applyAllowlist: boolean): DetectorHit[] {
  if (applyAllowlist && isFixturePath(sourcePath))
    return [];
  const exemptTokens = applyAllowlist && ownerTokenExemptPaths.has(sourcePath);
  const hits: DetectorHit[] = exemptTokens ? [] : findLineMatches(sourceText, ownerTokenPattern).map((match) => ({
    className: "owner identity",
    line: match.line,
    column: match.column,
    excerpt: compactExcerpt(match.lineText),
    detectedValue: match.value,
  }));
  if (sourceFile === undefined)
    return hits;
  const parsedSource = sourceFile;
  const imports = sourceFile.statements.filter(ts.isImportDeclaration);
  const modules = imports.flatMap((statement) => ts.isStringLiteral(statement.moduleSpecifier)
    ? [statement.moduleSpecifier.text.replace(/^node:/u, "")] : []);
  if (!modules.includes("os") || !modules.some((name) => ["path", "path/posix", "path/win32"].includes(name)))
    return hits;
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, allowJs: true };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (fileName) => fileName === sourceFile.fileName ? sourceFile : undefined;
  const checker = ts.createProgram([sourceFile.fileName], options, host).getTypeChecker();
  const bindings = new Map<ts.Symbol, string>();
  function bind(name: ts.Identifier, kind: string): void {
    const symbol = checker.getSymbolAtLocation(name);
    if (symbol !== undefined)
      bindings.set(symbol, kind);
  }
  function bindImport(statement: ts.ImportDeclaration): void {
    if (!ts.isStringLiteral(statement.moduleSpecifier) || statement.importClause?.isTypeOnly)
      return;
    const moduleName = statement.moduleSpecifier.text.replace(/^node:/u, "").replace(/^path\/(posix|win32)$/u, "path.$1");
    if (!["os", "path", "path.posix", "path.win32"].includes(moduleName))
      return;
    const clause = statement.importClause;
    if (clause?.name !== undefined)
      bind(clause.name, moduleName);
    const named = clause?.namedBindings;
    if (named !== undefined && ts.isNamespaceImport(named))
      bind(named.name, moduleName);
    if (named !== undefined && ts.isNamedImports(named)) {
      for (const element of named.elements) {
        if (!element.isTypeOnly)
          bind(element.name, `${moduleName}.${element.propertyName?.text ?? element.name.text}`);
      }
    }
  }
  imports.forEach(bindImport);
  function bindingKind(expression: ts.Expression): string | undefined {
    if (ts.isIdentifier(expression)) {
      const symbol = checker.getSymbolAtLocation(expression);
      return symbol === undefined ? undefined : bindings.get(symbol);
    }
    if (ts.isPropertyAccessExpression(expression)) {
      const parent = bindingKind(expression.expression);
      return parent === undefined ? undefined : `${parent}.${expression.name.text}`;
    }
    return undefined;
  }
  function isHomeCall(expression: ts.Expression): boolean {
    return ts.isCallExpression(expression) && expression.arguments.length === 0 &&
      bindingKind(expression.expression) === "os.homedir";
  }
  function bindDestructuring(pattern: ts.ObjectBindingPattern, kind: string): void {
    for (const element of pattern.elements) {
      if (ts.isIdentifier(element.name) && element.dotDotDotToken === undefined) {
        bind(element.name, `${kind}.${element.propertyName?.getText(parsedSource) ?? element.name.text}`);
      }
    }
  }
  function isConstDeclaration(node: ts.Node): node is ts.VariableDeclaration {
    return ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent) &&
      (node.parent.flags & ts.NodeFlags.Const) !== 0;
  }
  function bindVariable(node: ts.Node): void {
    if (isConstDeclaration(node) && node.initializer !== undefined) {
      if (ts.isIdentifier(node.name) && isHomeCall(node.initializer))
        bind(node.name, "home");
      if (ts.isObjectBindingPattern(node.name)) {
        const kind = bindingKind(node.initializer);
        if (kind !== undefined && ["os", "path", "path.posix", "path.win32"].includes(kind))
          bindDestructuring(node.name, kind);
      }
    }
    ts.forEachChild(node, bindVariable);
  }
  bindVariable(sourceFile);
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ["path.join", "path.resolve", "path.posix.join", "path.posix.resolve", "path.win32.join", "path.win32.resolve"].includes(bindingKind(node.expression) ?? "")) {
      const hasHome = node.arguments.some((argument) => isHomeCall(argument) || bindingKind(argument) === "home");
      const folder = node.arguments.find((argument) => ts.isStringLiteralLike(argument) && (argument.text.startsWith(".claude") || argument.text.startsWith(".codex") || argument.text === "Developer"));
      if (hasHome && folder !== undefined && ts.isStringLiteralLike(folder)) {
        const position = parsedSource.getLineAndCharacterOfPosition(folder.getStart(parsedSource));
        hits.push({
          className: "personal home join", line: position.line + 1, column: position.character + 1,
          excerpt: compactExcerpt(lineTextAtNumber(sourceText, position.line + 1)), detectedValue: folder.text,
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return hits;
}
const configFileExtensions = new Set([".json", ".jsonc", ".json5", ".yaml", ".yml", ".toml", ".ini", ".conf", ".config", ".env"]);
function shouldScanContent(filePath: string, content: Uint8Array): boolean {
  const extension = extname(filePath).toLowerCase();
  return parserSourceFileExtensions.has(extension) || configFileExtensions.has(extension) ||
    basename(filePath).startsWith(".env") || isTextContent(content);
}
function normalisedLineHash(lineText: string): string {
  return createHash("sha256").update(lineText.trim().replace(/\s+/gu, " ")).digest("hex");
}
function repositoryPathKey(filePath: string): string {
  const absolutePath = resolve(repositoryRoot, filePath);
  return relative(repositoryRoot, absolutePath).split(windowsPathSeparator).join("/");
}
function readGitListing(listOptions: readonly string[]): string {
  return execFileSync("git", ["ls-files", "-z", ...listOptions], {
    cwd: repositoryRoot,
    encoding: "utf8",
    windowsHide: true,
  });
}
export function listSourcePaths(includeUntracked = true, gitListing = readGitListing): string[] {
  const untrackedOptions = includeUntracked ? ["--others", "--exclude-standard"] : [];
  const sourcePaths = gitListing(["--cached", ...untrackedOptions])
    .split("\0")
    .filter((filePath) => filePath.length > 0)
    // Git lists an untracked nested checkout as its folder, which cannot be read as a file.
    .filter((filePath) => !filePath.endsWith("/"))
    .filter((filePath) => !isFixturePath(filePath))
    .filter((filePath) => existsSync(resolve(repositoryRoot, filePath)));
  // A merge conflict lists one path once per index stage.
  return [...new Set(sourcePaths)].sort();
}
function assertAllowlistPathsAreScanned(scannedPaths: readonly string[]): void {
  const scannedPathSet = new Set(scannedPaths);
  const missingAllowlistPaths = [...configPathAllowlist.keys()].filter((allowlistPath) => !scannedPathSet.has(allowlistPath));
  if (missingAllowlistPaths.length > 0) throw new Error(`config guard allowlist path is not scanned: ${missingAllowlistPaths.join(", ")}`);
}
export function scanSourceTexts(sourceFiles: readonly ConfigGuardSource[], applyAllowlist: boolean): ConfigGuardScanResult {
  const hits: ConfigGuardFinding[] = [];
  const appliedAllowlistPaths = new Set<string>();
  const parseRefusals: ConfigGuardParseRefusal[] = [];
  for (const sourceInput of sourceFiles) {
    const parseResult = parseSourceFile(sourceInput.path, sourceInput.sourceText);
    if (parseResult !== undefined && isParseRefusal(parseResult)) {
      parseRefusals.push(parseResult);
      continue;
    }
    const sourceFile = parseResult === undefined || isParseRefusal(parseResult) ? undefined : parseResult;
    const legacyHits = excludedConfigModulePaths.has(sourceInput.path) ||
      (applyAllowlist && isFixturePath(sourceInput.path))
      ? [] : findDetectorHits(sourceInput.sourceText, sourceFile, sourceInput.path);
    const ownerHits = findOwnerHits(sourceInput.sourceText, sourceFile, sourceInput.path, applyAllowlist);
    const sourceHits = sortHits([...legacyHits, ...ownerHits]);
    const allowlistRules = applyAllowlist ? configPathAllowlist.get(sourceInput.path) : undefined;
    for (const sourceHit of sourceHits) {
      const approvedScreenKey = sourceInput.path === "ci/install-screens-public.pem" && sourceHit.className === "key material" &&
        createHash("sha256").update(sourceHit.detectedValue).digest("hex") === "b9b7ab9dca7152aaec9b72090be4123d0f09f68181d2c9842e9c2a524cc2265f";
      if ((applyAllowlist && approvedScreenKey) || allowlistRules?.some((allowlistRule) => allowlistRule.className === sourceHit.className &&
        allowlistRule.values.includes(sourceHit.detectedValue))) {
        appliedAllowlistPaths.add(sourceInput.path);
      }
      else {
        hits.push({
          className: sourceHit.className,
          line: sourceHit.line,
          column: sourceHit.column,
          excerpt: sourceHit.excerpt,
          path: sourceInput.path,
          detectedValue: sourceHit.detectedValue,
          lineHash: normalisedLineHash(lineTextAtNumber(sourceInput.sourceText, sourceHit.line)),
        });
      }
    }
  }
  return {
    filesScanned: sourceFiles.length,
    hits,
    allowlistEntriesApplied: appliedAllowlistPaths.size,
    parseRefusals,
  };
}
export function scanSourcePaths(sourcePaths: readonly string[], applyAllowlist: boolean): ConfigGuardScanResult {
  return scanSourceTexts(sourcePaths.map((sourcePath) => ({
    path: repositoryPathKey(sourcePath),
    content: readFileSync(resolve(repositoryRoot, sourcePath)),
  })).filter((source) => shouldScanContent(source.path, source.content)).map((source) => ({
    path: source.path, sourceText: source.content.toString("utf8"),
  })), applyAllowlist);
}
function formatHit(filePath: string, hit: ConfigGuardHit): string {
  return `${filePath}:${hit.line}:${hit.column}: ${hit.className}: ${hit.excerpt}`;
}
function formatParseRefusal(refusal: ConfigGuardParseRefusal): string {
  return `${refusal.path}:${refusal.line}: parse error: ${refusal.message}`;
}
export type ConfigGuardBaselineEntry = Readonly<{ path: string; className: ConfigGuardClass; detectedValue: string; lineHash: string; count: number; }>;
function findingKey(entry: Omit<ConfigGuardBaselineEntry, "count">): string {
  return JSON.stringify([entry.path, entry.className, entry.detectedValue, entry.lineHash]);
}
export function countFindings(hits: readonly ConfigGuardFinding[]): ConfigGuardBaselineEntry[] {
  const counts = new Map<string, ConfigGuardBaselineEntry>();
  for (const hit of hits) {
    const key = findingKey(hit);
    counts.set(key, { path: hit.path, className: hit.className, detectedValue: hit.detectedValue,
      lineHash: hit.lineHash, count: (counts.get(key)?.count ?? 0) + 1 });
  }
  return [...counts.values()].sort((first, second) => findingKey(first).localeCompare(findingKey(second)));
}
export function parseBaseline(rawContent: string): ConfigGuardBaselineEntry[] {
  let parsed: unknown;
  // The parser's own message quotes the file, which holds matched text.
  try { parsed = JSON.parse(rawContent); }
  catch (error) { throw new Error("config guard baseline is not JSON", { cause: error }); }
  if (typeof parsed !== "object" || parsed === null || !("entries" in parsed) || !Array.isArray(parsed.entries)) {
    throw new Error("config guard baseline must contain an entries array");
  }
  const entries: ConfigGuardBaselineEntry[] = [];
  const keys = new Set<string>();
  const classes: readonly string[] = ["home path", "hostname", "key material", "owner identity", "personal home join"];
  for (const entry of parsed.entries as unknown[]) {
    if (typeof entry !== "object" || entry === null ||
      !("path" in entry) || typeof entry.path !== "string" || entry.path.length === 0 ||
      !("className" in entry) || typeof entry.className !== "string" || !classes.includes(entry.className) ||
      !("detectedValue" in entry) || typeof entry.detectedValue !== "string" || entry.detectedValue.length === 0 ||
      !("lineHash" in entry) || typeof entry.lineHash !== "string" || !/^[a-f0-9]{64}$/u.test(entry.lineHash) ||
      !("count" in entry) || typeof entry.count !== "number" || !Number.isSafeInteger(entry.count) || entry.count < 1) {
      throw new Error("invalid config guard baseline entry");
    }
    const key = findingKey(entry as ConfigGuardBaselineEntry);
    if (keys.has(key))
      throw new Error(`duplicate config guard baseline entry: ${entry.path}: ${entry.className}`);
    keys.add(key);
    entries.push({ path: entry.path, className: entry.className as ConfigGuardClass,
      detectedValue: entry.detectedValue, lineHash: entry.lineHash, count: entry.count });
  }
  return entries;
}
export function configBaselineProblems(current: readonly ConfigGuardBaselineEntry[], baseline: readonly ConfigGuardBaselineEntry[], base?: readonly ConfigGuardBaselineEntry[]): string[] {
  const problems: string[] = [];
  function compare(actual: readonly ConfigGuardBaselineEntry[], allowed: readonly ConfigGuardBaselineEntry[], label: string): void {
    const limits = new Map(allowed.map((entry) => [findingKey(entry), entry.count]));
    for (const entry of actual) {
      const limit = limits.get(findingKey(entry)) ?? 0;
      if (entry.count > limit)
        problems.push(`${label}: ${entry.path}: ${entry.className}: ${entry.count} > ${limit}`);
    }
  }
  compare(current, baseline, "new offender");
  if (base !== undefined)
    compare(baseline, base, "baseline increase against base");
  return problems;
}
export function readBaseBaseline(root = repositoryRoot, explicitBaseRef?: string): ConfigGuardBaselineEntry[] | undefined {
  const baseRef = explicitBaseRef ?? process.env.CONFIG_GUARD_BASE_REF ?? "origin/main";
  execFileSync("git", ["rev-parse", "--verify", `${baseRef}^{commit}`], { cwd: root, stdio: "pipe", windowsHide: true });
  const pathCheck = execFileSync("git", ["ls-tree", "--name-only", baseRef, "--", baselinePath], {
    cwd: root, encoding: "utf8",
    windowsHide: true,
  });
  if (pathCheck.trim().length === 0)
    return undefined;
  return parseBaseline(execFileSync("git", ["show", `${baseRef}:${baselinePath}`], {
    cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  }));
}
function runRepositoryScan(regenerate = false): void {
  // The committed baseline must not gain a row from a file git does not track.
  const sourcePaths = listSourcePaths(!regenerate);
  if (sourcePaths.length === 0) throw new Error("config guard scanned zero files");
  assertAllowlistPathsAreScanned(sourcePaths);
  const scanResult = scanSourcePaths(sourcePaths, true);
  completeGuardScan("config");
  for (const parseRefusal of scanResult.parseRefusals) {
    process.stdout.write(`${formatParseRefusal(parseRefusal)}\n`);
  }
  if (scanResult.parseRefusals.length > 0) {
    process.exitCode = 1;
    return;
  }
  const entries = countFindings(scanResult.hits);
  if (regenerate) {
    const rows = entries.map((entry) => {
      const fields = Object.entries(entry).map(([key, value]) => {
        const encodedValue = key === "detectedValue" && typeof value === "string"
          ? `"${Array.from({ length: value.length }, (_, index) => `${windowsPathSeparator}u${value.charCodeAt(index).toString(16).padStart(4, "0")}`).join("")}"`
          : JSON.stringify(value);
        return `      ${JSON.stringify(key)}: ${encodedValue}`;
      });
      return `    {\n${fields.join(",\n")}\n    }`;
    });
    const serialized = `{\n  "regenerate": "pnpm config:guard --write-baseline",\n  "entries": [\n${rows.join(",\n")}\n  ]\n}`;
    const escaped = serialized.replace(ownerTokenPattern, (token) => [...token].map((character) => `${windowsPathSeparator}u${character.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
    writeFileSync(resolve(repositoryRoot, baselinePath), `${escaped}\n`);
    process.stdout.write(`config guard baseline generated: paths=${new Set(entries.map((entry) => entry.path)).size} offenders=${scanResult.hits.length}\n`);
    return;
  }
  const baseline = parseBaseline(readFileSync(resolve(repositoryRoot, baselinePath), "utf8"));
  const problems = configBaselineProblems(entries, baseline, readBaseBaseline());
  if (problems.length > 0) {
    for (const problem of problems)
      process.stdout.write(`${problem}\n`);
    for (const hit of scanResult.hits.filter((hit) => problems.some((problem) => problem.includes(`${hit.path}: ${hit.className}:`)))) {
      process.stdout.write(`${formatHit(hit.path, hit)}\n`);
    }
    process.stderr.write("Fix new offenders, then run pnpm config:guard --write-baseline to remove cleared entries. Baseline increases fail CI.\n");
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`config guard passed: files=${scanResult.filesScanned} allowlist-entries=${scanResult.allowlistEntriesApplied} baseline-offenders=${scanResult.hits.length}\n`);
}
/** Only a path this push changes or deletes may stop it for having left the scan. */
export function unscannedAllowlist(allowlisted: Iterable<string>, listed: ReadonlySet<string>, pushed: ReadonlySet<string>): string[] {
  return [...allowlisted].filter((path) => pushed.has(path) && !listed.has(path))
    .map((path) => `${path}: config guard: allowlist path is not scanned`);
}
/** The pre-push form: one "file:line: rule" per problem in the listed files, never the matched text. */
export function fileScanFindings(scanResult: ConfigGuardScanResult, baseline: readonly ConfigGuardBaselineEntry[], base?: readonly ConfigGuardBaselineEntry[]): string[] {
  const problems = configBaselineProblems(countFindings(scanResult.hits), baseline, base);
  const hits = scanResult.hits.filter((hit) => problems.some((problem) => problem.startsWith(`new offender: ${hit.path}: ${hit.className}:`)));
  return [
    ...scanResult.parseRefusals.map((refusal) => `${refusal.path}:${refusal.line}: config guard: parse error`),
    ...hits.map((hit) => `${hit.path}:${hit.line}: config guard: ${hit.className}`),
    ...problems.filter((problem) => problem.startsWith("baseline increase")).map((problem) => `${baselinePath}: config guard: ${problem}`),
  ];
}
function runFileScan(changedPaths: readonly string[]): void {
  const listed = listSourcePaths();
  if (listed.length === 0) throw new Error("config guard listed zero files");
  const listedSet = new Set(listed);
  const pushed = new Set(changedPaths);
  const unlisted = unscannedAllowlist(configPathAllowlist.keys(), listedSet, pushed);
  const scanResult = scanSourcePaths(changedPaths.filter((path) => listedSet.has(path)), true);
  const baseline = parseBaseline(readFileSync(resolve(repositoryRoot, baselinePath), "utf8"));
  const base = pushed.has(baselinePath) ? readBaseBaseline() : undefined;
  const findings = [...unlisted, ...fileScanFindings(scanResult, baseline, base)];
  for (const finding of findings) process.stdout.write(`${finding}\n`);
  process.stdout.write(`${READ_PREFIX}${scanResult.filesScanned}\n`);
  if (findings.length > 0) process.exitCode = FINDINGS_EXIT;
}
function listFixtureSourcePaths(fixtureArgument: string): string[] {
  const fixtureRoot = resolve(repositoryRoot, fixtureArgument);
  if (!existsSync(fixtureRoot)) throw new Error(`config guard red proof directory is missing: ${fixtureArgument}`);
  if (!statSync(fixtureRoot).isDirectory()) throw new Error(`config guard red proof path is not a directory: ${fixtureArgument}`);
  const fixturePaths: string[] = [];
  function visit(currentDirectory: string): void {
    for (const directoryEntry of readdirSync(currentDirectory, { withFileTypes: true })) {
      const entryPath = join(currentDirectory, directoryEntry.name);
      if (directoryEntry.isDirectory()) {
        visit(entryPath);
      }
      else if (directoryEntry.isFile() && shouldScanContent(entryPath, readFileSync(entryPath))) {
        fixturePaths.push(entryPath);
      }
    }
  }
  visit(fixtureRoot);
  if (fixturePaths.length === 0) throw new Error(`config guard red proof directory contains zero source files: ${fixtureArgument}`);
  return fixturePaths.sort();
}
type FixtureExpectation = Readonly<{ className: ConfigGuardClass; shouldProduceHit: boolean; }>;
export function expectedFixtureForPath(fixturePath: string): FixtureExpectation {
  const fixtureStem = basename(fixturePath)
    .replace(/\.[^.]+$/u, "")
    .replace(/\.test$/u, "");
  const classes: readonly [ConfigGuardClass, readonly string[]][] = [
   ["owner identity", ["owner-name", "owner-domain"]],
   ["personal home join", ["home-join"]],
   ["home path", ["all-text", "home-path", "machine-table", "state-path"]],
   ["hostname", ["hostname", "hostname-member-chain-fail", "hostname-regex-fail", "hostname-protocol-relative-fail", "hostname-member-chain-pass", "hostname-comments-regex-pass"]],
   ["key material", ["key-material"]],
  ];
  const match = classes.find(([, stems]) => stems.includes(fixtureStem));
  if (match !== undefined) return { className: match[0], shouldProduceHit: !fixtureStem.endsWith("-pass") };

  throw new Error(`config guard red proof fixture must name a detector class: ${fixturePath}`);
}
function runRedProof(fixtureArgument: string): void {
  const fixturePaths = listFixtureSourcePaths(fixtureArgument);
  const scanResult = scanSourcePaths(fixturePaths, false);
  if (scanResult.parseRefusals.length > 0) {
    for (const parseRefusal of scanResult.parseRefusals) {
      process.stdout.write(`${formatParseRefusal(parseRefusal)}\n`);
    }
    throw new Error("config guard red proof scan refused a source file with parse errors");
  }
  if (scanResult.hits.length === 0) throw new Error("config guard red proof scan produced no hits");
  for (const fixturePath of fixturePaths) {
    const fixtureExpectation = expectedFixtureForPath(fixturePath);
    const fixturePathKey = repositoryPathKey(fixturePath);
    const hits = scanResult.hits.filter((hit) => hit.path === fixturePathKey && hit.className === fixtureExpectation.className);
    if (fixtureExpectation.shouldProduceHit && hits.length === 0) {
      throw new Error(`config guard red proof fixture did not produce ${fixtureExpectation.className}: ${fixturePath}`);
    }
    if (!fixtureExpectation.shouldProduceHit && hits.length > 0) {
      throw new Error(`config guard red proof fixture unexpectedly produced ${fixtureExpectation.className}: ${fixturePath}`);
    }
    const firstHit = hits[0];
    if (firstHit === undefined) {
      process.stdout.write(`${fixturePathKey}: ${fixtureExpectation.className}: passed with no hit\n`);
      continue;
    }
    process.stdout.write(`${formatHit(firstHit.path, firstHit)}\n`);
  }
}
function parseArguments(argumentsList: readonly string[]): string | undefined {
  if (argumentsList.length === 0) return undefined;
  if (argumentsList.length === 1 && argumentsList[0] === "--write-baseline")
    return "--write-baseline";
  if (argumentsList.length === 1 && argumentsList[0] === "--files")
    return "--files";
  if (argumentsList.length === 2 && argumentsList[0] === "--prove-red") {
    const fixtureArgument = argumentsList[1];
    if (fixtureArgument !== undefined && fixtureArgument.length > 0) return fixtureArgument;
  }
  throw new Error("usage: node scripts/check-config-guard.mts [--write-baseline | --files (NUL-separated paths on stdin) | --prove-red <fixture-dir>]");
}
export async function runConfigGuard(argumentsList = process.argv.slice(2), root = repositoryRoot,
  environment: NodeJS.ProcessEnv = process.env, scan = runRepositoryScan, io: KeelCheckIO = {},
  report: (finding: string) => void = (finding) => { process.stderr.write(`${finding}\n`); },
): Promise<boolean> {
  const proveRedFixtureDirectory = parseArguments(argumentsList);
  if (proveRedFixtureDirectory === undefined || proveRedFixtureDirectory === "--write-baseline") {
    if (proveRedFixtureDirectory === "--write-baseline") scan(true);
    else {
      let findings: string[];
      try { findings = await checkCiKeels(root, environment, io); }
      catch (error) { findings = [error instanceof Error ? error.message : String(error)]; }
      for (const finding of findings) report(finding);
      scan();
      return findings.length > 0;
    }
  }
  else if (proveRedFixtureDirectory === "--files") {
    runFileScan(readFileSync(0, "utf8").split("\0").filter((path) => path.length > 0));
  }
  else {
    runRedProof(proveRedFixtureDirectory);
  }
  return false;
}
if (isMainModule(process.argv[1], import.meta.url)) {
  try {
    if (await runConfigGuard()) process.exitCode = 1;
  }
  catch (error: unknown) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
