import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { writeHostMove } from "@cairn/contract/host-move";
import type { MovePlan } from "@cairn/contract/host-move-view";
import { recordFirstHost } from "@cairn/contract/host-record";
import { openProgramRun, readProgramRun, resolveProgramRunPath, ROLE_MOVE_RUN, saveProgramRun } from "@cairn/contract/program-run";
import {
  localRecordCopy, resolveRoleMoveLockPath, ROLE_MOVE_RUN_COMMAND, ROLE_MOVE_SERVICE_NAME,
  tryTakeRunLock, type RoleMoveParts, type RoleMoveRequest, type RoleMoveStepRegistry,
  type ServiceInspection, type ServiceManager, type ServiceResult, type ServiceSpec,
} from "@cairn/host-service";
import { runRoleMoveCommand } from "../src/role-move-command.ts";

const AT = "2027-01-15T18:30:00.000Z";
const makePlan = (role: "host" | "gateways", to: string): MovePlan => ({
  role, from: { nodeId: "old", name: "Old" }, to: { nodeId: to, name: to }, moves: ["The role"],
  away: { minutes: 5, measuredAt: AT }, copyCheckedAt: AT, modelCalls: "stop", agents: [], leftovers: [],
  notReported: [], wayBack: "Old starts again.", waitsForWindowsSignIn: false, madeAt: AT,
});

function dummySteps(environment: { HOME: string }): RoleMoveStepRegistry {
  const build = (request: RoleMoveRequest): RoleMoveParts => {
    const copy = localRecordCopy("old", environment);
    return {
      copies: { host: copy, old: copy, new: copy },
      reference: { role: request.role, number: request.number },
      entry: () => Promise.resolve({
        role: request.role, number: request.number, machine: request.targetMachine, previousMachine: "old",
        at: AT, by: "operator", how: "button",
      }),
      prepare: [{ name: "wait-for-yes", isDone: () => Promise.resolve(false), run: () => Promise.resolve(), undo: () => Promise.resolve() }],
      isOldRunning: () => Promise.resolve(true),
      startOldAgain: () => Promise.resolve(),
      move: [], start: [],
      isOldGivenUp: () => Promise.resolve(false),
      forgetPlan: () => Promise.resolve(),
      report: () => undefined,
    };
  };
  return { host: build, gateways: build };
}

async function setup(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-role-move-start-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const lines: string[] = [];
  const warnings: string[] = [];
  const registeredSpecs: ServiceSpec[] = [];
  let servicePresent = false;
  let onRegister: (spec: ServiceSpec) => Promise<ServiceResult> = (spec) => {
    registeredSpecs.push(spec);
    servicePresent = true;
    return Promise.resolve({ outcome: "registered", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/cairn.role-move.plist", path: "/usr/bin" });
  };
  const manager: ServiceManager = {
    render: () => Promise.resolve({ status: "refused", name: ROLE_MOVE_SERVICE_NAME, message: "unused" }),
    inspect: (target): Promise<ServiceInspection> => Promise.resolve(servicePresent
      ? { status: "present", name: ROLE_MOVE_SERVICE_NAME, definitions: [], loaded: true, running: false }
      : { status: "absent", name: target.kind === "launchd" ? target.label : ROLE_MOVE_SERVICE_NAME }),
    register: (spec) => onRegister(spec),
    replace: () => Promise.resolve({ outcome: "refused", name: ROLE_MOVE_SERVICE_NAME, reason: "not-registered", message: "unused" }),
    remove: () => Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/x" }),
    start: () => Promise.resolve({ outcome: "started", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/x" }),
  };
  return {
    root, environment, lines, warnings, registeredSpecs, manager,
    setOnRegister: (fn: typeof onRegister) => { onRegister = fn; },
    setServicePresent: (present: boolean) => { servicePresent = present; },
  };
}

void test("role-move start refuses in one sentence and writes nothing when the role has no registered steps", async (context) => {
  const { environment, lines, warnings, registeredSpecs, manager } = await setup(context);
  const code = await runRoleMoveCommand(["start", "--role", "host", "--to", "new-host"], {
    environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
    manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  });
  assert.equal(code, 1);
  assert.deepEqual(warnings, ["Moving host is not available yet."]);
  assert.deepEqual(lines, []);
  assert.equal(registeredSpecs.length, 0);
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), false);
  assert.equal(existsSync(resolveRoleMoveLockPath(environment)), false);
});

void test("role-move start allocates next number, writes journal, registers 60s service and waits for first plan", async (context) => {
  const { environment, lines, warnings, registeredSpecs, manager, setOnRegister } = await setup(context);
  await recordFirstHost("old", environment);
  let now = 0;
  let polls = 0;
  const clock: RetryClock = {
    now: () => now,
    wait: async (ms) => {
      now += ms;
      polls += 1;
      if (polls === 2) await writeHostMove({ plan: makePlan("host", "new-host"), seenAt: AT }, environment);
    },
  };
  setOnRegister((spec) => {
    registeredSpecs.push(spec);
    return Promise.resolve({ outcome: "registered", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p", path: "/usr/bin" });
  });

  const code = await runRoleMoveCommand(["start", "--role", "host", "--to", "new-host"], {
    environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
    manager, steps: dummySteps(environment), clock, waitTimeoutMilliseconds: 5_000, pollIntervalMilliseconds: 100,
    print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  });
  assert.equal(code, 0, warnings.join("\n"));
  assert.equal(registeredSpecs.length, 1);
  assert.deepEqual(registeredSpecs[0]!.run, { kind: "every", intervalSeconds: 60 });
  assert.equal(registeredSpecs[0]!.arguments.includes("2"), true, "host already has setup entry 1, so next is 2");
  const journal = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(journal.kind === "run" && journal.run.id, "host-2");
  assert.match(lines.join("\n"), /Started host-2\. Waiting up to 5 seconds for the first plan \(later: cairn role-move status\)\./u);
  assert.match(lines.join("\n"), /Plan ready for host-2\./u);
});

void test("role-move start removes the journal if service registration fails or throws", async (context) => {
  for (const mode of ["failed", "throw"] as const) {
    const { environment, warnings, manager, setOnRegister } = await setup(context);
    setOnRegister(() => mode === "throw"
      ? Promise.reject(new Error("launchctl boom"))
      : Promise.resolve({ outcome: "failed", name: ROLE_MOVE_SERVICE_NAME, step: "bootstrap", message: "bootstrap failed" }));

    const code = await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
      environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
      manager, steps: dummySteps(environment), print: () => undefined, warn: (line) => { warnings.push(line); },
    });
    assert.equal(code, 1, mode);
    assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), false, `journal must be removed on ${mode}`);
    assert.match(warnings.join("\n"), /Can't register move service:/u);
  }
});

void test("role-move start prints the go-back reason before a plan and reports timeout with status command", async (context) => {
  // Go-back before first plan.
  {
    const { environment, lines, warnings, manager } = await setup(context);
    let now = 0;
    const clock: RetryClock = {
      now: () => now,
      wait: async (ms) => {
        now += ms;
        const current = await readProgramRun(ROLE_MOVE_RUN, environment);
        if (current.kind === "run") {
          await saveProgramRun({ ...current.run, direction: "back", reason: "New machine has not reported.", end: "went-back" }, environment);
        }
      },
    };
    const code = await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
      environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
      manager, steps: dummySteps(environment), clock, waitTimeoutMilliseconds: 5_000, pollIntervalMilliseconds: 100,
      print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
    });
    assert.equal(code, 1);
    assert.match(warnings.join("\n"), /gateways-1 went back before a plan: New machine has not reported\./u);
  }

  // Wait timeout.
  {
    const { environment, lines, warnings, manager } = await setup(context);
    let now = 0;
    const clock: RetryClock = { now: () => now, wait: (ms) => { now += ms; return Promise.resolve(); } };
    const code = await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
      environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
      manager, steps: dummySteps(environment), clock, waitTimeoutMilliseconds: 3_000, pollIntervalMilliseconds: 1_000,
      print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
    });
    assert.equal(code, 1);
    assert.match(warnings.join("\n"), /Stopped waiting after 3 seconds; no plan yet\. Look later with: cairn role-move status/u);
  }
});

void test("kill between journal and registration: status says open with no program behind it, next start names role-move end, and end clears it", async (context) => {
  const { environment, lines, warnings, manager, setServicePresent } = await setup(context);
  setServicePresent(false);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["check-host-installs", "wait-for-yes"] }, environment);

  assert.equal(await runRoleMoveCommand(["status"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0);
  assert.ok(lines.includes("gateways-1 is open, no program behind it."), lines.join("\n"));
  assert.equal(lines.at(-1), "To end it: cairn role-move end");

  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
    environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
    manager, steps: dummySteps(environment), print: () => undefined, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.match(warnings.join("\n"), /cairn role-move end/u);

  lines.length = 0;
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0);
  assert.equal(lines.at(-1), "Ended.");
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), false);
});

void test("two starts at once: the second gets busy and touches nothing", async (context) => {
  const { environment, warnings, registeredSpecs, manager } = await setup(context);
  const held = await tryTakeRunLock(resolveRoleMoveLockPath(environment), ROLE_MOVE_RUN_COMMAND);
  assert.equal(held.kind, "held");
  try {
    const code = await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
      environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
      manager, steps: dummySteps(environment), print: () => undefined, warn: (line) => { warnings.push(line); },
    });
    assert.equal(code, 1);
    assert.match(warnings.join("\n"), /another move start or program is running/u);
    assert.equal(registeredSpecs.length, 0);
    assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), false);
  } finally {
    held.lock.release();
  }
});
