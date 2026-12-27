import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openReviewHistory, openReviewRoundWriter } from "../src/index.ts";
import {
  assessReview, decideReview, generalRiskEntries, parseRiskMap, RISK_RULES, riskScore, type DecideInput, type ReviewedFile,
} from "../src/risk/index.ts";
import { matchesEntry } from "../src/risk/risk-map.ts";
import type { ReviewRoundInput } from "../src/round/index.ts";
import { loadSql } from "./support.mts";

const map = { version: 1 as const, hardFlags: generalRiskEntries };
const onPulls = ["on:\n  pull_request:\njobs: {}\n"];
const change = (filename: string, extra: Partial<ReviewedFile> = {}): ReviewedFile =>
  ({ filename, status: "modified", additions: 3, deletions: 1, ...extra });
const decide = (filename: string | ReviewedFile[], score = 0.2, extra: Partial<DecideInput> = {}) => {
  const files = typeof filename === "string" ? [change(filename)] : filename;
  const { level, reasons } = decideReview({ files, score, map, recentRound: true, workflows: onPulls, ...extra });
  return `${level}: ${reasons.join(" ")}`;
};

void test("the rules give the level at each limit, with every reason that holds", () => {
  const cases: [string, string][] = [
    [decide("src/a.ts", 0.04999), "none: very-low-score"],
    [decide("src/a.ts", 0.05), "quick: ordinary"],
    [decide("src/a.ts", 0.39999), "quick: ordinary"],
    [decide("src/a.ts", 0.4), "full: score-full"],
    [decide("src/lease.ts", 0.29999), "quick: dangerous-place"],
    [decide("src/lease.ts", 0.3), "full: dangerous-place"],
    [decide("src/oauth.ts", 0.01), "full: auth-place very-low-score"],
    [decide("src/permission-mode.ts", 0.01), "full: permission-place very-low-score"],
    [decide("package.json", 0.01), "quick: build-file very-low-score"],
    [decide([change("test/a.test.mts", { status: "removed" })], 0.01), "quick: test-removed very-low-score"],
    [decide([change("logo.png", { additions: 0, deletions: 0 })], 0.01), "quick: no-line-counts very-low-score"],
    [decide([change("src/a.ts", { modeChanged: true })], 0.01), "quick: mode-change very-low-score"],
    [decide("src/a.ts", 0.01, { map: undefined }), "quick: no-map very-low-score"],
    [decide("src/a.ts", 0.01, { recentRound: false }), "quick: no-recent-round very-low-score"],
    [decide("src/a.ts", 0.01, { recentRound: undefined }), "quick: no-recent-round very-low-score"],
    [decide("src/a.ts", 0.01, { workflows: ["on: [push]\n"] }), "quick: no-pr-workflow"],
    [decide("src/a.ts", 0.01, { workflows: [...onPulls, "on: [unclosed\n"] }), "quick: workflow-not-parsed"],
    [decide("src/a.ts", 0.2, { workflows: ["on: [unclosed\n"] }), "quick: ordinary"],
    [decide("src/oauth.ts", 0.5, { unread: ["unread-store"] }), "could-not-decide: unread-store auth-place score-full"],
  ];
  assert.deepEqual(cases.map(([actual]) => actual), cases.map(([, expected]) => expected));
});

void test("the rules hold these numbers and seats under this version", () => {
  assert.deepEqual(RISK_RULES, {
    version: 1, noneBelow: 0.05, fullFromDangerous: 0.3, fullFrom: 0.4, quickSeats: ["codex-gpt-6.2-sol", "sonnet", "conventions"],
  });
});

void test("instruction files are never harmless, a plan is, and a README that is a link is not", () => {
  for (const path of ["shared/AGENTS.md", "claude/skills/orchestrator/SKILL.md", "prompts/review.txt", "GEMINI.md"]) {
    assert.equal(decide(path, 0.01), "quick: instruction-file very-low-score", path);
  }
  for (const path of ["openspec/changes/x/proposal.md", "docs/guide.md", "README", "LICENSE"]) {
    assert.equal(decide(path, 0.5), "none: harmless-text score-full", path);
  }
  assert.equal(decide([change("README.md", { link: true })], 0.2), "quick: link");
  assert.equal(decide("docs/package.json", 0.2), "quick: build-file");
});

void test("the same small change is full in a key file and none in a test file", () => {
  assert.equal(decide("src/credential-vault.ts", 0.01), "full: auth-place very-low-score");
  assert.equal(decide("test/credential-vault.test.mts", 0.01), "none: very-low-score");
});

void test("a plan in a folder named after a sign-in is no place, a key file beside it is", () => {
  const plan = change("openspec/changes/fleet-agent-cli-sign-in/tasks.md");
  assert.equal(decide([plan], 0.2), "none: harmless-text");
  assert.equal(decide([plan, change("src/credential-vault.ts")], 0.2), "full: auth-place");
});

void test("a rename out of a dangerous folder keeps the place", () => {
  const moved = change("src/ui/panel.ts", { status: "renamed", previousFilename: "src/auth/panel.ts" });
  assert.equal(decide([moved], 0.2), "full: auth-place");
});

const headSha = "a".repeat(40);
const mergeBase = "c".repeat(40);
const at = "2026-12-01T00:00:00.000Z";
const target = { repository: "owner/rounds", pr: 1, base: "main", headSha, at };
const captured = JSON.parse(readFileSync(new URL("./fixtures/old-round-writer.json", import.meta.url), "utf8")) as {
  fixtures: { input: ReviewRoundInput }[];
};

function history(context: TestContext, repo = "owner/rounds") {
  const directory = mkdtempSync(join(tmpdir(), "review-rules-"));
  const databasePath = join(directory, "history.db");
  const sql = new DatabaseSync(databasePath);
  loadSql(sql, readFileSync(new URL("./revision-2.sql", import.meta.url), "utf8"),
    "INSERT INTO store_meta VALUES ('schema_revision', '2')");
  sql.close();
  const writer = openReviewRoundWriter({ databasePath, environment: {} });
  const recorded = writer.recordRound({ ...captured.fixtures[0]!.input, repo, pr: 2, correlationId: "pr:2", targetRef: "other",
    changedFiles: ["src/elsewhere.ts"] }, "2026-11-20T00:00:00.000Z");
  assert.ok(recorded.ok, JSON.stringify(recorded));
  const reader = openReviewHistory({ databasePath, environment: {} });
  context.after(() => {
    writer.close();
    reader.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return reader;
}

type Contents = Record<string, string | { mode: string; text: string }>;
const file = (filename: string) => ({ filename, status: "modified", additions: 1, deletions: 0 });

// Answers as GitHub does for a comparison, the two trees and their blobs.
function github(base: Contents, files = [file("src/a.ts")], headModes: Record<string, string> = {}) {
  const blobs = new Map<string, string>();
  const tree = (rows: object[]) => ({ truncated: false, tree: rows });
  const baseRows = Object.entries(base).map(([path, content], index) => {
    const { mode, text } = typeof content === "string" ? { mode: "100644", text: content } : content;
    blobs.set(String(index), text);
    return { path, mode, type: "blob", sha: String(index) };
  });
  const headRows = files.map(({ filename }) => ({ path: filename, mode: headModes[filename] ?? "100644", type: "blob", sha: "head" }));
  return (endpoint: string): Promise<unknown> => {
    if (endpoint.includes("/compare/")) {
      return Promise.resolve({ status: "ahead", total_commits: 1, commits: [{ sha: headSha }], merge_base_commit: { sha: mergeBase }, files });
    }
    if (endpoint.includes(`/git/trees/${mergeBase}`)) return Promise.resolve(tree(baseRows));
    if (endpoint.includes(`/git/trees/${headSha}`)) return Promise.resolve(tree(headRows));
    const text = blobs.get(endpoint.split("/git/blobs/")[1] ?? "");
    if (text === undefined) return Promise.reject(new Error(`404 ${endpoint}`));
    return Promise.resolve({ encoding: "base64", content: Buffer.from(text).toString("base64") });
  };
}

const workflow = { ".github/workflows/ci.yml": onPulls[0]! };
const mapText = (extra: object = {}) => JSON.stringify({ ...map, ...extra });

void test("each way a map cannot be read has its own name", async (context) => {
  const store = history(context);
  const reasonsFor = async (request: (endpoint: string) => Promise<unknown>) => {
    const { level, reasons } = await assessReview(target, request, store);
    assert.equal(level, "could-not-decide");
    return reasons.filter((reason) => reason.startsWith("map-") || reason.startsWith("unread-"));
  };
  const dropped = JSON.stringify({ version: 1, hardFlags: generalRiskEntries.slice(1) });
  const unexplained = JSON.stringify({ version: 1, hardFlags: [...generalRiskEntries, { kind: "data", match: "name", pattern: "x", addedOn: "2026-12-27" }] });
  const answering = github({ ".cairn/risk-map.json": mapText() });
  const without = (part: string) => (endpoint: string) => endpoint.includes(part) ? Promise.reject(new Error("404")) : answering(endpoint);

  assert.deepEqual(await reasonsFor(github({ ".cairn/risk-map.json": dropped })), ["map-lacks-general-entry"]);
  assert.deepEqual(await reasonsFor(github({ ".cairn/risk-map.json": unexplained })), ["map-invalid"]);
  assert.deepEqual(await reasonsFor(github({ ".cairn/risk-map.json": mapText({ earlierNames: ["not a name"] }) })), ["map-invalid"]);
  assert.deepEqual(await reasonsFor(github({ ".cairn/risk-map.json": "{" })), ["map-not-json"]);
  assert.deepEqual(await reasonsFor(without("/git/blobs/")), ["map-unreadable"]);
  assert.deepEqual(await reasonsFor(without(`/git/trees/${mergeBase}`)), ["map-unreadable"]);
  assert.deepEqual(await reasonsFor((endpoint) => endpoint.includes(`/git/trees/${mergeBase}`)
    ? Promise.resolve({ truncated: true, tree: [] }) : answering(endpoint)), ["map-unreadable"]);
  assert.deepEqual(await reasonsFor(without(`/git/trees/${headSha}`)), ["unread-change"]);
  assert.deepEqual(await reasonsFor(without("/compare/")), ["unread-change"]);
});

void test("an unread workflow or store leaves the level undecided", async (context) => {
  const store = history(context);
  const answering = github({ ...workflow });
  const noBlob = await assessReview(target, (endpoint) => endpoint.includes("/git/blobs/") ? Promise.reject(new Error("502")) : answering(endpoint), store);
  assert.deepEqual([noBlob.level, noBlob.reasons.includes("unread-workflows")], ["could-not-decide", true]);
  store.close();
  const closed = await assessReview(target, answering, store);
  assert.deepEqual([closed.level, closed.reasons.includes("unread-store"), closed.causes.length], ["could-not-decide", true, 1]);
  const unreadChange = await assessReview(target, () => Promise.reject(new Error("503")), store);
  assert.deepEqual([unreadChange.level, String(unreadChange.causes[0])], ["could-not-decide", "Error: 503"]);
});

void test("a change that edits the map is judged by the map of its base", async (context) => {
  const answer = await assessReview(target,
    github({ ".cairn/risk-map.json": mapText(), ...workflow }, [file(".cairn/risk-map.json")]), history(context));
  assert.deepEqual([answer.level, answer.reasons], ["full", ["map-changed"]]);
});

void test("the map's earlier names reach the history", async (context) => {
  const store = history(context, "owner/rounds-archive");
  const reasons = async (extra: object) =>
    (await assessReview(target, github({ ".cairn/risk-map.json": mapText(extra), ...workflow }), store)).reasons;
  assert.ok((await reasons({})).includes("no-recent-round"));
  assert.ok(!(await reasons({ earlierNames: ["owner/rounds-archive"] })).includes("no-recent-round"));
});

void test("a link and a changed file mode are read from the two trees", async (context) => {
  const store = history(context);
  const base: Contents = { ".cairn/risk-map.json": mapText(), ...workflow, "README.md": "text", "src/run.ts": "text" };
  const read = async (name: string, mode: string) =>
    (await assessReview(target, github(base, [file(name)], { [name]: mode }), store)).reasons;
  assert.ok((await read("README.md", "120000")).includes("link"));
  assert.ok((await read("src/run.ts", "100755")).includes("mode-change"));
});

const root = fileURLToPath(new URL("../../../", import.meta.url));
function repositoryPaths(folder = root): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    if (["node_modules", "dist", ".git", ".turbo"].includes(entry.name)) return [];
    const path = join(folder, entry.name);
    return entry.isDirectory() ? repositoryPaths(path) : [relative(root, path).split(sep).join("/")];
  });
}

void test("Cairn's map is valid, names its earlier repository, and each of its own entries matches a path", () => {
  const parsed = parseRiskMap(readFileSync(join(root, ".cairn/risk-map.json"), "utf8"));
  assert.ok("map" in parsed, JSON.stringify(parsed));
  assert.deepEqual(parsed.map.earlierNames, ["trig-point/cairn-private-archive"]);
  const general = new Set(generalRiskEntries.map((entry) => JSON.stringify(entry)));
  const paths = repositoryPaths();
  const idle = parsed.map.hardFlags.filter((entry) => !general.has(JSON.stringify(entry)) && !paths.some((path) => matchesEntry(path, entry)));
  assert.deepEqual(idle.map((entry) => entry.pattern), []);
});

// Lines, files, areas, entropy, test, doc, deleted and new-file shares, ci, prs30, hot60, level.
const missedByQuickPanel = [
  [77, 2, 1, 0.998905, 0.480519, 0, 0.441558, 0, 0, 13, 1, "quick"],
  [300, 9, 1, 0.861173, 0.44, 0, 0.066667, 0.333333, 0, 77, 3, "quick"],
  [139, 8, 2, 0.781834, 0.410072, 0.129496, 0.201439, 0, 0, 9, 5, "quick"],
  [386, 4, 1, 0.912443, 0.681347, 0, 0.160622, 0, 0, 62, 2, "quick"],
  [406, 4, 1, 0.716763, 0.487685, 0, 0.004926, 0.5, 0, 58, 1, "quick"],
  [558, 12, 1, 0.816814, 0.473118, 0, 0.268817, 0, 0, 52, 6, "quick"],
  [59, 5, 2, 0.668651, 0.644068, 0, 0.169492, 0, 0, 26, 3, "quick"],
  [79, 2, 1, 0.870188, 0.291139, 0, 0.341772, 0, 0, 80, 1, "quick"],
  [82, 8, 3, 0.704, 0.378049, 0, 0.256098, 0, 0, 20, 2, "quick"],
] as const;

void test("changes in which a quick panel missed a serious finding, on score alone", () => {
  for (const [lines, files, areas, entropy, tests, docs, deleted, fresh, ci, prs30, hot60, level] of missedByQuickPanel) {
    const score = riskScore({ lines, files, areas, entropy, tests, docs, deleted, fresh, ci, prs30, hot60 });
    assert.equal(decide("src/a.ts", score), `${level}: ordinary`, `${score}`);
  }
});
