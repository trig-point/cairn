import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { createWindowsTaskServiceManager, type ServiceDefinition, type ServiceManager } from "@cairn/host-service";
import { planService, upgradeOwnsDefinitions, type InstallRecord, type ServicePlan } from "../src/host-install-record.ts";
import { checkWindowsHerdrPrincipal, checkWindowsInstallerToken } from "../src/windows-host-principal.ts";
import { withEmptyPath } from "../../../test-support/empty-path.mts";
import { legacyActionLines } from "./support/windows-task-definitions.mts";

const taskName = "cairn.herdr";
const target = { kind: "windows-task", taskName } as const;
const launcherPath = ["C:", "\\Users\\Test\\.config\\cairn\\launchers\\cairn.herdr.ps1"].join("");
const userSid = "S-1-5-21-100-200-300-1001";
const pipeRoot = ["unix", ":", "///%2F.", "/pipe/", "C%3A/Users/Test/.config/herdr/"].join("");
const feedUrl = `${pipeRoot}herdr.sock`;
const clientUrl = `${pipeRoot}herdr-client.sock`;

function normalizedTask(runLevel = "LeastPrivilege", userId = userSid, logonType: string | null = "InteractiveToken"): string {
  return Object.entries({ RunLevel: runLevel, UserId: userId, ...(logonType === null ? {} : { LogonType: logonType }) })
    .map(([key, value]) => `Task/Principals/Principal/${key}=${Buffer.from(value).toString("base64")}`).join("\n");
}

function definitionSet(text = normalizedTask(), launcher = "launcher"): readonly ServiceDefinition[] {
  return [
    { path: `windows-task:\\${taskName}`, text },
    { path: launcherPath, text: launcher },
  ];
}

function serviceManager(text: string | undefined, launcher = "launcher"): ServiceManager {
  const answer = text === undefined
    ? { status: "absent", name: taskName, jobActive: 0 }
    : { status: "present", definition: text, launcher, enabled: true, running: true, jobActive: 1 };
  const runTool = (_program: string, argumentsList: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> => Promise.resolve({
    exitCode: 0,
    stdout: `cairn-task-result:${JSON.stringify(readFileSync(argumentsList.at(-1)!, "utf8").replace(/^\uFEFF/u, "").includes("# cairn-operation: render") ? { status: "rendered", definition: normalizedTask() } : answer)}\r\n`,
    stderr: "",
  });
  return createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: ["C:", "\\Users\\Test\\.config\\cairn\\launchers"].join(""), runTool });
}

function plan(definitions: readonly ServiceDefinition[]): ServicePlan {
  return {
    spec: {
      target: { kind: "windows-task", taskName }, program: ["C:", "\\tools\\herdr.exe"].join(""), arguments: [],
      workingDirectory: ["C:", "\\release"].join(""), environment: {}, agentCommands: [], run: { kind: "always" },
    },
    definitions, operation: "skip", digest: "0".repeat(64), adopted: false,
  };
}

function setup(text = normalizedTask()) {
  const definitions = definitionSet(text);
  return { definitions, manager: serviceManager(text), herdrPlan: plan(definitions) };
}

void test("an owned Limited herdr rerun accepts both reachable default pipes", async () => {
  const inputs = setup();
  const checked: string[] = [];
  const problems = await checkWindowsHerdrPrincipal({
    ...inputs, recordedService: { target, recorded: inputs.definitions, pending: null }, feedUrl, clientUrl,
    connectPipe: (path) => { checked.push(path); return Promise.resolve("reachable"); },
  });
  assert.deepEqual(problems, []);
  assert.equal(checked.length, 2);
  assert.deepEqual(checked.map((path) => path.endsWith("herdr.sock")), [true, false]);
});

void test("Windows foreign task ownership refuses overwrite and requires manual removal", async () => {
  const inputs = setup();
  const problems: string[] = [];
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
  const result = await planService(inputs.manager, inputs.herdrPlan.spec, "0".repeat(64), record, true, problems);
  assert.equal(result, undefined);
  assert.match(problems[0]!, /require manual removal$/u);
  assert.deepEqual(record.services, {});
});

void test("a replaced herdr with old recorded and new pending definitions is owned without changing the saved record", async () => {
  const inputs = setup();
  const saved = { target, recorded: definitionSet(normalizedTask() + "\nold=YQ=="), pending: inputs.definitions };
  const before = structuredClone(saved);
  const problems = await checkWindowsHerdrPrincipal({ ...inputs, recordedService: saved, feedUrl, clientUrl, connectPipe: () => Promise.resolve("reachable") });
  assert.deepEqual(problems, []);
  assert.deepEqual(saved, before);
  const rolledBack = serviceManager(saved.recorded[0]!.text);
  const rollbackProblems = await checkWindowsHerdrPrincipal({ ...inputs, manager: rolledBack, recordedService: saved, feedUrl, clientUrl, connectPipe: () => Promise.resolve("reachable") });
  assert.deepEqual(rollbackProblems, []);
  assert.deepEqual(saved, before);
  const foreign = serviceManager(normalizedTask() + "\nforeign=YQ==");
  const refused = await checkWindowsHerdrPrincipal({ ...inputs, manager: foreign, recordedService: saved, feedUrl, clientUrl, connectPipe: () => { assert.fail("foreign definition must refuse before pipe probes"); return Promise.resolve("unreadable" as const); } });
  assert.match(refused[0]!, /not owned by this host install/u);
  assert.deepEqual(saved, before);
});

void test("a disabled herdr task is owned only when Enabled is its one difference from the record", async () => {
  const enabled = (value: string) => `\nTask/Settings/Enabled=${Buffer.from(value).toString("base64")}`;
  const inputs = setup(normalizedTask() + enabled("true"));
  const saved = { target, recorded: inputs.definitions, pending: null };
  const disabled = serviceManager(normalizedTask() + enabled("false"));
  assert.deepEqual(await checkWindowsHerdrPrincipal({ ...inputs, manager: disabled, recordedService: saved, feedUrl, clientUrl, connectPipe: () => Promise.resolve("absent") }), []);
  const noPipe = () => { assert.fail("a disabled task with another change must refuse before pipe probes"); return Promise.resolve("unreadable" as const); };
  for (const changed of [normalizedTask() + enabled("false") + "\nforeign=YQ==", normalizedTask("LeastPrivilege", "S-1-5-21-100-200-300-2002") + enabled("false")]) {
    const refused = await checkWindowsHerdrPrincipal({ ...inputs, manager: serviceManager(changed), recordedService: saved, feedUrl, clientUrl, connectPipe: noPipe });
    assert.match(refused[0]!, /not owned by this host install/u);
  }
});

void test("a foreign, elevated or non-interactive herdr principal refuses before pipe probes", async () => {
  const signIn = ([["S4U", 'sign-in type is "S4U"'], ["Password", 'sign-in type is "Password"'], ["", 'sign-in type is ""'], [null, "sign-in type is missing"]] as const)
    .map(([logonType, ending]) => ({ taskText: normalizedTask("LeastPrivilege", userSid, logonType), ending }));
  const cases = [{ taskText: normalizedTask("Highest"), ending: "" }, { taskText: normalizedTask("LeastPrivilege", "S-1-5-21-foreign"), ending: "" }, ...signIn];
  for (const [where, { taskText, ending }] of (["proposed", "current"] as const).flatMap((place) => cases.map((row) => [place, row] as const))) {
    const proposed = setup(where === "proposed" ? taskText : normalizedTask());
    const current = setup(where === "current" ? taskText : normalizedTask());
    let probes = 0;
    const problems = await checkWindowsHerdrPrincipal({
      ...proposed, manager: current.manager, recordedService: { target, recorded: current.definitions, pending: null },
      feedUrl, clientUrl, connectPipe: () => { probes += 1; return Promise.resolve("reachable"); },
    });
    assert.ok(problems[0]?.startsWith("herdr-principal-refused:") && problems[0].endsWith(ending), `${where}: ${problems.join("; ")}`);
    assert.equal(probes, 0);
  }
});

void test("an absent herdr task refuses a reachable foreign pipe and permits absent pipes", async () => {
  const inputs = setup();
  const problems = await checkWindowsHerdrPrincipal({
    ...inputs, manager: serviceManager(undefined), recordedService: null, feedUrl, clientUrl,
    connectPipe: (path) => Promise.resolve(path.endsWith("herdr.sock") ? "reachable" : "absent"),
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /herdr-principal-refused: feed pipe .* is occupied/u);
});

void test("a direct Limited pipe EPERM returns the named principal refusal", async () => {
  const inputs = setup();
  const problems = await checkWindowsHerdrPrincipal({
    ...inputs, recordedService: { target, recorded: inputs.definitions, pending: null }, feedUrl, clientUrl,
    connectPipe: (path) => Promise.resolve(path.endsWith("herdr.sock") ? "denied" : "reachable"),
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /herdr-principal-refused: Limited herdr client cannot access feed pipe .* \(EPERM\)/u);
});

void test("an unreadable task inspection refuses rather than treating the task as absent", async () => {
  const inputs = setup();
  const unreadable = { status: "unreadable", name: taskName, message: "captured inspection was incomplete" };
  const runTool = (): Promise<{ exitCode: number; stdout: string; stderr: string }> => Promise.resolve({
    exitCode: 0, stdout: `cairn-task-result:${JSON.stringify(unreadable)}\r\n`, stderr: "",
  });
  const manager = createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: ["C:", "\\Users\\Test\\.config\\cairn\\launchers"].join(""), runTool });
  const problems = await checkWindowsHerdrPrincipal({
    ...inputs, manager, recordedService: { target, recorded: inputs.definitions, pending: null }, feedUrl, clientUrl,
    connectPipe: () => { assert.fail("unreadable task must stop before pipe probes"); return Promise.resolve("unreadable" as const); },
  });
  assert.match(problems[0]!, /^herdr-principal-refused: cannot inspect herdr task/u);
});

void test("a herdr task that drifted outside its launch command is owned as the planner owns it, and its principal is still checked", async () => {
  const launcher = (program: string) => `$program = '${program}'\r\n$programArguments = @()\r\n`;
  const herdr = ["C:", "\\tools\\herdr.exe"].join("");
  const task = (principal = normalizedTask()) => [principal, ...legacyActionLines(launcherPath)].join("\n");
  const inputs = setup(task());
  const recorded = definitionSet(task(), launcher(herdr));
  const saved = { target, recorded, pending: null };
  const noPipe = () => { assert.fail("a refused task must stop before pipe probes"); return Promise.resolve("unreadable" as const); };
  const rows = [
    { live: [task(), `# edited\r\n${launcher(herdr)}`], refusal: undefined },
    { live: [task(), launcher(["C:", "\\other\\herdr.exe"].join(""))], refusal: "not owned by this host install" },
    { live: [task(normalizedTask("Highest")), `# edited\r\n${launcher(herdr)}`], refusal: "does not run as this user at Limited privilege" },
    { live: [task(normalizedTask("LeastPrivilege", userSid, "S4U")), `# edited\r\n${launcher(herdr)}`], refusal: 'sign-in type is "S4U"' },
  ] as const;
  for (const { live: [taskText, launcherText], refusal } of rows) {
    const problems = await checkWindowsHerdrPrincipal({ ...inputs, manager: serviceManager(taskText, launcherText), recordedService: saved, feedUrl, clientUrl,
      connectPipe: refusal === undefined ? () => Promise.resolve("absent") : noPipe });
    assert.deepEqual({ refused: problems.map((problem) => problem.startsWith("herdr-principal-refused: ") && problem.endsWith(refusal ?? "")), count: problems.length },
      { refused: refusal === undefined ? [] : [true], count: refusal === undefined ? 0 : 1 }, refusal ?? "comment-only drift");
  }
  assert.equal(upgradeOwnsDefinitions(taskName, saved, definitionSet(task(), `# edited\r\n${launcher(herdr)}`)), true, "the planner owns the same drift");
});

void test("the installer token check runs the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  await withEmptyPath(context);
  const problem = await checkWindowsInstallerToken();
  assert.ok(problem === undefined || problem.startsWith("herdr-principal-refused: elevated administrator"), problem);
});
