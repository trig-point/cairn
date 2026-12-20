import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { parseSpawnRelayRequest } from "@cairn/contract/fleet";
import { withSharedPowerShell } from "@cairn/host-service";
import { lanePlacement } from "../src/lane-placement.ts";
import { openLaneStartJournal } from "../src/lane-start-journal.ts";
// scripts/ci-nightly-selection.mts picks this file for a source change only through direct ../src imports.
import "../src/lane-start.ts";
import "../src/managed-lane-start.ts";
import { identity, managed, pins, prepareManagedStarts, laneStartFixtureHooks } from "./support/lane-start-fixture.mts";

const fixture = laneStartFixtureHooks(prepareManagedStarts);

void test("an overlapping invocation keeps the settled start ID", () => {
  const { brief, stateRoot } = fixture();
  const request = { relay: 1, name: "overlapping", kind: "codex", workingDirectory: ".", keepOpen: false, firstPrompt: brief, placement: lanePlacement(undefined) } as const;
  const acquire = (invokedAt = 10, ticket = "CAI-4200", source = "host") => openLaneStartJournal(stateRoot, source, request, ticket, invokedAt);
  const journals: ReturnType<typeof acquire>[] = [];
  const open = (...input: Parameters<typeof acquire>) => { const journal = acquire(...input); journals.push(journal); return journal; };
  try {
    const initial = open(), overlapping = open(), wrongTicket = open(10, "CAI-4201");
    const original = randomUUID();
    assert.equal(initial.mark(original, identity).kind, "marked");
    assert.throws(() => wrongTicket.mark(randomUUID(), identity), /lane-start-ticket-mismatch/u);
    assert.equal(open(10, "CAI-4200", "other-source").saved, undefined);
    initial.settle(original, 20);
    const next = open(30), nextId = randomUUID();
    next.mark(nextId, { ...identity, revision: "b".repeat(64) });
    next.settle(nextId, 40);
    const cleared = open(50), clearedId = randomUUID();
    cleared.mark(clearedId, identity); cleared.clear(clearedId);
    const saved = { kind: "recorded", startId: original, identity };
    assert.deepEqual(open(15).saved, saved);
    const ticketed = openLaneStartJournal(stateRoot, "host", { ...request, ticket: "CAI-4200" }, "CAI-4200", 15);
    journals.push(ticketed);
    assert.deepEqual(ticketed.saved, saved);
    assert.deepEqual(overlapping.mark(randomUUID(), identity), { kind: "replay", saved });
  } finally { journals.forEach(journal => journal.close()); }
});

void test("a pre-send marker rejects legacy writes and remains replay-only", () => {
  const { brief, stateRoot } = fixture();
  const request = { relay: 1, name: "protected-lane", kind: "codex", workingDirectory: ".", keepOpen: false, firstPrompt: brief, placement: lanePlacement(undefined) } as const;
  const acquire = () => openLaneStartJournal(stateRoot, "host", request, "CAI-4200", Date.now());
  const { startId, ...placement } = request.placement;
  const intent = createHash("sha256").update(JSON.stringify(["host", { ...request, placement }])).digest("hex");
  const journal = acquire();
  try { journal.mark(startId, identity); } finally { journal.close(); }
  const legacy = new DatabaseSync(join(stateRoot, "lane-starts.sqlite"));
  try {
    assert.throws(() => legacy.prepare(`INSERT INTO pending_starts (intent, start_id) VALUES (?, ?)
      ON CONFLICT(intent) DO UPDATE SET start_id = excluded.start_id`).run(intent, randomUUID()), /lane-start-upgrade-required/u);
    const restarted = acquire();
    try { assert.deepEqual(restarted.saved, { kind: "recorded", startId, identity }); }
    finally { restarted.close(); }
  } finally { legacy.close(); }
});

void test("an unresolved legacy start cannot adopt a rotated profile", () => withSharedPowerShell(async () => {
  const { args, brief, parent, stateRoot, requests, hooks, lastPlacement, publishProfile, runCli, cache } = fixture();
  const command = args.map(value => value === "worker" ? "legacy-worker" : value);
  const request = parseSpawnRelayRequest(JSON.stringify({ relay: 1, name: "legacy-worker-cai-4200", kind: "codex", workingDirectory: "C:\\work",
    firstPrompt: brief, ...pins, keepOpen: false, parentName: parent.name, placement: lanePlacement("member") }));
  assert.ok("placement" in request);
  const { startId, ...placement } = request.placement;
  const intent = createHash("sha256").update(JSON.stringify(["host", { ...request, placement }])).digest("hex");
  const legacy = new DatabaseSync(join(stateRoot, "lane-starts.sqlite"));
  try {
    legacy.prepare("INSERT INTO pending_starts (intent, start_id) VALUES (?, ?)").run(intent, startId);
    const before = requests.length;
    await publishProfile("c".repeat(64));
    hooks.onRelay = () => { hooks.reply = { relay: 1, outcome: "placement", status: "consumed", message: "Start ID already used" }; };
    assert.match((await runCli(managed, command)).stderr, /previous start from an older CLI is unconfirmed/u);
    assert.deepEqual(lastPlacement().placement, { ...request.placement, startId });
    await rm(join(cache, "current.json"));
    assert.match((await runCli(managed, command)).stderr, /previous start from an older CLI is unconfirmed/u);
    assert.equal(requests.length, before + 1);
    assert.equal(legacy.prepare("SELECT settled_at FROM pending_starts WHERE intent = ?").get(intent)?.settled_at, null);
  } finally { legacy.close(); }
}));
