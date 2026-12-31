import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import * as contract from "@cairn/contract";
import { GITHUB_API_ORIGIN } from "@cairn/contract/config";
import { openReviewHistory, openReviewRoundWriter } from "../src/index.ts";
import {
  assessReview, decideReview, generalRiskEntries, parseRiskMap, RISK_RULES, riskScore, type DecideInput, type ReviewedFile,
} from "../src/risk/index.ts";
import { TEST } from "../src/risk/diff-facts.ts";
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
    [decide("test/a.test.mts", 0.04999), "none: very-low-score"],
    [decide("test/a.test.mts", 0.05), "quick: ordinary"],
    [decide("src/a.ts", 0.04999), "quick: production-file very-low-score"],
    [decide("src/a.ts", 0.05), "quick: production-file"],
    [decide("src/a.ts", 0.39999), "quick: production-file"],
    [decide("src/a.ts", 0.4), "full: score-full production-file"],
    [decide("src/lease.ts", 0.29999), "quick: dangerous-place production-file"],
    [decide("src/lease.ts", 0.3), "full: dangerous-place production-file"],
    [decide("src/oauth.ts", 0.01), "full: auth-place production-file very-low-score"],
    [decide("src/permission-mode.ts", 0.01), "full: permission-place production-file very-low-score"],
    [decide("package.json", 0.01), "quick: build-file production-file very-low-score"],
    [decide([change("test/a.test.mts", { status: "removed" })], 0.01), "quick: test-removed very-low-score"],
    [decide([change("logo.png", { additions: 0, deletions: 0 })], 0.01), "quick: no-line-counts production-file very-low-score"],
    [decide([change("src/a.ts", { modeChanged: true })], 0.01), "quick: mode-change production-file very-low-score"],
    [decide("src/a.ts", 0.01, { map: undefined }), "quick: no-map production-file very-low-score"],
    [decide("src/a.ts", 0.01, { recentRound: false }), "quick: no-recent-round production-file very-low-score"],
    [decide("src/a.ts", 0.01, { recentRound: undefined }), "quick: no-recent-round production-file very-low-score"],
    [decide("src/a.ts", 0.01, { workflows: ["on: [push]\n"] }), "quick: production-file no-pr-workflow"],
    [decide("src/a.ts", 0.01, { workflows: [...onPulls, "on: [unclosed\n"] }), "quick: production-file workflow-not-parsed"],
    [decide("src/a.ts", 0.2, { workflows: ["on: [unclosed\n"] }), "quick: production-file"],
    [decide("src/oauth.ts", 0.5, { unread: ["unread-store"] }), "could-not-decide: unread-store auth-place score-full production-file"],
    [decide("src/a.ts", 0.01, { workflows: undefined }), "quick: production-file"],
  ];
  assert.deepEqual(cases.map(([actual]) => actual), cases.map(([, expected]) => expected));
});

void test("the rules hold these numbers and seats under this version", () => {
  assert.deepEqual(RISK_RULES, {
    version: 2, noneBelow: 0.05, fullFromDangerous: 0.3, fullFrom: 0.4, quickSeats: ["codex-gpt-6.2-sol", "sonnet", "conventions"],
  });
});

void test("instruction files are never harmless, a plan is, and a README that is a link is not", () => {
  for (const path of ["shared/AGENTS.md", "claude/skills/orchestrator/SKILL.md", "prompts/review.txt", "GEMINI.md"]) {
    assert.equal(decide(path, 0.01), "quick: instruction-file production-file very-low-score", path);
  }
  for (const path of ["openspec/changes/x/proposal.md", "docs/guide.md", "README", "LICENSE"]) {
    assert.equal(decide(path, 0.5), "none: harmless-text score-full", path);
  }
  assert.equal(decide([change("README.md", { link: true })], 0.2), "quick: link");
  assert.equal(decide("docs/package.json", 0.2), "quick: build-file production-file");
});

void test("a picture of the documentation is text, and a page that agents follow is an instruction file", () => {
  const picture = (filename: string, extra: Partial<ReviewedFile> = {}) =>
    change(filename, { status: "added", additions: 0, deletions: 0, ...extra });
  const moved = (from: string) => picture("docs/a.png", { status: "renamed", previousFilename: from });
  const cases: [string, ReviewedFile[], string][] = [
    ["cairn#1109", [change("README.md", { additions: 36, deletions: 12 }), picture("docs/images/agent-list.png"),
      picture("docs/images/work-board.png")], "none: harmless-text"],
    ["each picture type", ["a.PNG", "b.jpg", "c.jpeg", "d.gif", "e.webp", "f.avif"].map((name) => picture(`docs/${name}`)), "none: harmless-text"],
    ["a picture moved within docs", [moved("docs/old/a.png")], "none: harmless-text"],
    ["a picture in an app", [picture("apps/web/docs/a.png")], "quick: no-line-counts production-file"],
    ["a picture in a package", [picture("packages/cli/docs/a.png")], "quick: no-line-counts production-file"],
    ["a picture outside docs", [picture("assets/a.png")], "quick: no-line-counts production-file"],
    ["an svg", [picture("docs/a.svg")], "quick: no-line-counts production-file"],
    ["a picture moved out of an app", [moved("apps/web/a.png")], "quick: no-line-counts production-file"],
    ["a link", [picture("docs/a.png", { link: true })], "quick: no-line-counts link production-file"],
    ["a submodule", [picture("docs/a.png", { submodule: true })], "quick: no-line-counts production-file"],
    ["a mode change", [picture("docs/a.png", { modeChanged: true })], "quick: no-line-counts mode-change production-file"],
    ["a page agents follow", [change("docs/install-with-an-agent.md")], "quick: instruction-file production-file"],
  ];
  assert.deepEqual(cases.map(([name, files]) => `${name} = ${decide(files)}`), cases.map(([name, , expected]) => `${name} = ${expected}`));
});

void test("the same small change is full in a key file and none in a test file", () => {
  assert.equal(decide("src/credential-vault.ts", 0.01), "full: auth-place production-file very-low-score");
  assert.equal(decide("test/credential-vault.test.mts", 0.01), "none: very-low-score");
});

void test("a plan in a folder named after a sign-in is no place, a key file beside it is", () => {
  const plan = change("openspec/changes/fleet-agent-cli-sign-in/tasks.md");
  assert.equal(decide([plan], 0.2), "none: harmless-text");
  assert.equal(decide([plan, change("src/credential-vault.ts")], 0.2), "full: auth-place production-file");
});

void test("only text in its usual place is harmless", () => {
  const harmless = [
    "notes/a.md", "apps/web/page.mdx", "docs/notes.txt", "plans/a.txt", "openspec/changes/x/notes.txt",
    "README", "CHANGELOG.txt", "pkg/LICENSE", "NOTICE", "openspec/changes/x/.openspec.yaml", "openspec/changes/x-sign-in/.openspec.yaml",
  ];
  for (const path of harmless) assert.equal(decide(path, 0.2), "none: harmless-text", path);
  const judged = [
    "src/docs/login.ts", "plans/run.sh", "openspec/config.yaml", "scripts/bootstrap-copy-files.txt", "requirements/base.txt",
    "MUSE.md", "AGENTS.override.md", ".github/copilot-instructions.md", ".agents/x.md", "openspec/other/.openspec.yaml",
  ];
  for (const path of judged) assert.doesNotMatch(decide(path, 0.2), /^none|harmless-text/u, path);
  assert.equal(decide("src/docs/login.ts", 0.2), "full: auth-place production-file");
});

void test("a rename out of a dangerous folder keeps the place", () => {
  const moved = change("src/ui/panel.ts", { status: "renamed", previousFilename: "src/auth/panel.ts" });
  assert.equal(decide([moved], 0.2), "full: auth-place production-file");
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
    if (endpoint.includes("/commits/")) return Promise.resolve([{ number: 1 }, { number: 2 }, { number: target.pr }]);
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
  const store = history(context, "owner/rounds-archive");
  const reasonsFor = async (request: (endpoint: string) => Promise<unknown>) => {
    const { level, reasons } = await assessReview(target, request, store);
    assert.equal(level, "could-not-decide");
    return reasons.join(" ");
  };
  const dropped = JSON.stringify({ version: 1, hardFlags: generalRiskEntries.slice(1) });
  const unexplained = JSON.stringify({ version: 1, hardFlags: [...generalRiskEntries, { kind: "data", match: "name", pattern: "x", addedOn: "2026-12-27" }] });
  const answering = github({ ".cairn/risk-map.json": mapText() });
  const without = (part: string) => (endpoint: string) => endpoint.includes(part) ? Promise.reject(new Error("404")) : answering(endpoint);

  assert.equal(await reasonsFor(github({ ".cairn/risk-map.json": dropped })), "map-lacks-general-entry production-file");
  assert.equal(await reasonsFor(github({ ".cairn/risk-map.json": unexplained })), "map-invalid production-file");
  assert.equal(await reasonsFor(github({ ".cairn/risk-map.json": mapText({ earlierNames: ["not a name"] }) })), "map-invalid production-file");
  assert.equal(await reasonsFor(github({ ".cairn/risk-map.json": "{" })), "map-not-json production-file");
  assert.equal(await reasonsFor(without("/git/blobs/")), "map-unreadable production-file");
  assert.equal(await reasonsFor(without(`/git/trees/${mergeBase}`)), "unread-base unread-workflows production-file");
  assert.equal(await reasonsFor((endpoint) => endpoint.includes(`/git/trees/${mergeBase}`)
    ? Promise.resolve({ truncated: true, tree: [] }) : answering(endpoint)), "unread-base unread-workflows production-file");
  assert.equal(await reasonsFor(without(`/git/trees/${headSha}`)), "unread-change no-recent-round production-file");
  assert.equal(await reasonsFor(without("/compare/")), "unread-change");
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
  assert.deepEqual([unreadChange.level, unreadChange.missing, String(unreadChange.causes[0])], ["could-not-decide", "pull-request", "Error: 503"]);
});

void test("a change that edits the map is judged by the map of its base", async (context) => {
  const answer = await assessReview(target,
    github({ ".cairn/risk-map.json": mapText(), ...workflow }, [file(".cairn/risk-map.json")]), history(context));
  assert.deepEqual([answer.level, answer.reasons], ["full", ["map-changed", "production-file"]]);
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

void test("a map with an entry twice or with an exclusion on a general entry is refused", () => {
  const problem = (hardFlags: unknown[]) => {
    const parsed = parseRiskMap(JSON.stringify({ version: 1, hardFlags }));
    return "problem" in parsed ? parsed.problem : "accepted";
  };
  const [first, ...rest] = generalRiskEntries;
  assert.equal(problem([first, ...rest, first]), "map-invalid");
  assert.equal(problem([{ ...first!, notUnder: ["apps/"] }, ...rest]), "map-lacks-general-entry");
});

void test("a submodule is known by its mode in the trees", async (context) => {
  const base: Contents = { ".cairn/risk-map.json": mapText(), ...workflow, "vendor/lib": { mode: "160000", text: "" } };
  const answer = await assessReview(target, github(base, [file("vendor/lib")], { "vendor/lib": "160000" }), history(context));
  assert.ok(answer.reasons.includes("no-line-counts"), answer.reasons.join(" "));
});

void test("a submodule that is there only before or only after is known", async (context) => {
  const store = history(context);
  const reasons = async (before: Contents, after: string) => (await assessReview(target,
    github({ ".cairn/risk-map.json": mapText(), ...workflow, ...before }, [file("vendor/lib")], { "vendor/lib": after }), store)).reasons;
  assert.ok((await reasons({ "vendor/lib": { mode: "160000", text: "" } }, "100644")).includes("no-line-counts"));
  assert.ok((await reasons({}, "160000")).includes("no-line-counts"));
});

void test("a commit that is already in the base says so", async (context) => {
  const listed = { ...file("src/a.ts"), contents_url: `${GITHUB_API_ORIGIN}/a?ref=${headSha}` };
  const answer = await assessReview(target, (endpoint) => Promise.resolve(
    endpoint.includes("/commits/") ? [{ number: target.pr }]
      : endpoint.includes("/compare/") ? { status: "behind", merge_base_commit: { sha: headSha } }
      : endpoint.includes("/files") ? [listed]
        : { head: { sha: headSha }, base: { sha: mergeBase, ref: "main" }, changed_files: 1 },
  ), history(context));
  assert.deepEqual([answer.level, String(answer.causes[0])], ["could-not-decide", "Error: The commit is already in the base"]);
});

void test("a round of the change's own pull request is not a recent round", async (context) => {
  const store = history(context);
  const reasons = async (pr: number) =>
    (await assessReview({ ...target, pr }, github({ ".cairn/risk-map.json": mapText(), ...workflow }), store)).reasons;
  assert.ok((await reasons(2)).includes("no-recent-round"));
  assert.ok(!(await reasons(1)).includes("no-recent-round"));
});

void test("a round that replaces a round that is not stored is left out and named", async (context) => {
  const reader = history(context);
  const sql = new DatabaseSync(reader.databasePath);
  sql.exec(`PRAGMA foreign_keys = OFF;
    UPDATE review_round SET supersedes_round_key = 'gone', correlation_id = 'no-number', payload_json = '{}', round_key = 'broken'`);
  sql.close();
  const answer = await assessReview(target, github({ ".cairn/risk-map.json": mapText(), ...workflow }), reader);
  assert.deepEqual([answer.reasons.includes("unread-store"), answer.causes.map(String)],
    [false, ["Round left out, it replaces a round that is not stored: broken"]]);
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
  // An entry that only a test file matches guards nothing.
  const paths = repositoryPaths().filter((path) => !TEST.test(path));
  const idle = parsed.map.hardFlags.filter((entry) => !general.has(JSON.stringify(entry)) && !paths.some((path) => matchesEntry(path, entry)));
  assert.deepEqual(idle.map((entry) => entry.pattern), []);
});

void test("Cairn's sensitive paths are at least quick at a very low score", () => {
  const parsed = parseRiskMap(readFileSync(join(root, ".cairn/risk-map.json"), "utf8"));
  assert.ok("map" in parsed, JSON.stringify(parsed));
  const expected: Record<string, "quick" | "full"> = {
    "packages/sidecar/src/access/index.ts": "full",
    "packages/host-service/src/access-assertion.ts": "full",
    "packages/sidecar/src/gateway-keys/coordinator.ts": "full",
    "packages/host-service/src/cliproxy-paid-keys.ts": "full",
    "packages/host-service/src/windows-key-acl.ts": "full",
    "packages/corpus-core/src/corpus-auth-file.ts": "full",
    "packages/connector/src/trust/claude-trust.ts": "full",
    "packages/cli/src/revoke.ts": "full",
    "packages/contract/src/config-writer.ts": "quick",
    "install.sh": "quick",
    "packages/cli/src/install.ts": "quick",
    "packages/sidecar/src/update-command.ts": "quick",
    "scripts/deploy-release.mts": "quick",
    "packages/corpus-core/src/inbox-publisher.ts": "quick",
    "scripts/lane-allowlist.json": "quick",
    "packages/host-service/src/cliproxy-management.ts": "full",
    "packages/connector/src/github-git-relay.ts": "full",
    "packages/connector/src/transcript/mask.ts": "full",
    "packages/sidecar/src/connector-uplink/registry.ts": "full",
    "packages/sidecar/src/connector-uplink/join-server.ts": "full",
    "packages/connector/src/windows-private-pipe.ts": "full",
    "packages/connector/src/local-socket.ts": "full",
    "packages/sidecar/src/linear-webhook.ts": "full",
    "packages/connector/src/yo-adapter/request-policy.ts": "full",
    "docs/install-with-an-agent.md": "quick",
    "packages/connector/src/bin.ts": "quick",
    "packages/connector/src/agent-readings.ts": "quick",
    "packages/connector/src/claude-session-launch.ts": "quick",
    "packages/connector/src/child-environment.ts": "quick",
    "packages/sidecar/src/registry-install.ts": "quick",
  };
  assert.deepEqual(Object.keys(expected).filter((path) => !existsSync(join(root, path))), []);
  const actual = Object.fromEntries(Object.keys(expected).map((path) => [path, decide(path, 0.01, { map: parsed.map }).split(":")[0]]));
  assert.deepEqual(actual, expected);
  // At a very low score every code file is quick, so these show that the map names a dangerous place.
  for (const path of ["packages/contract/src/config-writer.ts", "install.sh", "packages/cli/src/install.ts"]) {
    assert.match(decide(path, 0.3, { map: parsed.map }), /^full: dangerous-place/u, path);
  }
  assert.equal(decide("docs/wiki/install/start.md", 0.3, { map: parsed.map }), "none: harmless-text");
});

void test("Windows PowerShell and pane-check choke points classify as full with a permission hard flag", () => {
  const parsed = parseRiskMap(readFileSync(join(root, ".cairn/risk-map.json"), "utf8"));
  assert.ok("map" in parsed, JSON.stringify(parsed));
  const expected: Record<string, string> = {
    "packages/host-service/src/windows-powershell.ts": "Runs Windows PowerShell commands at the host execution boundary",
    "packages/host-service/src/native-file.ts": "Runs Windows PowerShell and native file operations at the host execution boundary",
    "packages/host-service/src/pane-check.ts": "Verifies caller pane ownership at the agent execution boundary",
  };
  for (const [path, reason] of Object.entries(expected)) {
    assert.ok(existsSync(join(root, path)), path);
    const decision = decideReview({
      files: [change(path)],
      score: 0.01,
      map: parsed.map,
      recentRound: true,
      workflows: onPulls,
    });
    assert.equal(decision.level, "full", path);
    assert.ok(decision.reasons.includes("permission-place"), `${path}: ${decision.reasons.join(" ")}`);
    assert.deepEqual(decision.places, [{ path, kind: "permission", reason }], path);
  }
});

void test("only a test's own file name keeps a change without a review", () => {
  const levels = (paths: readonly string[]) => paths.map((path) => `${path} ${decide(path, 0.01).split(":")[0]}`);
  const helpers = ["apps/web/test/support/raw-color-scan.mts", "packages/mcp/test/support.mts", "test/fixtures/a.json", [".env", "test", "local"].join(".")];
  const tests = ["a.test.mts", "a.spec.tsx", "test_a.py", "a_test.go"];
  assert.deepEqual(levels(helpers), helpers.map((path) => `${path} quick`));
  assert.deepEqual(levels(tests), tests.map((path) => `${path} none`));
});

void test("a rename out of code, a requirements list and an instruction folder are reviewed", () => {
  const renamed = (filename: string) => [change(filename, { status: "renamed", previousFilename: "src/a.ts" })];
  assert.equal(decide(renamed("test/a.test.ts"), 0.01), "quick: production-file very-low-score");
  assert.equal(decide(renamed("docs/a.md"), 0.01), "quick: production-file very-low-score");
  assert.equal(decide("docs/requirements.txt", 0.01), "quick: build-file production-file very-low-score");
  for (const path of ["claude/skills/_shared/x.md", "claude/hooks/x.md"]) {
    assert.equal(decide(path, 0.01), "quick: instruction-file production-file very-low-score", path);
  }
});

void test("a fixture named like a test is reviewed, a test about a fixture is not", () => {
  assert.equal(decide("scripts/__config_guard_fixtures__/hostname-regex-fail.test.mts", 0.01), "quick: production-file very-low-score");
  assert.equal(decide("packages/journeys/test/install-fixture-identity.test.mts", 0.01), "none: very-low-score");
});

void test("a test that only its own file name marks is noticed when it is removed or renamed away", () => {
  assert.equal(decide([change("a_test.go", { status: "removed" })], 0.01), "quick: test-removed very-low-score");
  const renamed = [change("a.go", { status: "renamed", previousFilename: "a_test.go" })];
  assert.equal(decide(renamed, 0.01), "quick: test-removed production-file very-low-score");
});

void test("text is not called harmless when the map was not read", () => {
  const answer = decide("docs/guide.md", 0.01, { map: undefined, unread: ["map-unreadable"] });
  assert.equal(answer, "could-not-decide: map-unreadable very-low-score");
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
    assert.equal(decide("src/a.ts", score), `${level}: production-file`, `${score}`);
  }
});

void test("fast review settings and conventions match the live quick roster", () => {
  assert.equal(typeof contract.defaultReviewModelSettings, "function");
  const { fast } = contract.defaultReviewModelSettings();
  const voters = fast.filter(row => row.on).map(row => contract.reviewSeatIdentity("review", row.provider, row.model, row.effort).id);
  assert.deepEqual([...voters, contract.reviewConventionsIdentity.id], [...RISK_RULES.quickSeats]);
});
