import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resumeRolesLookup, SenderIdentityStore, storedRoleLookup } from "../src/sender-identity.ts";

import {
  resolveSpawnParent,
  SpawnHandler,
  type DaemonSpawnPort,
  type SpawnHandlerOptions,
  type SpawnParentRecord,
} from "../src/spawn/index.ts";

const orchestrator: SpawnParentRecord = {
  nodeId: "machine-a",
  agentId: "terminal-orch",
  name: "fable-cairn-orch",
  parentAgentId: null,
  role: "orchestrator",
};

void test("a live same-machine orchestrator resolves to its name", () => {
  assert.deepEqual(resolveSpawnParent(
    [orchestrator],
    "machine-a",
    "terminal-orch",
  ), {
    kind: "grouped",
    parentName: "fable-cairn-orch",
    parentAgentId: "terminal-orch",
    parentNode: "machine-a",
  });
});

void test("a lane parent flattens to the nearest director", () => {
  assert.deepEqual(resolveSpawnParent([
    { ...orchestrator, role: "director" },
    {
      nodeId: "machine-a",
      agentId: "terminal-lane",
      name: "first-lane",
      parentAgentId: "terminal-orch",
      parentRef: { kind: "name", node: "machine-a", name: "fable-cairn-orch" },
      role: "lane",
    },
  ], "machine-a", "terminal-lane"), {
    kind: "grouped",
    parentName: "fable-cairn-orch",
    parentAgentId: "terminal-orch",
    parentNode: "machine-a",
  });
});

const ORCHESTRATOR_CAIRN_ID = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";
const RESUMED_SESSION = "11111111-1111-4111-8111-111111111111";

async function startedPlacement(parent: SpawnParentRecord, spawn: Readonly<{ parentAgentId: string | null; resumeSessionId?: string }>,
  storedRoleFor?: SpawnHandlerOptions["storedRoleFor"], orchestrator?: true, resumeRolesFor?: SpawnHandlerOptions["resumeRolesFor"],
  roleProof?: Pick<SpawnHandlerOptions, "recordStartRole" | "onDiagnostic"> & { expectNotSet?: true }) {
  const started: Array<Readonly<{ agentRole?: string | null; parentAgentId?: string | null; resumeRoles?: Readonly<Record<string, string>> }>> = [];
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
    machines: { isConnected: () => true },
    port: {
      createPane: () => Promise.resolve({ paneId: "pane-child", terminalId: "term_child", workspaceId: "workspace-child", ownership: "ownership-child" }),
      isPaneReady: () => Promise.resolve({ kind: "ready" }),
      getPaneOccupancy: () => Promise.resolve({ status: "occupied" }),
      startAgent: (_nodeId, _pane, options) => {
        started.push({
          ...(options.resumeRoles === undefined ? {} : { resumeRoles: options.resumeRoles }),
          ...(options.agentRole === undefined ? {} : { agentRole: options.agentRole }),
          ...(options.parentAgentId === undefined ? {} : { parentAgentId: options.parentAgentId }),
        });
        return Promise.resolve({ agentId: "term_child", startedState: "interactive_ready", sessionId: null,
          paneId: "pane-child", occurrenceId: "occurrence-child", groupingStatus: "grouped" });
      },
      closePane: () => Promise.resolve(),
    },
    directoryResolver: { resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }) },
    startTimeoutMs: 1_000,
    readinessTimeoutMs: 500,
    daemonCallTimeoutMs: 500,
    parentRoster: () => [parent],
    resumeFor: () => true,
    ...(storedRoleFor === undefined ? {} : { storedRoleFor }),
    ...(resumeRolesFor === undefined ? {} : { resumeRolesFor }),
    ...roleProof,
  });
  const response = await handler.handleClientMessage({
    type: "agent.spawn", requestId: "placement", nodeId: "machine-a", name: "boss", kind: "claude", workingDirectory: "/repo", ...spawn,
  }, orchestrator === undefined ? undefined : { ownerId: "node:machine-a", orchestrator });
  assert.equal(response.type, "agent.spawned", JSON.stringify(response));
  assert.equal(response.orchestratorRole, roleProof?.expectNotSet === true ? "not-set" : undefined);
  return started;
}

void test("a failed start role write logs the failure and starts with lane privileges", async () => {
  const diagnostics: string[] = [];
  const roleProof = {
    recordStartRole: () => { throw new Error("fixture store is read only"); },
    onDiagnostic: (message: string) => { diagnostics.push(message); },
  };
  const spawn = { parentAgentId: null };
  assert.deepEqual(await startedPlacement(orchestrator, spawn, undefined, undefined, undefined, roleProof),
    [{ agentRole: null, parentAgentId: null }]);
  assert.deepEqual(await startedPlacement(orchestrator, spawn, undefined, true, undefined, { ...roleProof, expectNotSet: true }),
    [{ agentRole: "lane", parentAgentId: null }]);
  assert.equal(diagnostics.length, 2);
  assert.match(diagnostics[0]!, /^Could not save start role lane .*fixture store is read only/u);
  assert.match(diagnostics[1]!, /^Could not save start role orchestrator .*fixture store is read only/u);
});

void test("a spawn's role and parent on the wire follow the evidence: found, null only for a known absence, nothing otherwise", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-spawn-role-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const bound = { ...orchestrator, cairnAgentId: ORCHESTRATOR_CAIRN_ID, cairnAgentIdStatus: "bound" };
  const unproven = { ...orchestrator, cairnAgentId: null, cairnAgentIdStatus: "unproven" };
  const grouped = { parentAgentId: "terminal-orch" };
  const resume = { parentAgentId: null, resumeSessionId: RESUMED_SESSION };
  for (const [label, parent, spawn, sessionRole, closed, expected] of [
    ["new conversation under a bound leader", bound, grouped, undefined, false, { agentRole: null, parentAgentId: ORCHESTRATOR_CAIRN_ID }],
    ["leader whose Cairn ID is unproven", unproven, grouped, undefined, false, { agentRole: null }],
    ["standalone resume, role found under the session ref", bound, resume, "director", false, { agentRole: "director", parentAgentId: null }],
    ["resume, role store cannot be read", bound, resume, "director", true, { parentAgentId: null }],
  ] as const) {
    const store = new SenderIdentityStore({ path: join(directory, `${label}.sqlite`) });
    if (sessionRole !== undefined) store.setRole({ kind: "session", node: "machine-a", value: JSON.stringify(["claude", RESUMED_SESSION]) }, sessionRole);
    if (closed) store.close();
    assert.deepEqual(await startedPlacement(parent, spawn, storedRoleLookup(store, () => undefined)), [expected], label);
    store.close();
  }
});

void test("a resume sends the machine's stored roles, the operator's over the director's", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-resume-roles-"));
  const ref = (value: string, node = "machine-a") => ({ kind: "cairn" as const, node, value });
  const store = new SenderIdentityStore({ path: join(directory, "roles.sqlite"),
    readDesignatedDirector: () => ({ ref: ref("board"), name: "board" }) });
  context.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const director = { ref: ref("boss"), name: "boss" };
  store.setRole(ref("chosen"), "lane");
  assert.equal(store.setDirectorRole([ref("chosen")], director), false);
  store.setDirectorRole([ref("directed")], director);
  store.setRole(ref("elsewhere", "machine-b"), "director");
  const placed = async (resumeSessionId?: string) => (await startedPlacement(orchestrator,
    { parentAgentId: null, ...(resumeSessionId === undefined ? {} : { resumeSessionId }) },
    storedRoleLookup(store, () => undefined), undefined, resumeRolesLookup(store, () => undefined)))[0]?.resumeRoles;

  assert.deepEqual(await placed(RESUMED_SESSION), { board: "director", chosen: "lane", directed: "orchestrator" });
  assert.equal(await placed(), undefined);
  store.clearRole(ref("chosen"));
  assert.deepEqual(await placed(RESUMED_SESSION), { board: "director", directed: "orchestrator" });
});

void test("a director's role does not beat the operator's choice for the resumed conversation", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-resume-choice-"));
  const store = new SenderIdentityStore({ path: join(directory, "roles.sqlite") });
  context.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const cairn = (value: string) => ({ kind: "cairn" as const, node: "machine-a", value });
  store.setDirectorRole([cairn("directed")], { ref: cairn("boss"), name: "boss" });
  store.setRole(cairn("chosen"), "orchestrator");
  store.setRole({ kind: "session", node: "machine-a", value: JSON.stringify(["claude", RESUMED_SESSION]) }, "lane");

  const [placed] = await startedPlacement(orchestrator, { parentAgentId: null, resumeSessionId: RESUMED_SESSION },
    storedRoleLookup(store, () => undefined), undefined, resumeRolesLookup(store, () => undefined));
  assert.deepEqual([placed?.agentRole, placed?.resumeRoles], ["lane", { chosen: "orchestrator" }]);
});

void test("the director's new orchestrator starts with that role, whatever its name", async () => {
  const [placed] = await startedPlacement(orchestrator, { parentAgentId: null }, undefined, true);
  assert.equal(placed?.agentRole, "orchestrator");
});

void test("an unknown or cross-machine parent is refused before dispatch", () => {
  assert.equal(
    resolveSpawnParent([orchestrator], "machine-a", "missing").kind,
    "refused",
  );
  assert.equal(
    resolveSpawnParent([orchestrator], "machine-b", "terminal-orch").kind,
    "refused",
  );
});

void test("CAI-1877: the refusal reaches the browser as a typed parentAgentId failure with no pane", async () => {
  let createCalls = 0;
  const unusedPort: DaemonSpawnPort = {
    createPane: () => {
      createCalls += 1;
      return Promise.reject(new Error("createPane must not run"));
    },
    isPaneReady: () => Promise.resolve({ kind: "waiting" }),
    getPaneOccupancy: () => Promise.resolve({ status: "unknown" }),
    startAgent: () => Promise.reject(new Error("startAgent must not run")),
    closePane: () => Promise.resolve(),
  };
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
    machines: { isConnected: () => true },
    port: unusedPort,
    directoryResolver: { resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }) },
    startTimeoutMs: 1_000,
    readinessTimeoutMs: 500,
    daemonCallTimeoutMs: 500,
    parentRoster: () => [{
      nodeId: "machine-a",
      agentId: "terminal-lane",
      name: "step2",
      parentAgentId: null,
      role: "lane",
    }],
  });

  const response = await handler.handleClientMessage({
    type: "agent.spawn",
    requestId: "unlinkable-parent",
    nodeId: "machine-a",
    name: "step2v2",
    kind: "codex",
    workingDirectory: "/repo",
    parentAgentId: "terminal-lane",
  });

  assert.equal(response.type, "error");
  assert.equal(response.type === "error" ? response.code : null, "validation-failed");
  assert.equal(response.type === "error" ? response.fieldPath : null, "parentAgentId");
  assert.match(
    response.type === "error" ? response.message : "",
    /is not an orchestrator and sits under none/u,
  );
  assert.equal(createCalls, 0);
});
