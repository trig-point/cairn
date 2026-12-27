import { posix } from "node:path";
import { z } from "zod";

export const RISK_MAP_PATH = ".cairn/risk-map.json";

const entrySchema = z.strictObject({
  kind: z.enum(["auth", "permission", "ci", "data", "concurrency", "money"]),
  // "component" matches any folder or file name of the path, "name" only the file's own.
  match: z.enum(["path", "prefix", "component", "name"]),
  pattern: z.string().min(1),
  reason: z.string().trim().min(1),
  addedOn: z.iso.date(),
  notUnder: z.array(z.string().regex(/^[^/\\][^\\]*\/$/u)).readonly().optional(),
}).refine(({ match, pattern }) => {
  if (pattern !== pattern.trim() || pattern.includes("\\")) return false;
  if (Array.from(pattern).some((character) => character.charCodeAt(0) < 32)) return false;
  if (match === "prefix" && !pattern.endsWith("/")) return false;
  const parts = (match === "prefix" ? pattern.slice(0, -1) : pattern).split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return false;
  return (match !== "component" && match !== "name") || (parts.length === 1 && !/[![\]{}()#]/u.test(pattern));
}, { path: ["pattern"], message: "Expected a Git path, a directory prefix ending in /, or a one-name glob" }).readonly();

const riskMapSchema = z.strictObject({
  version: z.literal(1),
  /** Names this repository's rounds were stored under before. */
  earlierNames: z.array(z.string().regex(/^[\w-]+\/[\w.-]+$/u)).readonly().optional(),
  hardFlags: z.array(entrySchema).readonly(),
}).readonly();

export type RiskMap = z.infer<typeof riskMapSchema>;
export type RiskMapEntry = RiskMap["hardFlags"][number];

function entries(kind: RiskMapEntry["kind"], reason: string, patterns: readonly string[]): RiskMapEntry[] {
  return patterns.map((pattern) => ({
    kind, match: pattern.endsWith("/") ? "prefix" : "component", pattern, reason, addedOn: "2026-12-27",
  }));
}

/** The release's own list, which every repository's map must hold. */
export const generalRiskEntries: readonly RiskMapEntry[] = [
  ...entries("auth", "Signs in or handles credentials", [
    "auth", "auth.*", "auth-*", "authentication*", "authorization*", "oauth*", "*login*", "*signin*", "*sign-in*",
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
    "concurrency*", "lock", "locks", "lock.*", "*lease*", "queue*", "retry*", "retries*",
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
  const parsed = riskMapSchema.safeParse(value);
  if (!parsed.success) return { problem: "map-invalid", cause: parsed.error };
  const byKey = new Map(parsed.data.hardFlags.map((entry) => [entryKey(entry), entry]));
  if (byKey.size !== parsed.data.hardFlags.length) return { problem: "map-invalid", cause: "duplicate entry" };
  // An exclusion on a general entry would drop it for part of the repository.
  const lacking = generalRiskEntries.find((entry) => !byKey.has(entryKey(entry)) || byKey.get(entryKey(entry))?.notUnder !== undefined);
  return lacking ? { problem: "map-lacks-general-entry", cause: lacking.pattern } : { map: parsed.data };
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
