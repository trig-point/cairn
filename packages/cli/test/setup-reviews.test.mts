import { defaultReviewModelSettings, type ReviewModelSettingsAnswer } from "@cairn/contract";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { buildMemberInstallConfig } from "@cairn/contract/install-config";
import { panelSetUpInput } from "@cairn/contract/review-history-tools";
import { startLocalReviewHistoryListener } from "@cairn/connector";
import { enabledReviewSeats, fallbackReviewRoster, installedAdmissionDirectory, provisionReviewAdmission, ReviewAdmission } from "@cairn/critic-harness";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { madeUpEnvironment } from "../../../test-support/made-up-environment.mts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { oneCompanyAtSetupEnd, reviewsNotActiveLine, setupReviewStep } from "../src/setup-reviews.ts";
import { runSetupSteps } from "../src/setup-runner.ts";

const answers: SetupAnswers = { version: 1, role: "host", nodeId: "home", agents: ["claude"], gatewayKinds: [],
  destination: { hostNodeId: "home", uplinkUrl: "wss://127.0.0.1/connector", reviewResearchHost: "home", modelGatewayMachine: null } };

async function machine(context: TestContext) {
  const home = await darwinPrivateTempDirectory(join(tmpdir(), "setup-reviews-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const directory = installedAdmissionDirectory(home);
  await mkdir(join(directory, ".."), { recursive: true, mode: 0o700 });
  const environment: NodeJS.ProcessEnv = madeUpEnvironment(home);
  Object.assign(process.env, environment);
  const waits: string[] = [];
  const progress = { isTerminal: false, write: (text: string) => { waits.push(text.trimEnd()); } };
  const setup = async () => {
    const lines: string[] = [];
    const print = (line: string) => { lines.push(line); };
    const result = await runSetupSteps([setupReviewStep(print, progress)],
      { answers, environment, platform: process.platform, repositoryRoot: home }, { print });
    return { exitCode: result.exitCode, lines };
  };
  const atTheEnd = () => reviewsNotActiveLine({ answers, environment, platform: process.platform }, progress);
  return { home, environment, directory, setup, atTheEnd, waits };
}

async function contents(directory: string): Promise<Record<string, string>> {
  const names = (await readdir(directory)).filter(name => !/-(?:wal|shm)$/u.test(name)).sort();
  return Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(join(directory, name), "base64")] as const)));
}

void test("setup leaves reviews that are already in use exactly as they are", async context => {
  const { directory, setup } = await machine(context);
  await provisionReviewAdmission("home", directory);
  const database = new DatabaseSync(join(directory, "admission.sqlite"));
  // The layout an earlier release left, which opening it for a review would upgrade.
  database.exec(`ALTER TABLE panels DROP COLUMN lock; ALTER TABLE panels DROP COLUMN ends; PRAGMA user_version=2;
    UPDATE authority SET spacing=7; PRAGMA wal_checkpoint(TRUNCATE)`);
  database.close();
  const before = await contents(directory);
  for (let run = 0; run < 2; run += 1) assert.deepEqual(await setup(), { exitCode: 0, lines: ["review-activation: Checked"] });
  assert.deepEqual(await contents(directory), before);
});

void test("setup turns reviews on, with or without a Cairn config, and says so once, and a second setup changes nothing", async context => {
  for (const configured of [false, true]) {
    const { environment, directory, setup, atTheEnd, waits } = await machine(context);
    const config = join(environment.XDG_CONFIG_HOME!, "cairn");
    if (configured) {
      await mkdir(config, { recursive: true });
      await writeFile(join(config, "config.json"), JSON.stringify({ daemon: { nodeId: "home" } }));
    }
    await assert.rejects(ReviewAdmission.open(directory), /not set up on this machine/u);
    assert.equal(await atTheEnd(), "Reviews are not active. Run cairn review-panel activate.");
    waits.length = 0;
    assert.deepEqual(await setup(), { exitCode: 0, lines: ["Reviews are now on.", "review-activation: Checked"] });
    for (const wait of ["checking reviews", "turning on reviews"]) assert.ok(waits.includes(`cairn: ${wait}`), waits.join("\n"));
    const admission = await ReviewAdmission.open(directory);
    assert.equal(admission.node, "home");
    admission.close();
    const before = await contents(directory);
    assert.deepEqual(await setup(), { exitCode: 0, lines: ["review-activation: Checked"] });
    assert.equal(await atTheEnd(), undefined);
    assert.deepEqual(await contents(directory), before);
  }
});

void test("setup finishes and says in one line why reviews are not active", async context => {
  for (const [reason, prepare] of [
    ["Review authority belongs to node other, not home", ({ directory }: { directory: string }) => provisionReviewAdmission("other", directory)],
    ["Review runs outside Cairn admission are active or unreadable; let them finish or remove them", async ({ home }: { home: string }) => {
      const run = join(home, ".local", "state", "cairn", "review-runs", "unfinished");
      await mkdir(run, { recursive: true });
      await writeFile(join(run, "run.json"), "{");
    }],
  ] as const) {
    const current = await machine(context);
    await prepare(current);
    const line = `Reviews are not active: ${reason}. Run cairn review-panel activate.`;
    assert.deepEqual(await current.setup(), { exitCode: 0, lines: [line, "review-activation: Checked"] });
    if (reason.includes("node other")) assert.equal(await current.atTheEnd(), line);
  }
});

void test("Ctrl+C ends setup's question about the reviewers", async context => {
  const home = await darwinPrivateTempDirectory(join(tmpdir(), "setup-alone-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const cancel = new AbortController();
  const logged = context.mock.method(console, "error", () => undefined);
  const asked = oneCompanyAtSetupEnd({ environment: madeUpEnvironment(home), platform: "darwin" }, cancel.signal,
    () => { cancel.abort(new Error("cancelled")); return new Promise<never>(() => undefined); });
  assert.equal(await asked, undefined);
  assert.equal(logged.mock.callCount(), 0);
});

void test("setup's end names why the reviewers could not be checked and says nothing else", async context => {
  const home = await darwinPrivateTempDirectory(join(tmpdir(), "setup-down-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const logged = context.mock.method(console, "error", () => undefined);
  const said = await oneCompanyAtSetupEnd({ environment: madeUpEnvironment(home), platform: "darwin" }, new AbortController().signal,
    () => Promise.reject(new Error("host down")));
  assert.equal(said, undefined);
  assert.deepEqual(logged.mock.calls.map(call => call.arguments), [["Reviewers could not be checked: host down"]]);
});

void test("setup includes elapsed time when reviewer progress is redirected", async context => {
  const home = await darwinPrivateTempDirectory(join(tmpdir(), "setup-check-progress-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const waits: string[] = [];
  await oneCompanyAtSetupEnd({ environment: madeUpEnvironment(home), platform: "darwin" }, new AbortController().signal,
    () => Promise.resolve({ state: "several" }), { isTerminal: false, write: line => { waits.push(line); } });
  assert.equal(waits[0], "cairn: checking reviewers (0s)\n");
});

void test("setup sends the enabled built-in reviewers to the review host", { skip: process.platform === "win32" }, async context => {
  const home = await realpath(await darwinPrivateTempDirectory(join(tmpdir(), "sr-")));
  context.after(() => rm(home, { recursive: true, force: true }));
  const environment = madeUpEnvironment(home);
  const credential = { nodeId: "setup-fixture", secret: "synthetic-setup-review-secret" };
  const paths = { stateRoot: home, credentialPath: join(home, "fixture-credential.json") };
  const config = buildMemberInstallConfig({ nodeId: credential.nodeId, uplinkUrl: "wss://127.0.0.1/connector",
    environment, repositoryRoot: home, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  assert.ok(config.connector);
  config.connector.paths.stateRoot = paths.stateRoot;
  config.connector.uplink.credentialPath = paths.credentialPath;
  config.reviewHistory = { dataHostNodeId: "host" };
  await mkdir(join(environment.XDG_CONFIG_HOME, "cairn"), { recursive: true, mode: 0o700 });
  await writeFile(join(environment.XDG_CONFIG_HOME, "cairn", "config.json"), JSON.stringify(config), { mode: 0o600 });
  await writeFile(paths.credentialPath, JSON.stringify(credential), { mode: 0o600 });
  const received: unknown[] = [];
  const listener = await startLocalReviewHistoryListener(paths, credential, operation => {
    received.push(operation);
    return Promise.resolve({ outcome: "tool-result", result: { content: [{ type: "text", text: '{"companies":{"state":"several"}}' }] } });
  });
  try {
    const readAt = "2027-01-01T00:00:00.000Z";
    let answer: ReviewModelSettingsAnswer = { status: "not-set", revision: "unset", readAt, previous: null };
    const report = () => oneCompanyAtSetupEnd({ environment, platform: process.platform }, new AbortController().signal, undefined, undefined,
      () => Promise.resolve(answer));
    await report();
    assert.equal(received.length, 1);
    const operation = received[0] as { name: string; operationId: string; arguments: unknown };
    assert.equal(operation.name, "review_set_up_record");
    const row = panelSetUpInput.parse(operation.arguments);
    assert.equal(operation.operationId, row.runId);
    assert.equal(row.enabledOnly, true);
    assert.deepEqual(row.setUp.map(({ seatId }) => seatId), [
      "codex-gpt-6.2-sol", "codex-gpt-6.1-terra", "glm-gw", "sonnet", "opus", "deepseek-v4.1-flash-1214-gw",
      "kimi-k3.1-pro-gw", "qwen3.8-gw", "conventions", "neon-agy", "hydrogen-agy",
    ]);
    const defaults = defaultReviewModelSettings();
    answer = { status: "fresh", revision: "a".repeat(64), readAt, savedAt: readAt, previous: null, savedBy: "fixture", notOffered: [],
      document: { ...defaults, full: defaults.full.map(row => row.model === "gpt-6.2-sol" ? { ...row, on: false } : row) } };
    await report();
    const configured = received[1] as { arguments: unknown };
    assert.deepEqual(new Set(panelSetUpInput.parse(configured.arguments).setUp.map(({ seatId }) => seatId)),
      new Set(row.setUp.map(({ seatId }) => seatId).filter(id => id !== "codex-gpt-6.2-sol")));

  } finally { await listener.close(); }
});

void test("setup explains unreadable Settings and reports the built-in reviewers", async context => {
  const home = await darwinPrivateTempDirectory(join(tmpdir(), "setup-settings-unreadable-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const logged = context.mock.method(console, "error", () => undefined);
  const record = context.mock.fn<NonNullable<Parameters<typeof oneCompanyAtSetupEnd>[2]>>(() => Promise.resolve({ state: "several" }));
  await oneCompanyAtSetupEnd({ environment: madeUpEnvironment(home), platform: process.platform }, new AbortController().signal,
    record, undefined, () => Promise.resolve({ status: "unreadable", error: "Damaged saved copy" }));
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /Damaged saved copy.*built-in/u);
  assert.deepEqual(record.mock.calls[0]?.arguments[0].map(row => row.seatId), enabledReviewSeats(fallbackReviewRoster).map(seat => seat.id));
});
