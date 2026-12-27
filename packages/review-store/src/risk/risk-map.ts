import { posix } from "node:path";

export const RISK_MAP_PATH = ".cairn/risk-map.json";

const KINDS = ["auth", "permission", "ci", "data", "concurrency", "money"] as const;
// "component" matches any folder or file name of the path, "name" only the file's own.
const MATCHES = ["path", "prefix", "component", "name"] as const;

export type RiskMapEntry = Readonly<{
  kind: (typeof KINDS)[number];
  match: (typeof MATCHES)[number];
  pattern: string;
  reason: string;
  addedOn: string;
  notUnder?: readonly string[];
}>;

export type RiskMap = Readonly<{
  version: 1;
  /** Names this repository's rounds were stored under before. */
  earlierNames?: readonly string[];
  hardFlags: readonly RiskMapEntry[];
}>;

type Fields = Record<string, unknown>;
const hasOnly = (value: unknown, keys: readonly string[]): value is Fields =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));
const listOf = (value: unknown, shape: RegExp) =>
  value === undefined || (Array.isArray(value) && value.every((item) => typeof item === "string" && shape.test(item)));

function validPattern(match: RiskMapEntry["match"], pattern: string): boolean {
  if (pattern !== pattern.trim() || pattern.includes("\\")) return false;
  if (Array.from(pattern).some((character) => character.charCodeAt(0) < 32)) return false;
  if (match === "prefix" && !pattern.endsWith("/")) return false;
  const parts = (match === "prefix" ? pattern.slice(0, -1) : pattern).split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return false;
  return (match !== "component" && match !== "name") || (parts.length === 1 && !/[![\]{}()#]/u.test(pattern));
}

function isEntry(value: unknown): value is RiskMapEntry {
  if (!hasOnly(value, ["kind", "match", "pattern", "reason", "addedOn", "notUnder"])) return false;
  const { kind, match, pattern, reason, addedOn, notUnder } = value;
  return KINDS.some((known) => known === kind) && MATCHES.some((known) => known === match) &&
    typeof pattern === "string" && validPattern(match as RiskMapEntry["match"], pattern) &&
    typeof reason === "string" && reason.trim() !== "" &&
    typeof addedOn === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(addedOn) && !Number.isNaN(Date.parse(addedOn)) &&
    listOf(notUnder, /^[^/\\][^\\]*\/$/u);
}

function isRiskMap(value: unknown): value is RiskMap {
  return hasOnly(value, ["version", "earlierNames", "hardFlags"]) && value.version === 1 &&
    listOf(value.earlierNames, /^[\w-]+\/[\w.-]+$/u) && Array.isArray(value.hardFlags) && value.hardFlags.every(isEntry);
}

function entries(kind: RiskMapEntry["kind"], reason: string, patterns: readonly string[]): RiskMapEntry[] {
  return patterns.map((pattern) => ({
    kind, match: pattern.endsWith("/") ? "prefix" : "component", pattern, reason, addedOn: "2026-12-27",
  }));
}

/** The release's own list, which every repository's map must hold. */
export const generalRiskEntries: readonly RiskMapEntry[] = [
  ...entries("auth", "Signs in or handles credentials", [
    "auth", "auth.*", "auth-*", "authenticat*", "authoriz*", "auth_*", "*_auth*", "*-auth.*", "*-auth-*", "*password*", "oauth*", "*login*", "*signin*", "*sign-in*",
    "*keychain*", "*credential*", "*secret*", ".env", ".env.*",
    // Not every "token" is a secret: token counts and design tokens stay out.
    "token", "token.*", "token-*", "*-token", "*-token.*", "*_token*", "*apitoken*", "*accesstoken*", "*refreshtoken*",
  ]),
  ...entries("permission", "Decides who may do what", ["*permission*", "*sandbox*", "*bypass*"]),
  ...entries("ci", "Controls automated builds or repository protection", [
    ".github/workflows/", ".github/actions/", ".github/rulesets/", ".circleci/", ".buildkite/",
    "action.yml", "action.yaml", "ruleset*", "CODEOWNERS", ".gitlab-ci.yml", "Jenkinsfile",
    "Dockerfile*", "Containerfile*", "Makefile", "CMakeLists.txt", "build.gradle*", "turbo.json", "tsconfig*.json",
  ]),
  ...entries("ci", "Controls which dependencies are installed or built", [
    "package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml",
    "pnpm-workspace.yaml", "bun.lock", "bun.lockb", "Cargo.toml", "Cargo.lock", "go.mod", "go.sum",
    "Gemfile", "Gemfile.lock", "composer.json", "composer.lock", "pyproject.toml",
    "requirements*.txt", "Pipfile", "Pipfile.lock", "poetry.lock", "uv.lock",
    "pom.xml", "gradle.lockfile", "packages.lock.json", "*.csproj", "flake.lock",
  ]),
  ...entries("ci", "Configures the build or its tools", ["*.config.*", "*.yml", "*.yaml", "*.toml"]),
  ...entries("data", "Controls persisted data or its schema", [
    "data", "schema*", "store", "stores", "store.*", "*-store.*", "*migrat*", "*.sql", "*backup*", "*uninstall*", "*redact*",
  ]),
  ...entries("concurrency", "Controls ordering, retries or mutual exclusion", [
    "concurrency*", "lock", "locks", "lock.*", "lease*", "*-lease*", "queue*", "retry*", "retries*",
  ]),
  ...entries("money", "Controls money movement, cost or billing", [
    "money*", "cost", "costs", "cost.*", "cost-*", "billing*", "payment*", "pricing*",
  ]),
];

export type RiskMapProblem = "map-not-json" | "map-invalid" | "map-lacks-general-entry";

const entryKey = ({ kind, match, pattern }: RiskMapEntry) => JSON.stringify([kind, match, pattern.toLowerCase()]);

export function parseRiskMap(text: string): { map: RiskMap } | { problem: RiskMapProblem; cause: unknown } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { problem: "map-not-json", cause: error };
  }
  if (!isRiskMap(value)) return { problem: "map-invalid", cause: "not a risk map" };
  const byKey = new Map(value.hardFlags.map((entry) => [entryKey(entry), entry]));
  if (byKey.size !== value.hardFlags.length) return { problem: "map-invalid", cause: "duplicate entry" };
  // An exclusion on a general entry would drop it for part of the repository.
  const lacking = generalRiskEntries.find((entry) => !byKey.has(entryKey(entry)) || byKey.get(entryKey(entry))?.notUnder !== undefined);
  return lacking ? { problem: "map-lacks-general-entry", cause: lacking.pattern } : { map: value };
}

export function matchesEntry(path: string, entry: RiskMapEntry): boolean {
  const lower = path.toLowerCase();
  const pattern = entry.pattern.toLowerCase();
  if (entry.notUnder?.some((prefix) => lower.startsWith(prefix.toLowerCase()))) return false;
  if (entry.match === "path") return lower === pattern;
  if (entry.match === "prefix") return lower.startsWith(pattern);
  const parts = entry.match === "name" ? [posix.basename(lower)] : lower.split("/");
  // A shared prefix lets Node's glob matcher include leading dots in the match.
  return parts.some((part) => posix.matchesGlob(`_${part}`, `_${pattern}`));
}
