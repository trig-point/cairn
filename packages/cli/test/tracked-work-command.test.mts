import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveConfigFilePath, resolveFleetStatePath } from "@cairn/contract/config";
import { serializeConfig } from "@cairn/contract/config-writer";
import { buildInstallConfig } from "@cairn/contract/install-config";
import type { EvidenceRole, ExternalRef, RefreshScope, SourceSnapshot } from "@cairn/contract/tracked-work";
import { TrackedWorkStore, trackedWorkHoldPath, trackedWorkStorePath } from "@cairn/sidecar";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { runTrackedWorkCommand } from "../src/tracked-work-command.ts";

const ref = (externalId: string, connectionId = "linear-work"): ExternalRef => ({ connectionId, externalId });
const readAt = "2026-12-05T10:30:00.000Z";
const projectScope: RefreshScope = { role: "project" };
const mergeScope: RefreshScope = { role: "merge", memberRef: ref("ISSUE-1"), completion: { sourceChangedAt: readAt, sequence: 1, startedAt: readAt }, linkGeneration: 1 };
const pullRequest = ref("7", "github");

function seed(store: TrackedWorkStore): void {
  const writes: [ExternalRef, RefreshScope, SourceSnapshot<EvidenceRole>][] = [
    [ref("PROJ-1"), projectScope, { name: "Board", url: "https://localhost/project/board" }],
    [pullRequest, mergeScope, { repositoryRef: ref("cairn", "github"), state: "open" }],
  ];
  for (const [subject, scope, snapshot] of writes) {
    const begun = store.beginRefresh(subject, scope, readAt);
    assert.equal(begun.kind, "begun");
    if (begun.kind === "begun") assert.equal(store.commitRefresh(begun.ticket, { outcome: "read", snapshot, readAt, sourceChangedAt: readAt }).kind, "accepted");
  }
}

async function fixture(context: TestContext, options: { seed: boolean } = { seed: true }) {
  const root = await mkdtemp(join(tmpdir(), "tracked-work-command-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const configPath = resolveConfigFilePath(environment);
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, serializeConfig(buildInstallConfig({ role: "member", nodeId: "member", uplinkUrl: "ws://127.0.0.1:1/uplink", environment }), configPath));
  const storePath = trackedWorkStorePath(resolveFleetStatePath(undefined, environment));
  if (options.seed) {
    const opened = TrackedWorkStore.open(storePath);
    assert.equal(opened.kind, "opened");
    if (opened.kind !== "opened") return assert.fail();
    seed(opened.store);
    opened.store.close();
  }
  const lines: string[] = [];
  const run = async () => ({ code: await runTrackedWorkCommand(["clear-merge-observations"], { environment, print: (line) => lines.push(line), warn: (line) => lines.push(line) }), lines });
  const unreadRoles = () => {
    const opened = TrackedWorkStore.open(storePath);
    assert.equal(opened.kind, "opened");
    if (opened.kind !== "opened") return assert.fail();
    const stateOf = (observation: object): string => ("latest" in observation ? "read" : "unread");
    const roles = [stateOf(opened.store.readObservation(ref("PROJ-1"), projectScope)), stateOf(opened.store.readObservation(pullRequest, mergeScope))];
    opened.store.close();
    return roles;
  };
  return { run, unreadRoles, storePath };
}

void test("CAI-5605: the command clears only merge observations and prints both counts", async (context) => {
  const { run, unreadRoles } = await fixture(context);
  assert.deepEqual(unreadRoles(), ["read", "read"]);
  assert.deepEqual(await run(), { code: 0, lines: ["Merge observations before: 1", "Merge observations after: 0"] });
  assert.deepEqual(unreadRoles(), ["read", "unread"]);
});

void test("CAI-5605: the command refuses while a sidecar holds the store and changes nothing", async (context) => {
  const { run, unreadRoles, storePath } = await fixture(context);
  const hold = await tryTakeRunLock(trackedWorkHoldPath(storePath));
  assert.equal(hold.kind, "held");
  if (hold.kind !== "held") return;
  try {
    assert.deepEqual(await run(), { code: 1, lines: ["A sidecar holds the tracked work store. Stop it first."] });
    assert.deepEqual(unreadRoles(), ["read", "read"]);
  } finally { hold.lock.release(); }
});

void test("CAI-5605: the command fails when there is no store to clear", async (context) => {
  const { run, storePath } = await fixture(context, { seed: false });
  assert.deepEqual(await run(), { code: 1, lines: [`No tracked work store at ${storePath}.`] });
});
