import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { openAsks, TrackedWorkStore, trackedWorkStorePath, upgradeLaneAttempts } from "@cairn/sidecar";
import { checkUnchanged } from "../src/tracked-work-rollback.ts";

type Name = "operator-asks" | "lane-attempts" | "tracked-work";
const root = mkdtempSync(join(tmpdir(), "host-writes-")), empty = join(root, "empty");
after(() => { rmSync(root, { recursive: true, force: true }); });
mkdirSync(empty);
const store = (folder: string, name: Name): string => name === "tracked-work" ? trackedWorkStorePath(join(folder, "state")) : join(folder, name);
openAsks(store(empty, "operator-asks")).close();
upgradeLaneAttempts(store(empty, "lane-attempts"));
const opened = TrackedWorkStore.open(store(empty, "tracked-work"));
if (opened.kind === "opened") opened.store.close();

const run = (path: string, sql: string): void => {
  const database = new DatabaseSync(path);
  try { database.exec(sql); } finally { database.close(); }
};
let count = 0;
/** What the comparison says when a store held `before` at the save and `change` came after it. */
function difference(name: Name, before: string, change: string): string {
  const folder = join(root, String(count += 1)), lines: string[] = [];
  cpSync(empty, folder, { recursive: true });
  run(store(folder, name), before);
  mkdirSync(join(folder, "set"));
  copyFileSync(store(folder, name), join(folder, "set", name));
  writeFileSync(join(folder, "set", "fleet-registry"), JSON.stringify({ version: 1, generation: 2, revokedHashes: [], admitted: [{ nodeId: "host-a", secretHash: machineSecretHash("host-a"), credentialGeneration: 2 }] }));
  run(store(folder, name), change);
  const add = (line: string): void => { lines.push(line); };
  const code = checkUnchanged([{ name, livePath: store(folder, name) }], join(folder, "set"), { print: add, warn: add });
  assert.equal(code, lines.length === 0 ? 0 : 2, lines.join("\n"));
  return lines.join("\n").replace("Restore blocked by changes in ", "");
}

const quoted = (value: unknown): string => `'${JSON.stringify(value).replaceAll("'", "''")}'`;
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const ask = (id: string, more: object = {}) => ({ id, machine: "host-a", owner: "owner", title: id, body: "body", postHash: hash(["posted", id]), crew: "crew", options: [], status: "open", createdAt: "1", updatedAt: "1", answer: null, ...more });
const asked = (position: number, record: { id: string }): string => `INSERT OR REPLACE INTO asks VALUES ('${record.id}', ${String(position)}, ${quoted(record)});`;
const answer = (more: object, unread: 0 | 1): string => `INSERT OR REPLACE INTO answers VALUES ('answer', 1, ${String(unread)}, ${quoted({ id: "answer", machine: "host-a", owner: "owner", postHash: "hash", crew: "crew", title: "title", question: "question", body: "body", createdAt: "1", readAt: null, ...more })});`;
const startup = { nodeId: "host-a", agentId: "terminal", occurrenceId: "one" }, command = { nodeId: "host-a", folder: "/", text: "cairn lane resume" };
const answered = (more: object = {}) => ask("ask", { status: "answered", answer: "Yes", delivery: "sending", ...more });
const groups = (...each: object[]): string => `INSERT OR REPLACE INTO rail_groups VALUES (1, ${quoted(each)});`;
const remembered = (id: string, ...replaced: string[]) => ({ id, node: "host-a", name: "agent", replaced });
const group = { id: "group", name: "Group", expanded: true, memberIds: ["old", "other"], remembered: [remembered("old")] };
const followed = { ...group, memberIds: ["third", "other"], remembered: [remembered("third", "second", "old")] };
const ran = (table: string, state: string): string => `INSERT INTO ${table} VALUES ('one', '${state}', '${state}', '{"state":"${state}"}');`;
const lane = (more: object = {}): string => `INSERT OR REPLACE INTO lane_attempts VALUES ('lane', ${quoted({ request: { requestId: "lane", nodeId: "host-a", name: "lane", kind: "codex" }, principal: "one", digest: "one", id: "lane", onboarding: { repository: "owner/name", newestPullRequest: null }, phase: "start", ...more })});`;
const launch = (id: string, held: number, armed: number, phase: string, generation = 1): string =>
  `INSERT OR REPLACE INTO launches (id, node_id, generation, name, kind, launch, management, held, armed, phase) VALUES ('${id}', 'host-a', ${String(generation)}, 'name', 'claude', '{}', 1, ${String(held)}, ${String(armed)}, '${phase}');`;
const item = (id: string, initiative: string | null, onOwn: 0 | 1, version = 1): string => `INSERT INTO tracked_items (item_id, connection_id, external_id, words, tier, done_check, registered_at, version, initiative_id, added_by, on_own)
  VALUES ('${id}', 'linear', '${id}', 'words', 'now', '{}', '1', ${String(version)}, ${initiative === null ? "NULL" : `'${initiative}'`}, '{"kind":"${initiative === null ? "host-command" : "initiative"}"}', ${String(onOwn)});`;

const listedOnBoard = (id: string): string => `INSERT INTO board_settings (projects, project_limit, operator_from_round, set_at, set_by) VALUES ('["${id}"]', 5, 3, '1', '{"kind":"operator"}');`;
const workflow = (current: object | null, previous: object | null = null): string => `UPDATE tracked_items SET workflow_override = ${quoted({ current, previous })};`;
const firstWorkflow = { kind: "repository", repository: "example/first" }, secondWorkflow = { kind: "repository", repository: "example/second" };
for (const [label, before, change] of [
  ["added", "", workflow(firstWorkflow)],
  ["changed", workflow(firstWorkflow), workflow(secondWorkflow, firstWorkflow)],
  ["cleared", workflow(firstWorkflow), workflow(null, firstWorkflow)],
] as const) void test(`a workflow setting ${label} after the backup blocks restore`, () => {
  assert.equal(difference("tracked-work", item("listed", "initiative", 0) + before, change), "tracked-work.tracked_items.");
});

void test("a store without workflow settings still compares initiative projects", () => {
  const before = item("listed", "initiative", 0) + "ALTER TABLE tracked_items DROP COLUMN workflow_override; PRAGMA user_version = 19;";
  assert.equal(difference("tracked-work", before, "UPDATE tracked_items SET orchestrator_name = 'one'"), "tracked-work.tracked_items.");
  assert.equal(difference("tracked-work", before, "DELETE FROM tracked_items"), "");
});

void test("what a person or an agent entered after the save stops the restore, in every place that holds it", () => {
  const cases: readonly (readonly [string, Name, string, string, string])[] = [
    ["a new ask", "operator-asks", "", asked(-1, ask("ask")), "asks."],
    ["an ask reworded", "operator-asks", asked(-1, ask("ask")), asked(-1, ask("ask", { body: "other", updatedAt: "2" })), "asks."],
    ["an answer", "operator-asks", asked(-1, ask("ask")), asked(1, answered()), "asks."],
    ["an answer to an ask of the host", "operator-asks", asked(-1, ask("ask", { command, postHash: hash(command) })), asked(1, answered({ command, postHash: hash(command) })), "asks."],
    ["a second try of a delivery", "operator-asks", asked(1, answered()), asked(1, answered({ updatedAt: "2" })), "asks."],
    ["a run of an ask's command", "operator-asks", ran("ask_runs", "first"), ran("ask_runs", "second"), "ask_runs."],
    ["an update of a machine", "operator-asks", ran("update_runs", "first"), ran("update_runs", "second"), "update_runs."],
    ["a group renamed", "operator-asks", groups(group), groups({ ...group, name: "New" }), "rail_groups."],
    ["an agent taken out of a group", "operator-asks", groups(group), groups({ ...followed, memberIds: ["third"] }), "rail_groups."],
    ["an agent moved in a group", "operator-asks", groups(group), groups({ ...followed, memberIds: ["other", "third"] }), "rail_groups."],
    ["the first group", "operator-asks", "", groups(group), "rail_groups."],
    ["a start released", "lane-attempts", lane(), lane({ phase: "done", operatorRelease: { by: "person", at: "2" } }), "lane_attempts."],
    ["an onboarding released", "lane-attempts", lane(), lane({ onboarding: undefined }), "lane_attempts."],
    ["a new answer", "operator-asks", "", answer({}, 1), "answers."],
    ["an answer posted again with other words", "operator-asks", answer({}, 1), answer({ body: "other" }, 1), "answers."],
    ["a field that no list names", "lane-attempts", lane(), lane({ later: 1 }), "lane_attempts."],
    ["a new lane", "lane-attempts", "", lane(), "lane_attempts."],
    ["a launch without a lane released", "lane-attempts", launch("launch", 1, 1, "uncertain", 2), launch("launch", 0, 1, "ended", 2), "launches."],
    ["a launch released while its pane cannot be checked", "lane-attempts", launch("launch", 1, 1, "uncertain", 2), launch("launch", 1, 1, "ended", 2), "launches."],
    ["a launch of an older generation released", "lane-attempts", launch("launch", 1, 1, "ended", 1), launch("launch", 0, 1, "ended", 1), "launches."],
    ["a launch released beside a lane that is done", "lane-attempts", lane({ phase: "done" }) + launch("lane", 1, 1, "uncertain", 2), launch("lane", 0, 1, "ended", 2), "launches."],
    ["a launch released that was still pending at the save", "lane-attempts", launch("launch", 1, 1, "pending", 2), launch("launch", 0, 1, "ended", 2), "launches."],
    ["a project added", "tracked-work", "", item("own", null, 1), "tracked_items."],
    ["a project of an initiative tracked on its own", "tracked-work", item("listed", "initiative", 0), "UPDATE tracked_items SET on_own = 1", "tracked_items."],
    ["a project tracked on its own that its initiative then drops", "tracked-work", item("listed", "initiative", 0) + listedOnBoard("listed") + listedOnBoard("other"), "UPDATE tracked_items SET initiative_id = NULL, on_own = 1", "tracked_items."],
    ["a project on the board's list removed after its initiative dropped it", "tracked-work", item("listed", "initiative", 0) + listedOnBoard("listed"), "DELETE FROM tracked_items", "tracked_items."],
    ["a project of an initiative edited", "tracked-work", item("listed", "initiative", 0), "UPDATE tracked_items SET words = 'other', version = 2", "tracked_items."],
    ["an orchestrator named", "tracked-work", item("listed", "initiative", 0), "UPDATE tracked_items SET orchestrator_name = 'one'", "tracked_items."],
  ];
  for (const [label, name, before, change, table] of cases) assert.equal(difference(name, before, change), `${name}.${table}`, label);
});

void test("what the host writes by itself does not stop the restore", () => {
  const cases: readonly (readonly [string, Name, string, string])[] = [
    ["a stuck start asked for, moved and withdrawn", "operator-asks", asked(-1, ask("moved", { startup })) + asked(-2, ask("ended", { startup })),
      asked(-1, ask("moved", { startup: { ...startup, occurrenceId: "two" }, updatedAt: "2" })) + asked(1, ask("ended", { startup, status: "withdrawn", updatedAt: "2" })) + asked(-3, ask("new", { startup }))],
    ["a failed restart asked for and withdrawn", "operator-asks", asked(-1, ask("ask", { command, postHash: hash(command) })),
      asked(1, ask("ask", { command, postHash: hash(command), status: "withdrawn", updatedAt: "2" })) + asked(-2, ask("words", { postHash: hash("body") }))],
    ["an answer delivered", "operator-asks", asked(1, answered({ directorDelivery: { updatedAt: "1", delivery: "sending" }, reviewReceipt: "pending" })),
      asked(1, answered({ reviewReceipt: "saved", reviewWriteStarted: true, owner: "new", deliveryCheckedAt: "2", delivery: "delivered", directorDelivery: { deliveryReason: "Gone", delivery: "not-delivered", updatedAt: "1" } }))],
    ["runs that ended", "operator-asks", ran("ask_runs", "one") + ran("update_runs", "one"), `UPDATE ask_runs SET record = '{"state":"ended"}'; UPDATE update_runs SET record = '{"state":"ended","reportedBuild":"b"}'`],
    ["an agent that started again twice", "operator-asks", groups(group), groups(followed)],
    ["an answer opened under a new credential", "operator-asks", answer({}, 1), answer({ owner: "new" }, 1)],
    ["a brief that reached its onboarding", "lane-attempts", lane(), lane({ briefed: true })],
    ["a lane found again", "lane-attempts", lane(), lane({ phase: "live", binding: {}, position: {}, live: {}, launchOccurrence: "two", liveAt: "2", refusal: "Gone" })],
    ["launches that a start ends", "lane-attempts", launch("early", 1, 0, "pending", 2) + launch("held", 1, 1, "uncertain", 2), launch("early", 0, 0, "ended", 2) + launch("check", 0, 0, "ended", 2)],
    ["the start of an open lane that the host settles", "lane-attempts", lane() + launch("lane", 1, 1, "uncertain", 2), launch("lane", 0, 1, "ended", 2)],
    ["the place of an ended launch that the host frees", "lane-attempts", launch("held", 1, 1, "ended", 2) + launch("old", 1, 1, "ended", 1), launch("held", 0, 1, "ended", 2)],
    ["launches whose agent ended", "lane-attempts", launch("free", 1, 1, "live", 2) + launch("held", 1, 1, "live", 2), launch("free", 0, 1, "ended", 2) + launch("held", 1, 1, "ended", 2)],
    ["projects an initiative lists and drops", "tracked-work", item("dropped", "initiative", 0) + item("edited", "initiative", 0, 2),
      `DELETE FROM tracked_items WHERE item_id = 'dropped'; UPDATE tracked_items SET initiative_id = NULL, on_own = 1; ${item("listed", "initiative", 0)}`],
    ["a project on the board's list that its initiative drops", "tracked-work", item("listed", "initiative", 0) + listedOnBoard("listed"), "UPDATE tracked_items SET initiative_id = NULL, on_own = 1"],
    ["projects with an orchestrator or a plan that their initiative drops", "tracked-work", `${item("led", "initiative", 0)} UPDATE tracked_items SET orchestrator_name = 'one'; ${item("planned", "initiative", 0)} UPDATE tracked_items SET keel_source = '{}' WHERE item_id = 'planned';`,
      "UPDATE tracked_items SET initiative_id = NULL, on_own = 1"],
    ["what was written to Linear", "tracked-work", "", `INSERT INTO mirrors (item_id, version, step, desired, body, client_id, status_confirmed, update_confirmed, outcome, attempts) VALUES ('item', 1, 0, '{}', 'body', 'client', 0, 0, 'pending', 0)`],
  ];
  for (const [label, name, before, change] of cases) assert.equal(difference(name, before, change), "", label);
});
