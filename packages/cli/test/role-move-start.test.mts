import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { HOST_MOVE_FILE_NAME, writeHostMove } from "@cairn/contract/host-move";
import type { MovePlan } from "@cairn/contract/host-move-view";
import { recordFirstHost, resolveHostRecordPaths } from "@cairn/contract/host-record";
import { openProgramRun, readProgramRun, resolveProgramRunPath, ROLE_MOVE_RUN, saveProgramRun } from "@cairn/contract/program-run";
import {
  createLaunchdServiceManager, createWindowsTaskServiceManager, launcherArgumentsLine, localRecordCopy,
  resolveRoleMoveLockPath, ROLE_MOVE_RUN_COMMAND, ROLE_MOVE_SERVICE_NAME, roleMoveServiceSpec, roleMoveServiceTarget,
  roleMoveSteps, runRoleMove, tryTakeRunLock, type RoleMoveParts, type RoleMoveRequest, type RoleMoveStepRegistry,
  type ServiceDefinition, type ServiceInspection, type ServiceManager, type ServiceResult, type ServiceSpec,
  type ServiceTarget,
} from "@cairn/host-service";
import { pruneAfterUpgrade, pruneReleases, releasesToKeep, type ReleaseLinkFileSystem } from "../src/release-link.ts";
import { runRoleMoveCommand } from "../src/role-move-command.ts";

const AT = new Date(Date.now() + 60_000).toISOString();
const makePlan = (role: "host" | "gateways", to: string, madeAt = AT): MovePlan => ({
  role, from: { nodeId: "old", name: "Old" }, to: { nodeId: to, name: to }, moves: ["The role"],
  away: { minutes: 5, measuredAt: madeAt }, copyCheckedAt: madeAt, modelCalls: "stop", agents: [], leftovers: [],
  notReported: [], wayBack: "Old starts again.", waitsForWindowsSignIn: false, madeAt,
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

async function ownedMacDefinitions(role: "host" | "gateways" = "gateways", to = "gw-2", number = 1): Promise<readonly ServiceDefinition[]> {
  const launchd = createLaunchdServiceManager({ platform: "darwin", userId: 501, agentsDirectory: "/tmp/agents" });
  const rendered = await launchd.render(roleMoveServiceSpec({
    target: roleMoveServiceTarget("darwin"),
    nodeProgram: "/opt/node/bin/node",
    cliPath: "/opt/cairn/packages/cli/dist/bin.js",
    role, targetMachine: to, number, homeDirectory: "/opt/home",
  }));
  assert.equal(rendered.status, "rendered");
  return rendered.definitions;
}

async function foreignMacDefinitions(): Promise<readonly ServiceDefinition[]> {
  const launchd = createLaunchdServiceManager({ platform: "darwin", userId: 501, agentsDirectory: "/tmp/agents" });
  const rendered = await launchd.render({
    target: roleMoveServiceTarget("darwin"),
    program: "/opt/node/bin/node",
    arguments: ["/opt/other/app.js"],
    workingDirectory: "/opt/home",
    environment: { HOME: "/opt/home" },
    agentCommands: [],
    run: { kind: "every", intervalSeconds: 60 },
  });
  assert.equal(rendered.status, "rendered");
  return rendered.definitions;
}

async function setup(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-role-move-start-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const lines: string[] = [];
  const warnings: string[] = [];
  const registeredSpecs: ServiceSpec[] = [];
  const defaultOwned = await ownedMacDefinitions();
  let servicePresent = false;
  let currentDefinitions: readonly ServiceDefinition[] = defaultOwned;
  let onRegister: (spec: ServiceSpec) => Promise<ServiceResult> = (spec) => {
    registeredSpecs.push(spec);
    servicePresent = true;
    currentDefinitions = defaultOwned;
    return Promise.resolve({ outcome: "registered", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/cairn.role-move.plist", path: "/usr/bin" });
  };
  let onRemove: (target: ServiceTarget, expected?: readonly ServiceDefinition[]) => Promise<ServiceResult> = () => {
    servicePresent = false;
    return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/cairn.role-move.plist" });
  };
  let onInspect: (target: ServiceTarget) => Promise<ServiceInspection> = (target) => Promise.resolve(servicePresent
    ? { status: "present", name: ROLE_MOVE_SERVICE_NAME, definitions: currentDefinitions, loaded: true, running: false }
    : { status: "absent", name: target.kind === "launchd" ? target.label : ROLE_MOVE_SERVICE_NAME });
  const manager: ServiceManager = {
    render: () => Promise.resolve({ status: "refused", name: ROLE_MOVE_SERVICE_NAME, message: "unused" }),
    inspect: (target) => onInspect(target),
    register: (spec) => onRegister(spec),
    replace: () => Promise.resolve({ outcome: "refused", name: ROLE_MOVE_SERVICE_NAME, reason: "not-registered", message: "unused" }),
    remove: (target, expected) => onRemove(target, expected),
    start: () => Promise.resolve({ outcome: "started", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/x" }),
  };
  return {
    root, environment, lines, warnings, registeredSpecs, manager,
    setOnRegister: (fn: typeof onRegister) => { onRegister = fn; },
    setOnRemove: (fn: typeof onRemove) => { onRemove = fn; },
    setOnInspect: (fn: typeof onInspect) => { onInspect = fn; },
    setServicePresent: (present: boolean, definitions: readonly ServiceDefinition[] = defaultOwned) => {
      servicePresent = present;
      currentDefinitions = definitions;
    },
    isServicePresent: () => servicePresent,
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
  assert.equal(registeredSpecs[0]!.arguments.includes("--service-name"), false, "no --service-name on CLI");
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
    assert.match(warnings.join("\n"), /cairn role-move run is running/u);
    assert.equal(warnings.join("\n").includes("cairn role-move end"), false, "no end hint while program holds the lock");
    assert.equal(registeredSpecs.length, 0);
    assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), false);
  } finally {
    held.lock.release();
  }
});

void test("role-move run leaves SIGTERM at default during a step so a mid-step stop ends and the next run goes on", async (context) => {
  const { environment, manager } = await setup(context);
  await recordFirstHost("old", environment);
  const before = process.listenerCount("SIGTERM");
  let stepDone = false;
  let stepRuns = 0;
  let sigtermCountInStep = -1;
  let sigtermCountInRemoveSelf = -1;
  let selfRemoved = 0;
  const steps: RoleMoveStepRegistry = {
    gateways: (request) => {
      const copy = localRecordCopy("old", environment);
      return {
        copies: { host: copy, old: copy, new: copy },
        reference: { role: request.role, number: request.number },
        entry: () => Promise.resolve({
          role: request.role, number: request.number, machine: request.targetMachine, previousMachine: "old",
          at: AT, by: "operator", how: "button",
        }),
        prepare: [],
        isOldRunning: () => Promise.resolve(false),
        startOldAgain: () => Promise.resolve(),
        move: [],
        start: [{
          name: "transfer",
          isDone: () => Promise.resolve(stepDone),
          run: () => {
            stepRuns += 1;
            sigtermCountInStep = process.listenerCount("SIGTERM");
            if (stepRuns === 1) return Promise.reject(new Error("interrupted mid-step"));
            stepDone = true;
            return Promise.resolve();
          },
          undo: () => Promise.resolve(),
        }],
        isOldGivenUp: () => Promise.resolve(true),
        forgetPlan: () => Promise.resolve(),
        report: () => undefined,
      };
    },
  };
  const stepNames = roleMoveSteps(await steps.gateways!({ role: "gateways", targetMachine: "gw-2", number: 1 }, { environment, report: () => undefined })).map(({ name }) => name);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: stepNames }, environment);
  const withRemoveSelf: ServiceManager = {
    ...manager,
    removeSelf: () => {
      selfRemoved += 1;
      sigtermCountInRemoveSelf = process.listenerCount("SIGTERM");
      return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" });
    },
  };
  const runOnce = () => runRoleMoveCommand(["run", "--role", "gateways", "--to", "gw-2", "--number", "1"], {
    environment, platform: "darwin", manager: withRemoveSelf, steps, print: () => undefined, warn: () => undefined,
  });

  // First run enters the transfer step past noWayBack: SIGTERM stays at default (no handler added).
  assert.equal(await runOnce(), 0);
  assert.equal(sigtermCountInStep, before, "no SIGTERM handler may be installed while a step runs");
  assert.equal(selfRemoved, 0, "still open after mid-step stop");
  assert.equal(process.listenerCount("SIGTERM"), before);
  const mid = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(mid.kind === "run" && mid.run.end, null);

  // Second run resumes from the journal, finishes, and installs the SIGTERM handler only during self-removal.
  assert.equal(await runOnce(), 0);
  assert.equal(sigtermCountInStep, before);
  assert.equal(selfRemoved, 1);
  assert.equal(sigtermCountInRemoveSelf, before + 1);
  assert.equal(process.listenerCount("SIGTERM"), before, "SIGTERM handler cleaned up after self-removal");
  const ended = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(ended.kind === "run" && ended.run.end, "completed");
});

void test("an update with a new release while a move waits: Windows starts from the new release via releaseLink, macOS keeps the old release", async (context) => {
  const R1 = `cairn-${"1".repeat(40)}`;
  const R2 = `cairn-${"2".repeat(40)}`;
  const R3 = `cairn-${"3".repeat(40)}`;

  // Windows host in link mode: start writes releases\current + releaseLink so after updates prune R1, next run uses R3.
  {
    const { environment, registeredSpecs, manager } = await setup(context);
    const localAppData = "C:\\Cairn\\Local";
    const releases = `${localAppData}\\Cairn\\tools\\releases`;
    const current = `${releases}\\current`;
    const r1 = `${releases}\\${R1}`;
    const r2 = `${releases}\\${R2}`;
    const r3 = `${releases}\\${R3}`;
    const dirs = new Set([localAppData, releases, r1, r2, r3].map((p) => p.toLowerCase()));
    let linkTarget = r1;
    const norm = (path: string) => win32.resolve(path).toLowerCase();
    const stat = (isLink: boolean) => ({ isSymbolicLink: () => isLink, isDirectory: () => !isLink }) as unknown as ReturnType<ReleaseLinkFileSystem["lstat"]>;
    const releaseLinkFs: ReleaseLinkFileSystem = {
      lstat: (path) => {
        const key = norm(path);
        if (key === norm(current)) return stat(true);
        return dirs.has(key) ? stat(false) : undefined;
      },
      realpath: (path) => norm(path) === norm(current) ? linkTarget : path,
      readdir: (path) => norm(path) === norm(releases) ? [R1, R2, R3].filter((name) => dirs.has(norm(`${releases}\\${name}`))) : [],
      junction: () => undefined,
      rename: () => undefined,
      unlink: () => undefined,
      removeTree: (path) => { dirs.delete(norm(path)); },
      readText: () => "",
    };
    const winEnv = { ...environment, LOCALAPPDATA: localAppData };
    let now = 0;
    const clock: RetryClock = {
      now: () => now,
      wait: async (ms) => {
        now += ms;
        await writeHostMove({ plan: makePlan("host", "new-host"), seenAt: AT }, winEnv);
      },
    };
    const code = await runRoleMoveCommand(["start", "--role", "host", "--to", "new-host"], {
      environment: winEnv, platform: "win32", repositoryRoot: r1, releaseLinkFs,
      nodeProgram: "C:\\Cairn\\tools\\node\\node.exe", manager, steps: dummySteps(winEnv),
      clock, waitTimeoutMilliseconds: 5_000, pollIntervalMilliseconds: 100,
      print: () => undefined, warn: () => undefined,
    });
    assert.equal(code, 0);
    assert.equal(registeredSpecs.length, 1);
    const spec = registeredSpecs[0]!;
    assert.equal(spec.arguments[0], `${current}\\packages\\cli\\dist\\bin.js`);
    assert.equal(spec.releaseLink, current);
    const replies = [
      `cairn-task-result:${JSON.stringify({ status: "missing", taskPresent: false })}\n`,
      `cairn-task-result:${JSON.stringify({ status: "rendered", definition: "scheduler fields" })}\n`,
    ];
    let call = 0;
    const rendered = await createWindowsTaskServiceManager({
      platform: "win32",
      launcherDirectory: "C:\\Cairn\\state\\launchers",
      runTool: () => Promise.resolve({ exitCode: 0, stdout: replies[call++] ?? "", stderr: "" }),
    }).render({
      ...spec, workingDirectory: "C:\\Cairn\\home", environment: { HOME: "C:\\Cairn\\home" }, logPath: "C:\\Cairn\\state\\logs\\role-move.log",
    });
    assert.equal(rendered.status, "rendered", JSON.stringify(rendered));
    const launcher = rendered.definitions.find((def) => def.path.endsWith(".ps1"));
    assert.ok(launcher !== undefined && launcher.text.includes(`$releaseLink = '${current}'`));

    // Host updates flip current R1 -> R2 -> R3 and prune R1; current resolves the next move tick to R3.
    linkTarget = r3;
    const decision = releasesToKeep(releases, {
      linkTarget: r3, rollbackTarget: { read: "ok", value: r2 }, launcherPin: { read: "ok", value: r3 },
      startedReleases: { read: "ok", value: [r3] }, previousReleases: { read: "ok", value: [r2] },
      flipHistory: [{ from: r1, to: r2, at: "2027-01-15T18:00:00.000Z" }, { from: r2, to: r3, at: "2027-01-15T18:10:00.000Z" }],
      oldestLiveStart: { kind: "none" },
    });
    const pruned = pruneReleases(releases, decision, releaseLinkFs);
    assert.deepEqual(pruned.removed, [R1]);
    assert.equal(dirs.has(norm(r1)), false, "old release R1 was pruned");
    assert.equal(releaseLinkFs.realpath(spec.releaseLink), r3, "next run starts from new release R3");
  }

  // macOS host: LaunchAgent plist names R1, so pruneAfterUpgrade keeps R1 while the move waits.
  {
    const { root, environment, manager, setOnRegister } = await setup(context);
    const tools = join(root, "tools");
    const releases = join(tools, "releases");
    const bin = join(root, "bin");
    const agents = join(root, "Library", "LaunchAgents");
    await Promise.all([join(releases, R1), join(releases, R2), join(releases, R3), bin, agents].map((dir) => mkdir(dir, { recursive: true })));
    const launchd = createLaunchdServiceManager({ platform: "darwin", userId: 501, agentsDirectory: agents });
    setOnRegister(async (spec) => {
      const rendered = await launchd.render(spec);
      assert.equal(rendered.status, "rendered");
      for (const def of rendered.definitions) await writeFile(def.path, def.text, "utf8");
      return { outcome: "registered", name: ROLE_MOVE_SERVICE_NAME, definitionPath: rendered.definitions[0]!.path, path: "/usr/bin" };
    });
    let now = 0;
    const clock: RetryClock = {
      now: () => now,
      wait: async (ms) => {
        now += ms;
        await writeHostMove({ plan: makePlan("host", "new-host"), seenAt: AT }, environment);
      },
    };
    const code = await runRoleMoveCommand(["start", "--role", "host", "--to", "new-host"], {
      environment, platform: "darwin", repositoryRoot: join(releases, R1),
      nodeProgram: "/opt/node/bin/node", manager, steps: dummySteps(environment),
      clock, waitTimeoutMilliseconds: 5_000, pollIntervalMilliseconds: 100,
      print: () => undefined, warn: () => undefined,
    });
    assert.equal(code, 0);
    const warnings = await pruneAfterUpgrade({
      platform: "darwin", environment, home: root, tools, bin,
      checkout: join(releases, R3), previous: join(releases, R2),
      launcher: { writtenAt: Date.now(), names: [R2] },
      listProcesses: () => Promise.resolve("1 Tue Jan 15 18:00:00 2027 /usr/bin/true\n"),
    });
    assert.deepEqual(warnings, []);
    assert.equal(existsSync(join(releases, R1)), true, "old release R1 stays on disk while cairn.role-move.plist names it");
  }
});

void test("an unreadable move lock is never free: end refuses naming the lock file and status says it can't tell", async (context) => {
  const { environment, lines, warnings, manager, setServicePresent } = await setup(context);
  setServicePresent(false);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["prepare", "wait-for-yes"] }, environment);
  const lockPath = resolveRoleMoveLockPath(environment);
  const holderPath = `${lockPath}.holder.json`;
  await writeFile(holderPath, "{", "utf8");

  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.ok(warnings.some((line) => line.includes("Can't end it:") && line.includes(lockPath)), warnings.join("\n"));
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), true, "journal stays when lock is unreadable");

  lines.length = 0;
  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["status"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.ok(warnings.some((line) => line.includes("Can't tell whether the move program is running") && line.includes(lockPath)), warnings.join("\n"));
  assert.equal(lines.some((line) => line.includes("no program behind it") || line.includes("cairn role-move end")), false, lines.join("\n"));

  await rm(holderPath);
  lines.length = 0;
  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0);
  assert.equal(lines.at(-1), "Ended.");
});

void test("end holds the move lock against a tick that wants it, and refuses naming the holder when busy", async (context) => {
  const { environment, lines, warnings, manager, setServicePresent, setOnRemove } = await setup(context);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["prepare", "wait-for-yes"] }, environment);
  setServicePresent(true);

  // While a tick holds the lock, end refuses naming the holder and touches nothing.
  const held = await tryTakeRunLock(resolveRoleMoveLockPath(environment), ROLE_MOVE_RUN_COMMAND);
  assert.equal(held.kind, "held");
  try {
    assert.equal(await runRoleMoveCommand(["end"], {
      environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
    }), 1);
    assert.match(warnings.join("\n"), /Can't end it: cairn role-move run is running\./u);
    assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), true);
  } finally {
    held.lock.release();
  }

  // While end removes the job, a tick trying to take the lock gets busy and cannot revive the journal.
  let tickOutcome: string | undefined;
  setOnRemove(async () => {
    const tick = await runRoleMove({
      request: { role: "gateways", targetMachine: "gw-2", number: 1 },
      target: roleMoveServiceTarget("darwin"),
      manager: { removeSelf: () => Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" }) },
      steps: dummySteps(environment), environment,
    });
    tickOutcome = tick.outcome;
    setServicePresent(false);
    return { outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" };
  });
  lines.length = 0;
  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.equal(tickOutcome, "busy");
  assert.equal(lines.at(-1), "Ended.");
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), false);
});

void test("end removes the move job before deleting files, and deletes nothing when removal fails or cannot be confirmed", async (context) => {
  const { environment, lines, warnings, manager, setServicePresent, setOnRemove, isServicePresent } = await setup(context);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["prepare", "wait-for-yes"] }, environment);
  await writeHostMove({ plan: makePlan("gateways", "gw-2"), seenAt: AT }, environment);
  setServicePresent(true);
  const planPath = join(resolveHostRecordPaths(environment).recordPath, "..", HOST_MOVE_FILE_NAME);

  // Removal failure -> warns and deletes nothing.
  setOnRemove(() => Promise.resolve({ outcome: "failed", name: ROLE_MOVE_SERVICE_NAME, step: "bootout", message: "bootout refused" }));
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.match(warnings.join("\n"), /bootout refused/u);
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), true);
  assert.equal(existsSync(planPath), true);

  // Removal says removed, but inspect still sees the service -> refuses and deletes nothing.
  warnings.length = 0;
  setOnRemove(() => Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" }));
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.match(warnings.join("\n"), /still present after removal/u);
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), true);
  assert.equal(existsSync(planPath), true);

  // Clean removal: job is gone before journal is deleted.
  let journalPresentDuringRemove = false;
  setOnRemove(() => {
    journalPresentDuringRemove = existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment));
    setServicePresent(false);
    return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" });
  });
  lines.length = 0;
  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.equal(journalPresentDuringRemove, true);
  assert.equal(isServicePresent(), false);
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), false);
  assert.equal(existsSync(planPath), false);
});

void test("start after end within the same minute removes any leftover owned job and refuses a foreign one", async (context) => {
  const { environment, warnings, registeredSpecs, manager, setServicePresent, isServicePresent } = await setup(context);
  const startNow = (to: string) => {
    let now = 0;
    const clock: RetryClock = {
      now: () => now,
      wait: async (ms) => {
        now += ms;
        await writeHostMove({ plan: makePlan("gateways", to), seenAt: AT }, environment);
      },
    };
    return runRoleMoveCommand(["start", "--role", "gateways", "--to", to], {
      environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
      manager, steps: dummySteps(environment), clock, waitTimeoutMilliseconds: 5_000, pollIntervalMilliseconds: 100,
      print: () => undefined, warn: (line) => { warnings.push(line); },
    });
  };

  // Start move 1 -> end immediately within the same minute -> start move 2 immediately.
  assert.equal(await startNow("gw-a"), 0, warnings.join("\n"));
  assert.equal(isServicePresent(), true);
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: () => undefined, warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.equal(isServicePresent(), false);
  assert.equal(await startNow("gw-b"), 0, warnings.join("\n"));
  assert.equal(registeredSpecs.at(-1)!.arguments.includes("gw-b"), true);

  // Ended journal with a leftover owned job: next start removes the leftover job first instead of failing with "use replace".
  const current = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(current.kind, "run");
  await saveProgramRun({ ...current.run, end: "completed" }, environment);
  setServicePresent(true, await ownedMacDefinitions("gateways", "gw-b", 1));
  assert.equal(await startNow("gw-c"), 0, warnings.join("\n"));
  assert.equal(registeredSpecs.at(-1)!.arguments.includes("gw-c"), true);

  // Foreign job under cairn.role-move -> refused in plain words, nothing written.
  const latest = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(latest.kind, "run");
  await saveProgramRun({ ...latest.run, end: "completed" }, environment);
  setServicePresent(true, await foreignMacDefinitions());
  warnings.length = 0;
  assert.equal(await startNow("gw-d"), 1);
  assert.match(warnings.join("\n"), /not Cairn's move program/u);
  assert.equal(warnings.join("\n").includes("replace"), false);
});

void test("registration that succeeded and then failed keeps the journal naming role-move end, while confirmed absence restores an ended journal", async (context) => {
  // Partial registration: service is present when register reports failure -> keep journal and name role-move end.
  {
    const { environment, warnings, manager, setOnRegister, setServicePresent } = await setup(context);
    setOnRegister(() => {
      setServicePresent(true);
      return Promise.resolve({ outcome: "failed", name: ROLE_MOVE_SERVICE_NAME, step: "kickstart", message: "kickstart exited 1" });
    });
    assert.equal(await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
      environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
      manager, steps: dummySteps(environment), print: () => undefined, warn: (line) => { warnings.push(line); },
    }), 1);
    assert.match(warnings.join("\n"), /Can't register move service: kickstart exited 1/u);
    assert.match(warnings.join("\n"), /cairn role-move end/u);
    const journal = await readProgramRun(ROLE_MOVE_RUN, environment);
    assert.equal(journal.kind === "run" && journal.run.id, "gateways-1");
  }

  // Confirmed absent after failure when an ended journal existed before -> restore that ended journal.
  {
    const { environment, warnings, manager, setOnRegister } = await setup(context);
    const prior = await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-1", steps: ["open"] }, environment);
    const endedPrior = { ...prior, end: "completed" as const };
    await saveProgramRun(endedPrior, environment);
    setOnRegister(() => Promise.resolve({ outcome: "failed", name: ROLE_MOVE_SERVICE_NAME, step: "bootstrap", message: "bootstrap refused" }));
    assert.equal(await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
      environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
      manager, steps: dummySteps(environment), print: () => undefined, warn: (line) => { warnings.push(line); },
    }), 1);
    assert.match(warnings.join("\n"), /Can't register move service: bootstrap refused/u);
    const restored = await readProgramRun(ROLE_MOVE_RUN, environment);
    assert.deepEqual(restored, { kind: "run", run: endedPrior });
  }

  // Both registration failure and rollback failure -> both reasons are printed.
  {
    const { environment, warnings, manager, setOnRegister, setOnInspect } = await setup(context);
    setOnRegister(() => Promise.resolve({ outcome: "failed", name: ROLE_MOVE_SERVICE_NAME, step: "bootstrap", message: "bootstrap refused" }));
    setOnInspect((target) => {
      // First inspect before register sees absent; post-register inspect throws.
      if (warnings.length > 0) return Promise.reject(new Error("inspect timed out"));
      return Promise.resolve({ status: "absent", name: target.kind === "launchd" ? target.label : ROLE_MOVE_SERVICE_NAME });
    });
    assert.equal(await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
      environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
      manager, steps: dummySteps(environment), print: () => undefined, warn: (line) => { warnings.push(line); },
    }), 1);
    assert.match(warnings.join("\n"), /Can't register move service: bootstrap refused/u);
    assert.match(warnings.join("\n"), /inspect timed out/u);
    assert.match(warnings.join("\n"), /cairn role-move end/u);
  }
});

void test("status between two ticks sees the program as present and reports an unreadable service", async (context) => {
  const { environment, lines, warnings, manager, setServicePresent, setOnInspect } = await setup(context);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["prepare", "wait-for-yes"] }, environment);
  const journalPath = resolveProgramRunPath(ROLE_MOVE_RUN, environment);
  const now = Date.now();
  // 45 seconds after last tick (past 30s silent mark, still within 60s interval): service is present, so program is there.
  const earlier = new Date(now - 45_000);
  await utimes(journalPath, earlier, earlier);
  setServicePresent(true);

  assert.equal(await runRoleMoveCommand(["status"], {
    environment, platform: "darwin", manager, now: () => now,
    print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.equal(lines.some((line) => line.includes("no program behind it")), false, lines.join("\n"));
  assert.equal(lines.some((line) => line.includes("cairn role-move end")), false, lines.join("\n"));

  // Unreadable service -> status says it can't tell and exits 1.
  lines.length = 0;
  warnings.length = 0;
  setOnInspect(() => Promise.resolve({ status: "unreadable", name: ROLE_MOVE_SERVICE_NAME, message: "launchctl permission denied" }));
  assert.equal(await runRoleMoveCommand(["status"], {
    environment, platform: "darwin", manager, now: () => now,
    print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.match(warnings.join("\n"), /Can't tell whether the move program is running: can't read the move service: launchctl permission denied/u);
  assert.equal(lines.some((line) => line.includes("no program behind it") || line.includes("cairn role-move end")), false);
});

void test("start wait ignores a plan of an earlier move, shows progress via installWait, and stops immediately on unreadable plan or missing journal", async (context) => {
  // Stale plan from before this start is ignored; wait shows progress via installWait and succeeds once a fresh plan lands.
  {
    const { environment, lines, warnings, manager } = await setup(context);
    const staleAt = new Date(Date.now() - 120_000).toISOString();
    await writeHostMove({ plan: makePlan("gateways", "gw-2", staleAt), seenAt: staleAt }, environment);
    const progressWrites: string[] = [];
    let now = 0;
    let polls = 0;
    const clock: RetryClock = {
      now: () => now,
      wait: async (ms) => {
        now += ms;
        polls += 1;
        if (polls === 2) await writeHostMove({ plan: makePlan("gateways", "gw-2", AT), seenAt: AT }, environment);
      },
    };
    const code = await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
      environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
      manager, steps: dummySteps(environment), clock,
      progress: { write: (text) => { progressWrites.push(text); }, isTerminal: false },
      progressClock: { now: () => now, schedule: () => () => undefined },
      waitTimeoutMilliseconds: 5_000, pollIntervalMilliseconds: 100,
      print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
    });
    assert.equal(code, 0, warnings.join("\n"));
    assert.equal(polls, 2, "stale plan from earlier move must not end the wait on poll 0");
    assert.ok(progressWrites.some((text) => text.includes("waiting for the first plan for gateways-1")), progressWrites.join(""));
  }

  // Unreadable host-move.json ends wait immediately with that reason.
  {
    const { environment, warnings, manager } = await setup(context);
    const planPath = join(resolveHostRecordPaths(environment).recordPath, "..", HOST_MOVE_FILE_NAME);
    await mkdir(join(resolveHostRecordPaths(environment).recordPath, ".."), { recursive: true });
    await writeFile(planPath, "{", "utf8");
    let waits = 0;
    const clock: RetryClock = { now: () => 0, wait: () => { waits += 1; return Promise.resolve(); } };
    const code = await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
      environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
      manager, steps: dummySteps(environment), clock, waitTimeoutMilliseconds: 5_000, pollIntervalMilliseconds: 100,
      print: () => undefined, warn: (line) => { warnings.push(line); },
    });
    assert.equal(code, 1);
    assert.equal(waits, 0, "must end at once without waiting");
    assert.match(warnings.join("\n"), /Can't read the move plan:/u);
  }

  // Missing or replaced journal ends wait immediately.
  {
    const { environment, warnings, manager } = await setup(context);
    let waits = 0;
    const clock: RetryClock = {
      now: () => waits * 100,
      wait: async () => {
        waits += 1;
        await rm(resolveProgramRunPath(ROLE_MOVE_RUN, environment));
      },
    };
    const code = await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
      environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
      manager, steps: dummySteps(environment), clock, waitTimeoutMilliseconds: 5_000, pollIntervalMilliseconds: 100,
      print: () => undefined, warn: (line) => { warnings.push(line); },
    });
    assert.equal(code, 1);
    assert.equal(waits, 1);
    assert.match(warnings.join("\n"), /journal for gateways-1 is gone/u);
  }
});

void test("bootout failure exits non-zero in role-move run and the next tick finishes removal", async (context) => {
  const { environment, manager } = await setup(context);
  await recordFirstHost("old", environment);
  const steps: RoleMoveStepRegistry = {
    gateways: (request) => {
      const copy = localRecordCopy("old", environment);
      return {
        copies: { host: copy, old: copy, new: copy },
        reference: { role: request.role, number: request.number },
        entry: () => Promise.resolve({
          role: request.role, number: request.number, machine: request.targetMachine, previousMachine: "old",
          at: AT, by: "operator", how: "button",
        }),
        prepare: [], isOldRunning: () => Promise.resolve(false), startOldAgain: () => Promise.resolve(),
        move: [], start: [], isOldGivenUp: () => Promise.resolve(true), forgetPlan: () => Promise.resolve(),
        report: () => undefined,
      };
    },
  };
  const stepNames = roleMoveSteps(await steps.gateways!({ role: "gateways", targetMachine: "gw-2", number: 1 }, { environment, report: () => undefined })).map(({ name }) => name);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: stepNames }, environment);
  let failBootout = true;
  const withRemoveSelf: ServiceManager = {
    ...manager,
    removeSelf: () => Promise.resolve(failBootout
      ? { outcome: "failed", name: ROLE_MOVE_SERVICE_NAME, step: "bootout", message: "bootout failed" }
      : { outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" }),
  };
  const runOpts = { environment, platform: "darwin" as const, manager: withRemoveSelf, steps, print: () => undefined, warn: () => undefined };
  assert.equal(await runRoleMoveCommand(["run", "--role", "gateways", "--to", "gw-2", "--number", "1"], runOpts), 1, "failed bootout must not exit 0");
  failBootout = false;
  assert.equal(await runRoleMoveCommand(["run", "--role", "gateways", "--to", "gw-2", "--number", "1"], runOpts), 0, "next tick finishes self-removal cleanly");
});

void test("status and end treat a dead lock holder left by a crashed process as free", async (context) => {
  const { environment, lines, warnings, manager, setServicePresent } = await setup(context);
  setServicePresent(false);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["prepare", "wait-for-yes"] }, environment);
  const lockPath = resolveRoleMoveLockPath(environment);
  const holderPath = `${lockPath}.holder.json`;
  const witnessPath = `${lockPath}.holder.db`;

  // Take a real lock, copy its diagnostic files, then release it and restore the copies to simulate a dead holder.
  const held = await tryTakeRunLock(lockPath, ROLE_MOVE_RUN_COMMAND);
  assert.equal(held.kind, "held");
  await copyFile(holderPath, `${holderPath}.stale`);
  await copyFile(witnessPath, `${witnessPath}.stale`);
  held.lock.release();
  await copyFile(`${holderPath}.stale`, holderPath);
  await copyFile(`${witnessPath}.stale`, witnessPath);
  await rm(`${holderPath}.stale`);
  await rm(`${witnessPath}.stale`);

  assert.equal(await runRoleMoveCommand(["status"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.ok(lines.includes("gateways-1 is open, no program behind it."), lines.join("\n"));
  assert.equal(lines.at(-1), "To end it: cairn role-move end");

  lines.length = 0;
  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.equal(lines.at(-1), "Ended.");
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), false);
});

void test("when a Windows move task is gone but its launcher or interval file remains, end and start clear owned leftovers and refuse a foreign launcher", async (context) => {
  const { root, environment, lines, warnings, manager, setServicePresent } = await setup(context);
  setServicePresent(false);
  const launchersDir = join(root, "launchers");
  await mkdir(launchersDir, { recursive: true });
  const launcherPath = join(launchersDir, `${ROLE_MOVE_SERVICE_NAME}.ps1`);
  const intervalPath = `${launcherPath}.interval`;
  const ownedText = ["$program = 'C:\\Cairn\\node.exe'", launcherArgumentsLine(["C:\\Cairn\\cli.js", "role-move", "run", "--role", "gateways", "--to", "gw-2", "--number", "1"]), ""].join("\r\n");

  // end clears leftover owned launcher + interval when the scheduled task is already gone.
  await writeFile(launcherPath, ownedText, "utf8");
  await writeFile(intervalPath, "2027-01-15T18:30:00.000Z", "utf8");
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "win32", launchersDirectory: launchersDir, manager,
    print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.equal(existsSync(launcherPath), false);
  assert.equal(existsSync(intervalPath), false);
  assert.equal(lines.at(-1), "Ended.");

  // start clears leftover owned launcher + interval when the scheduled task is already gone.
  await writeFile(launcherPath, ownedText, "utf8");
  await writeFile(intervalPath, "2027-01-15T18:30:00.000Z", "utf8");
  let now = 0;
  const clock: RetryClock = {
    now: () => now,
    wait: async (ms) => {
      now += ms;
      await writeHostMove({ plan: makePlan("gateways", "gw-2"), seenAt: AT }, environment);
    },
  };
  assert.equal(await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
    environment, platform: "win32", launchersDirectory: launchersDir,
    nodeProgram: "C:\\Cairn\\node.exe", cliPath: "C:\\Cairn\\cli.js",
    manager, steps: dummySteps(environment), clock, waitTimeoutMilliseconds: 5_000, pollIntervalMilliseconds: 100,
    print: () => undefined, warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.equal(existsSync(launcherPath), false);
  assert.equal(existsSync(intervalPath), false);

  // Foreign launcher left behind -> both end and start refuse in plain words and keep it.
  const foreignText = ["$program = 'C:\\Other\\app.exe'", launcherArgumentsLine(["C:\\Other\\script.js"]), ""].join("\r\n");
  await writeFile(launcherPath, foreignText, "utf8");
  await writeFile(intervalPath, "2027-01-15T18:30:00.000Z", "utf8");
  setServicePresent(false);
  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "win32", launchersDirectory: launchersDir, manager,
    print: () => undefined, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.match(warnings.join("\n"), /not Cairn's move program/u);
  assert.equal(existsSync(launcherPath), true);
  assert.equal(existsSync(intervalPath), true);

  const current = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (current.kind === "run") await saveProgramRun({ ...current.run, end: "completed" }, environment);
  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
    environment, platform: "win32", launchersDirectory: launchersDir,
    nodeProgram: "C:\\Cairn\\node.exe", cliPath: "C:\\Cairn\\cli.js",
    manager, steps: dummySteps(environment), clock, waitTimeoutMilliseconds: 5_000, pollIntervalMilliseconds: 100,
    print: () => undefined, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.match(warnings.join("\n"), /not Cairn's move program/u);
  assert.equal(existsSync(launcherPath), true);
  assert.equal(existsSync(intervalPath), true);
});
