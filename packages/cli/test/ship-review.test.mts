import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { defaultReviewModelSettings } from "@cairn/contract";
import { fallbackReviewRoster, provisionReviewAdmission, ReviewAdmission, reviewBootIdentity, resolveReviewRoster } from "@cairn/critic-harness";
import { startLocalReviewHistoryListener } from "@cairn/connector";
import { runPanel, runReviewPanelCommand } from "../src/review-panel/command.ts";
import { parseReviewPanelOptions } from "../src/review-panel/options.ts";
import { runShipReviewCommand } from "../src/review-panel/ship-review.ts";
import type { PanelEnvelope } from "../src/review-panel/panel-envelope.ts";
import { readReviewRunManifest } from "../src/review-panel/run-state.ts";
import { gitIn } from "./support/backup-sandbox.mts";

import { echoingCodex, repoAnswer, storedRunFixture } from "./support/review-panel-fixtures.mts";

const posix = { skip: process.platform !== "darwin" && process.platform !== "linux" };
const expected = "a".repeat(40);
type Result = { ok: boolean; kind: string; runDir: string; envelope: PanelEnvelope;
  manifest: unknown;
  reason?: string;
  envelopeHash?: string;
  transcripts?: Record<string, string>;
  adapted: { inventory: { unavailable: { seat: string }[] } };
};

function scratch(context: TestContext) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "c4326-")));
  context.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function run(args: string[], execution: NonNullable<Parameters<typeof runShipReviewCommand>[2]> = {}) {
  const output: string[] = [];
  const code = await runShipReviewCommand(args, line => output.push(line), execution);
  return { code, result: JSON.parse(output[0]!) as Result };
}

void test("ship waits for the panel and returns its exact-head artifacts", posix, async context => {
  const root = scratch(context), repo = join(root, "checkout"), prompt = join(root, "focus.md"), artifactRoot = join(root, "artifacts");
  mkdirSync(repo);
  gitIn(repo, ["init", "-q"]);
  gitIn(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base"]);
  const head = gitIn(repo, ["rev-parse", "HEAD"]).trim();
  gitIn(repo, ["update-ref", "refs/remotes/origin/main", head]);
  writeFileSync(prompt, "Review the fixture");
  const admission = join(root, "admission");
  await provisionReviewAdmission("fixture", admission);
  const dirty = join(repo, "dirty");
  let statusAtPublication: string | undefined;
  let now = 100;
  const execution = { artifactRoot, admissionDirectory: admission, openAdmission: async () => {
    const opened = await ReviewAdmission.open(admission, {
      boot: reviewBootIdentity(), wall: () => now, now: () => now, inspect: () => "fixture-owner",
    });
    const finish = opened.finish.bind(opened);
    opened.finish = (id, drained, result) => {
      const read = readReviewRunManifest(join(artifactRoot, id));
      if (result?.exitCode === 0 && read.kind === "ok") statusAtPublication = read.manifest.status;
      return finish(id, drained, result);
    };
    const endBurst = opened.endBurst.bind(opened);
    opened.endBurst = id => { endBurst(id); if (id === "changed-run") writeFileSync(dirty, "changed"); };
    return opened;
  } };
  const args = ["run", "--expected-head", head, "--request-id", "ship-fixture", "--repo", repo, "--prompt-file", prompt,
    "--include", "codex-gpt-6.2-sol", "--sidecar-dir", join(root, "unused-sidecars")];
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), echoingCodex, { mode: 0o700 });
  const codexHome = join(root, "codex-home");
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  context.mock.property(process, "env", { ...process.env, CODEX_HOME: codexHome, PATH: [bin, process.env.PATH].join(delimiter) });
  writeFileSync(dirty, "dirty");
  assert.equal((await run(args, execution)).code, 2);
  rmSync(dirty);
  const first = await run(args, execution);
  assert.equal(statusAtPublication, "completed");
  assert.equal(first.code, 0, JSON.stringify(first.result));
  assert.equal(first.result.envelope.headSha, head);
  assert.deepEqual(first.result.manifest, JSON.parse(readFileSync(join(first.result.runDir, "run.json"), "utf8")));
  assert.equal(first.result.envelope.seats[0]?.outcome.verdict, "SHIP");
  const index = fallbackReviewRoster.findIndex(row => row.seat.id === "codex-gpt-6.2-sol");
  const original = fallbackReviewRoster[index];
  assert.ok(original);
  fallbackReviewRoster[index] = { ...original, selection: "off" };
  try { assert.deepEqual(await run(args, execution), first); }
  finally { fallbackReviewRoster[index] = original; }
  assert.equal(await runReviewPanelCommand(args.slice(3), () => {}, execution), 2);
  const wrong = await run(args.map(arg => arg === head ? expected : arg === "ship-fixture" ? "wrong-head" : arg), execution);
  assert.equal(wrong.code, 2);
  assert.equal(existsSync(join(artifactRoot, "wrong-head")), false);
  now += 60_000;
  const changed = args.map(arg => arg === "ship-fixture" ? "changed-run" : arg);
  assert.equal((await run(changed, execution)).code, 2);
});

void test("ship reports why its reviewer selection was refused", posix, async context => {
  const fixture = await storedRunFixture(context);
  const { code, result } = await run(["run", "--expected-head", fixture.head, "--request-id", "invalid-seat",
    "--repo", fixture.repo, "--prompt-file", fixture.prompt, "--include", "unknown-reviewer"], fixture.execution);
  assert.equal(code, 2);
  assert.match(result.reason ?? "", /Unknown or retired seat in --include: unknown-reviewer/u);
});

void test("ship reports a round refused before admission when the only launcher is missing", posix, async context => {
  const root = scratch(context), repo = join(root, "checkout"), prompt = join(root, "focus.md"), artifactRoot = join(root, "artifacts");
  mkdirSync(repo);
  gitIn(repo, ["init", "-q"]);
  gitIn(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base"]);
  const head = gitIn(repo, ["rev-parse", "HEAD"]).trim();
  gitIn(repo, ["update-ref", "refs/remotes/origin/main", head]);
  writeFileSync(prompt, "Review the fixture");
  const admission = join(root, "admission");
  await provisionReviewAdmission("fixture", admission);
  // Claude alone is set up, and its program is not on the PATH, so no reviewer starts.
  const names = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "PATH", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "MUSE_AUTH_PATH", "YO_PROXY_URL", "YO_PROXY_SECRET",
    "CAIRN_REVIEW_GATEWAY_BASE_URL", "CAIRN_REVIEW_GATEWAY_HEADER_FILE", "CAIRN_REVIEW_GOOGLE_BASE_URL", "CAIRN_REVIEW_GOOGLE_HEADER_FILE"];
  const prior = names.map(name => [name, process.env[name]] as const);
  context.after(() => { for (const [name, value] of prior) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  for (const name of names) delete process.env[name];
  const bin = join(root, "empty-bin");
  mkdirSync(bin);
  Object.assign(process.env, { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), PATH: bin });
  mkdirSync(join(root, "home", ".claude", "projects"), { recursive: true });
  const execution = { artifactRoot, admissionDirectory: admission, openAdmission: () => ReviewAdmission.open(admission, {
    boot: reviewBootIdentity(), wall: () => 100, now: () => 100, inspect: () => "fixture-owner",
  }) };
  const { code, result } = await run(["run", "--expected-head", head, "--request-id", "one-company", "--repo", repo, "--prompt-file", prompt], execution);
  assert.equal(code, 2, JSON.stringify(result));
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /No review seat can run.*sonnet: claude launcher is unavailable/su);
  assert.equal(existsSync(join(artifactRoot, "one-company")), false);
});

void test("ship reads the sidecar of a stored review whose seat ID contains an underscore", posix, async context => {
  const fixture = await storedRunFixture(context);
  const artifactRoot = join(dirname(fixture.repo), "artifacts");
  const args = ["--expected-head", fixture.head, "--request-id", "ship-derived", "--repo", fixture.repo,
    "--prompt-file", fixture.prompt, "--base-remote", "fixture", "--panel", "auto"];
  const roster = resolveReviewRoster([{ provider: "codex", model: "review_fixture", effort: "xhigh", on: true }],
    defaultReviewModelSettings().conventions).filter(row => row.seat.kind === "codex");
  const codex = join(process.env.PATH!.split(delimiter)[0]!, "codex");
  writeFileSync(codex, echoingCodex.replace('slug: "gpt-6.2-sol"', 'slug: "review_fixture"'), { mode: 0o700 });
  const options = parseReviewPanelOptions(args, roster);
  assert.ok(options !== "help");
  const [seat] = options.seats;
  assert.match(seat!.id, /_/u);
  const execution = { ...fixture.execution, artifactRoot, askWhoWorks: () => Promise.resolve(repoAnswer("worker")) };
  assert.equal(await runPanel(options, readFileSync(fixture.prompt, "utf8"), () => {}, execution), 0, fixture.errors.join(""));
  const { code, result } = await run(["run", ...args], execution);
  assert.equal(code, 0, JSON.stringify(result));
  assert.deepEqual(Object.keys(result.transcripts ?? {}), [seat!.id]);
});

async function movingCheckout(context: TestContext, move: "base-during-seats" | "base-while-queued" | "head") {
  const root = scratch(context), repo = join(root, "checkout"), prompt = join(root, "focus.md"), artifactRoot = join(root, "artifacts");
  mkdirSync(repo);
  const commit = (message: string) => gitIn(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-qm", message]);
  gitIn(repo, ["init", "-q"]);
  commit("base");
  const pinned = gitIn(repo, ["rev-parse", "HEAD"]).trim();
  gitIn(repo, ["update-ref", "refs/remotes/origin/main", pinned]);
  commit("reviewed");
  const head = gitIn(repo, ["rev-parse", "HEAD"]).trim();
  const later = gitIn(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit-tree", "-p", head, "-m", "later", `${head}^{tree}`]).trim();
  const moveBase = () => { gitIn(repo, ["update-ref", "refs/remotes/origin/main", later]); };
  writeFileSync(prompt, "Review the fixture");
  const admission = join(root, "admission");
  await provisionReviewAdmission("fixture", admission);
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), echoingCodex, { mode: 0o700 });
  const codexHome = join(root, "codex-home");
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  context.mock.property(process, "env", { ...process.env, CODEX_HOME: codexHome, PATH: [bin, process.env.PATH].join(delimiter) });
  const execution = { artifactRoot, openAdmission: async () => {
    const opened = await ReviewAdmission.open(admission, {
      boot: reviewBootIdentity(), wall: () => 100, now: () => 100, inspect: () => "fixture-owner",
    });
    const grant = opened.grant.bind(opened);
    opened.grant = (...parameters) => { if (move === "base-while-queued") moveBase(); return grant(...parameters); };
    const endBurst = opened.endBurst.bind(opened);
    opened.endBurst = id => {
      endBurst(id);
      if (move === "base-during-seats") moveBase();
      if (move === "head") commit("moved");
    };
    return opened;
  } };
  const args = ["run", "--expected-head", head, "--request-id", "moving-run", "--repo", repo, "--prompt-file", prompt,
    "--include", "codex-gpt-6.2-sol"];
  return { args, execution, pinned, head, later, reviews: join(artifactRoot, "moving-run"),
    base: () => gitIn(repo, ["rev-parse", "refs/remotes/origin/main"]).trim() };
}

async function assertPinnedBase(context: TestContext, move: "base-during-seats" | "base-while-queued") {
  const fixture = await movingCheckout(context, move);
  const { code, result } = await run(fixture.args, fixture.execution);
  assert.equal(fixture.base(), fixture.later);
  assert.equal(code, 0, JSON.stringify(result));
  const { baseCommit } = result.manifest as { baseCommit?: string };
  assert.equal(baseCommit, fixture.pinned);
  assert.notEqual(baseCommit, fixture.head);
  assert.notEqual(baseCommit, fixture.later);
}

void test("ship keeps the pinned base when the base ref moves during the seats", posix, async context => {
  await assertPinnedBase(context, "base-during-seats");
});

void test("ship reviews the fingerprinted base when the base ref moves while queued", posix, async context => {
  await assertPinnedBase(context, "base-while-queued");
});

void test("ship refuses a moved head and names the finished reviews", posix, async context => {
  const fixture = await movingCheckout(context, "head");
  const errors: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  context.mock.method(process.stderr, "write", (text: string) => { errors.push(text); return write(text); });
  assert.equal((await run(fixture.args, fixture.execution)).code, 2);
  assert.ok(errors.join("").includes(`changed during the run; finished reviews are in ${fixture.reviews}`), errors.join(""));
  assert.equal(existsSync(join(fixture.reviews, "codex-gpt-6.2-sol.json")), true);
});

void test("ship lists the files left out, refuses the run ID under other paths, and starts nothing for a refused path", posix, async context => {
  const root = scratch(context), repo = join(root, "checkout"), prompt = join(root, "focus.md"), artifactRoot = join(root, "artifacts");
  mkdirSync(repo);
  const commit = (message: string) => gitIn(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-qm", message]);
  gitIn(repo, ["init", "-q"]);
  commit("base");
  gitIn(repo, ["update-ref", "refs/remotes/origin/main", gitIn(repo, ["rev-parse", "HEAD"]).trim()]);
  for (const name of ["generated.txt", "[id].txt", "kept.txt"]) writeFileSync(join(repo, name), `${name}\n`);
  gitIn(repo, ["add", "."]);
  commit("reviewed");
  const head = gitIn(repo, ["rev-parse", "HEAD"]).trim();
  writeFileSync(prompt, "Review the fixture");
  const admission = join(root, "admission");
  await provisionReviewAdmission("fixture", admission);
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), echoingCodex, { mode: 0o700 });
  const codexHome = join(root, "codex-home");
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  context.mock.property(process, "env", { ...process.env, CODEX_HOME: codexHome, PATH: [bin, process.env.PATH].join(delimiter) });
  const errors: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  context.mock.method(process.stderr, "write", (text: string) => { errors.push(text); return write(text); });
  const execution = { artifactRoot, openAdmission: () => ReviewAdmission.open(admission, {
    boot: reviewBootIdentity(), wall: () => 100, now: () => 100, inspect: () => "fixture-owner",
  }) };
  const attempt = (...paths: string[]) => run(["run", "--expected-head", head, "--request-id", "leave-out-run", "--repo", repo,
    "--prompt-file", prompt, "--include", "codex-gpt-6.2-sol", ...paths.flatMap(path => ["--leave-out", path])], execution);
  const refused = async (paths: string[], reason: RegExp) => {
    errors.length = 0;
    assert.equal((await attempt(...paths)).code, 2);
    assert.match(errors.join(""), reason);
  };
  await refused(["generated.txt", "absent.txt"], /--leave-out matches no changed file: absent\.txt/u);
  await refused(["generated.*"], /matches no changed file/u);
  await refused(["generated.txt", "[id].txt", "kept.txt"], /--leave-out leaves no changed file to review/u);
  assert.equal(existsSync(join(artifactRoot, "leave-out-run")), false);
  const first = await attempt("generated.txt", "[id].txt");
  assert.equal(first.code, 0, JSON.stringify(first.result));
  assert.deepEqual(first.result.envelope.filesNotInPatch, ["[id].txt", "generated.txt"]);
  assert.deepEqual(await attempt("[id].txt", "generated.txt"), first);
  await refused(["generated.txt"], /Request ID was used for a different review/u);
  await refused([], /Request ID was used for a different review/u);
});

void test("ship reads linked records through the authenticated local route", posix, async context => {
  const stateRoot = scratch(context), credentialPath = join(stateRoot, "credential.json");
  const credential = { nodeId: "ship-fixture", secret: "synthetic-review-secret" };
  chmodSync(stateRoot, 0o700);
  writeFileSync(credentialPath, JSON.stringify(credential), { mode: 0o600 });
  const paths = { stateRoot, credentialPath };
  const roundKey = JSON.stringify(["example/repo", "review-fixture", expected]);
  const records = [{ roundKey, targetRef: expected, seat: "codex" }];
  let readback = records;
  const listener = await startLocalReviewHistoryListener(paths, credential, operation => {
    assert.deepEqual(operation, { name: "review_query", arguments: { roundKey } });
    return Promise.resolve({ outcome: "tool-result", result: { content: [{ type: "text", text: JSON.stringify(readback) }] } });
  });
  try {
    const args = ["records", "--round-key", roundKey, "--expected-head", expected];
    const execution = { historyRoute: () => Promise.resolve(paths) };
    assert.deepEqual(await run(args, execution), { code: 0, result: { ok: true, kind: "records", records } });
    readback = [{ ...records[0]!, targetRef: "b".repeat(40) }];
    assert.equal((await run(args, execution)).code, 2);
    readback = [];
    assert.equal((await run(args, execution)).result.kind, "history-missing");
  } finally { await listener.close(); }
});

void test("ship run prints its result before the saved run is sent", posix, async context => {
  const fixture = await storedRunFixture(context);
  const printed: string[] = [];
  const printedAtSend: string[][] = [];
  let asked = 0;
  const exitCode = await runShipReviewCommand(["run", "--expected-head", fixture.head, "--request-id", "ship-run-1", "--prompt-file", fixture.prompt,
    "--repo", fixture.repo, "--base-remote", "fixture", "--include", "codex-gpt-6.2-sol"], line => printed.push(line),
    { ...fixture.execution, readCompanies: () => { asked += 1; return Promise.resolve({ state: "unknown" as const }); },
      sendPanelRun: () => { printedAtSend.push([...printed]); return Promise.resolve({ kind: "unreached", why: "host down" }); } });
  assert.equal(exitCode, 0);
  assert.equal((JSON.parse(printed[0]!) as { ok: boolean }).ok, true);
  assert.deepEqual(printedAtSend, [printed]);
  assert.equal(asked, 0, "an unreached host is not asked a second time");
});
