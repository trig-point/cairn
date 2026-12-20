#!/usr/bin/env node
// Registers, replaces and removes a throwaway systemd user unit through the real systemctl, and
// records every call for the unit tests' captures; Linux only, as a lingering non-root user.
// Run: node packages/host-service/smoke/systemd-user.mts <linger-off|full|escaping|throttle> <capture.jsonl>
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createSystemdUserServiceManager, type ServiceManager, type ServiceSpec, type ToolRun, type ToolRunner } from "../src/index.ts";

export const SMOKE_UNIT = "cairn-lane-smoke-cai-2058";
const MARKER = "cai-2058-smoke-marker";
const OBSERVATION_CEILING_MILLISECONDS = 120_000;
const POLL_SPACING_MILLISECONDS = 2_000;

function runTool(executable: string, argumentList: readonly string[]): Promise<ToolRun> {
  const environment = { ...process.env, LC_ALL: "C", SYSTEMD_PAGER: "", XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${String(process.getuid?.())}` };
  return new Promise((settle) => {
    execFile(executable, [...argumentList], { encoding: "utf8", env: environment, windowsHide: true }, (error, stdout, stderr) => {
      const exitCode = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      settle({ exitCode, stdout, stderr: error !== null && stderr === "" ? error.message : stderr });
    });
  });
}

function recording(capturePath: string, phase: string): ToolRunner {
  let sequence = 0;
  return async (executable, argumentList) => {
    const result = await runTool(executable, argumentList);
    sequence += 1;
    appendFileSync(capturePath, `${JSON.stringify({ phase, sequence, at: new Date().toISOString(), call: [executable, ...argumentList], ...result })}\n`);
    return result;
  };
}

const log = (line: string): void => {
  console.log(line);
};

async function show(unit: string, properties: string): Promise<Map<string, string>> {
  const shown = await runTool("systemctl", ["--user", "show", `--property=${properties}`, "--", unit]);
  return new Map(shown.stdout.split("\n").filter((line) => line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
}

async function printUnit(unit: string): Promise<string> {
  const cat = await runTool("systemctl", ["--user", "cat", "--", unit]);
  const shown = await runTool("systemctl", ["--user", "show", "--property=Restart,RestartUSec,StartLimitIntervalUSec,StartLimitBurst,Environment,ExecStart,ActiveState,SubState,MainPID,NRestarts,UnitFileState,FragmentPath", "--", unit]);
  return `$ systemctl --user cat ${unit} (exit ${String(cat.exitCode)})\n${cat.stdout}${cat.stderr}\n$ systemctl --user show ${unit} (exit ${String(shown.exitCode)})\n${shown.stdout}${shown.stderr}`;
}

async function markerProcesses(): Promise<string> {
  const listed = await runTool("pgrep", ["-a", "-f", MARKER]);
  return listed.stdout.split("\n").filter((line) => line.trim() !== "" && !line.includes("pgrep")).join("\n");
}

// The wrapper shell names itself cairn-restart-throttle; its sleep and program carry the marker or run under it.
async function wrapperProcesses(): Promise<string> {
  const listed = await runTool("pgrep", ["-a", "-f", `cairn-restart-throttle|${MARKER}`]);
  return listed.stdout.split("\n").filter((line) => line.trim() !== "" && !line.includes("pgrep")).join("\n");
}

/** Distinct process ids the program printed as `<label> <pid>`: one per run it actually executed. */
export function observedRuns(logText: string, label: string): readonly number[] {
  const runs = logText.split("\n").flatMap((line) => {
    const pid = line.startsWith(`${label} `) ? line.slice(label.length + 1) : "";
    return /^\d+$/u.test(pid) ? [Number(pid)] : [];
  });
  return [...new Set(runs)];
}

async function waitFor(what: string, condition: () => Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + OBSERVATION_CEILING_MILLISECONDS;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await pause(POLL_SPACING_MILLISECONDS);
  }
  log(`gave up waiting for ${what}`);
  return false;
}

// Two hand-written units that differ only in the start limit, run with a one-second pause.
async function startLimitControl(unitDirectory: string, program: string): Promise<boolean> {
  const variants = [
    { unit: `${SMOKE_UNIT}-limit-default.service`, extra: "" },
    { unit: `${SMOKE_UNIT}-limit-off.service`, extra: "StartLimitIntervalSec=0\n" },
  ];
  for (const variant of variants) {
    writeFileSync(join(unitDirectory, variant.unit), `[Unit]\nDescription=${variant.unit}\n${variant.extra}\n[Service]\nExecStart="${program}" "-e" "process.exit(3)" "${MARKER}"\nRestart=always\nRestartSec=1\n`);
  }
  await runTool("systemctl", ["--user", "daemon-reload"]);
  for (const variant of variants) await runTool("systemctl", ["--user", "start", "--", variant.unit]);
  const [withDefault, withLimitOff] = variants.map((variant) => variant.unit) as [string, string];
  const parked = await waitFor("the default-limit unit to park", async () => (await show(withDefault, "ActiveState")).get("ActiveState") === "failed");
  const keptGoing = await waitFor("the limit-off unit to pass the burst", async () => Number((await show(withLimitOff, "NRestarts")).get("NRestarts")) >= 8);
  for (const variant of variants) log(await printUnit(variant.unit));
  const offState = (await show(withLimitOff, "ActiveState,Result")).get("ActiveState");
  for (const variant of variants) {
    await runTool("systemctl", ["--user", "stop", "--", variant.unit]);
    await runTool("systemctl", ["--user", "reset-failed", "--", variant.unit]);
    rmSync(join(unitDirectory, variant.unit), { force: true });
  }
  await runTool("systemctl", ["--user", "daemon-reload"]);
  log(`start-limit control: default limit parked in failed=${String(parked)}; limit off passed 8 restarts=${String(keptGoing)}, state ${String(offState)}`);
  return parked && keptGoing && offState !== "failed";
}

type Check = (step: string, passed: boolean, detail: unknown) => void;

// A throttled unit: a short run waits out the throttle, a long run restarts at once, and a
// replace or remove during the pause returns promptly. The result says whether a unit is left.
async function throttlePhase(manager: ServiceManager, spec: ServiceSpec, logPath: string, unitFile: string, check: Check): Promise<boolean> {
  // Each run logs its own start and exit, so the gaps below are measured by the program itself.
  const throttle = 20;
  const script = "const say = (event) => console.log(JSON.stringify({ event, mode: process.argv[1], at: Date.now(), argv: process.argv.slice(1) })); "
    + "say('start'); if (process.argv[1] === 'long') setTimeout(() => { say('exit'); process.exit(3); }, 25000); else { say('exit'); process.exit(3); }";
  const awkward = ["two words", "a \"quoted\" word", "$HOME and ${USER}", "100% and %h", ""];
  type RunEvent = { event: string; mode: string; at: number; argv: string[] };
  const events = (): RunEvent[] => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "")
    .split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as RunEvent);
  const throttled = (mode: string): ServiceSpec => ({
    ...spec, arguments: ["-e", script, mode, ...awkward, MARKER], run: { kind: "always", restartThrottleSeconds: throttle },
  });

  const registration = await manager.register(throttled("short"));
  let registered = registration.outcome === "registered";
  check("register a throttled unit whose program exits at once", registered, registration);
  log(await printUnit(`${SMOKE_UNIT}.service`));
  await waitFor("three short runs", () => Promise.resolve(events().filter((run) => run.event === "start").length >= 3));
  const starts = events().filter((run) => run.event === "start").map((run) => run.at);
  const gaps = starts.slice(1).map((at, index) => at - (starts[index] ?? at));
  check(`a run that exits at once restarts about ${String(throttle)} s after it started`, gaps.length >= 2 && gaps.every((gap) => gap >= throttle * 1000 && gap <= throttle * 1000 + 6000), { gapsMilliseconds: gaps });
  const firstArguments = events()[0]?.argv ?? [];
  check("the program received its arguments byte for byte through the wrapper", JSON.stringify(firstArguments) === JSON.stringify(["short", ...awkward, MARKER]), { received: firstArguments });

  const replaceStarted = Date.now();
  const toLong = await manager.replace(throttled("long"));
  const replaceMilliseconds = Date.now() - replaceStarted;
  check("replace during a pause returns promptly", toLong.outcome === "replaced" && replaceMilliseconds < 5000, { outcome: toLong, replaceMilliseconds });
  await waitFor("a long run to exit and the next to start", () => Promise.resolve(events().filter((run) => run.mode === "long" && run.event === "start").length >= 2));
  const longRuns = events().filter((run) => run.mode === "long");
  const longExit = longRuns.find((run) => run.event === "exit")?.at ?? 0;
  const nextStart = longRuns.filter((run) => run.event === "start")[1]?.at ?? 0;
  const firstLongStart = longRuns[0]?.at ?? 0;
  check(`a run longer than ${String(throttle)} s restarts at once`, longExit - firstLongStart >= throttle * 1000 && nextStart - longExit < 5000, { ranMilliseconds: longExit - firstLongStart, exitToNextStartMilliseconds: nextStart - longExit });

  const shortExitsBefore = events().filter((run) => run.mode === "short" && run.event === "exit").length;
  const toShort = await manager.replace(throttled("short"));
  check("replace back to the short program", toShort.outcome === "replaced", toShort);
  await waitFor("the short program to run and exit", () => Promise.resolve(events().filter((run) => run.mode === "short" && run.event === "exit").length > shortExitsBefore));
  await pause(3000);
  log(`processes during the pause:\n${await wrapperProcesses()}`);
  check("the wrapper is sleeping out the pause before the remove", (await wrapperProcesses()).includes("cairn-restart-throttle"), await wrapperProcesses());
  const removeStarted = Date.now();
  const removal = await manager.remove(spec.target);
  const removeMilliseconds = Date.now() - removeStarted;
  registered = removal.outcome !== "removed";
  check("remove during a pause returns promptly", removal.outcome === "removed" && removeMilliseconds < 5000, { removal, removeMilliseconds });
  check("no unit file remains", !existsSync(unitFile), `${unitFile} exists: ${String(existsSync(unitFile))}`);
  check("systemd no longer knows the unit", (await show(`${SMOKE_UNIT}.service`, "LoadState")).get("LoadState") === "not-found", await printUnit(`${SMOKE_UNIT}.service`));
  check("no wrapper, sleep or program of the unit remains", (await wrapperProcesses()) === "", (await wrapperProcesses()) || "pgrep: none");
  return registered;
}

async function main(phase: string, capturePath: string): Promise<number> {
  const failures: string[] = [];
  const check = (step: string, passed: boolean, detail: unknown): void => {
    log(`\n=== ${passed ? "PASS" : "FAIL"} ${step}\n${typeof detail === "string" ? detail : JSON.stringify(detail, null, 2)}`);
    if (!passed) failures.push(step);
  };
  const unitDirectory = join(homedir(), ".config", "systemd", "user");
  const unitFile = join(unitDirectory, `${SMOKE_UNIT}.service`);
  const workDirectory = mkdtempSync(join(tmpdir(), "cai-2058-smoke-"));
  const logPath = join(workDirectory, "unit.log");
  const manager = createSystemdUserServiceManager({ runTool: recording(capturePath, phase) });
  const spec: ServiceSpec = {
    target: { kind: "systemd-user", unitName: SMOKE_UNIT },
    program: process.execPath,
    arguments: ["-e", "console.log('failing run', process.pid); process.exit(3)", MARKER],
    workingDirectory: workDirectory,
    environment: { XDG_STATE_HOME: join(workDirectory, "state") },
    agentCommands: ["codex", "claude"],
    run: { kind: "always" },
    logPath,
  };
  let registered = false;
  try {
    const cliRefusal = await manager.register({ ...spec, agentCommands: [...spec.agentCommands, "cairn-no-such-cli"] });
    check("an unresolvable CLI is refused, naming it", cliRefusal.outcome === "refused" && cliRefusal.reason === "agent-cli-unresolved" && cliRefusal.commands.includes("cairn-no-such-cli"), cliRefusal);
    check("the CLI refusal wrote no unit file", !existsSync(unitFile), `${unitFile} exists: ${String(existsSync(unitFile))}`);

    if (phase === "linger-off") {
      const lingerRefusal = await manager.register(spec);
      check("registration without linger is refused", lingerRefusal.outcome === "refused" && lingerRefusal.reason === "linger-disabled", lingerRefusal);
      check("the linger refusal wrote no unit file", !existsSync(unitFile), `${unitFile} exists: ${String(existsSync(unitFile))}`);
      return finish(failures);
    }

    if (phase === "throttle") {
      registered = await throttlePhase(manager, spec, logPath, unitFile, check);
      return finish(failures);
    }

    if (phase === "escaping") {
      // The program's own argv and environment are the oracle for how systemd unquoted the unit.
      const awkward = ["two words", "a \"quoted\" word", "back\\slash", "$HOME and ${USER}", "100% and %h", "", "trailing\\"];
      const printer = "console.log(JSON.stringify({ argv: process.argv.slice(1), state: process.env.XDG_STATE_HOME }))";
      const escaped = await manager.register({
        ...spec,
        arguments: ["-e", printer, ...awkward],
        environment: { XDG_STATE_HOME: `${workDirectory}/100% "odd" \\ $HOME` },
      });
      registered = escaped.outcome === "registered";
      check("register a unit with awkward arguments", registered, escaped);
      const printedLine = await waitFor("the awkward unit's output", () => Promise.resolve(existsSync(logPath) && readFileSync(logPath, "utf8").includes("argv")));
      log(await printUnit(`${SMOKE_UNIT}.service`));
      const firstLine = printedLine ? readFileSync(logPath, "utf8").split("\n").find((line) => line.includes("argv")) ?? "{}" : "{}";
      const received = JSON.parse(firstLine) as { argv?: string[]; state?: string };
      check("the program received exactly the arguments asked for", JSON.stringify(received.argv) === JSON.stringify(awkward), { asked: awkward, received: received.argv });
      check("the program received exactly the environment value asked for", received.state === `${workDirectory}/100% "odd" \\ $HOME`, { received: received.state });
      const removal = await manager.remove(spec.target);
      registered = removal.outcome !== "removed";
      check("remove the awkward unit", removal.outcome === "removed", removal);
      return finish(failures);
    }

    const registration = await manager.register(spec);
    registered = registration.outcome === "registered";
    check("register", registered, registration);
    log(await printUnit(`${SMOKE_UNIT}.service`));
    const logText = (): string => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "");
    const restarted = await waitFor("six restarts the program itself printed", async () =>
      Number((await show(`${SMOKE_UNIT}.service`, "NRestarts")).get("NRestarts")) >= 6 && observedRuns(logText(), "failing run").length >= 7);
    const afterRestarts = await show(`${SMOKE_UNIT}.service`, "NRestarts,ActiveState,SubState,Result");
    check("the failing unit restarted past the default start burst and is not parked in failed", restarted && afterRestarts.get("ActiveState") !== "failed", Object.fromEntries(afterRestarts));
    const runs = observedRuns(logText(), "failing run");
    check("each restart ran the program again (seven distinct runs printed by the program)", runs.length >= 7, { runs, log: logText() || "(no log)" });

    const again = await manager.register(spec);
    check("registering it again is refused", again.outcome === "refused" && again.reason === "already-registered", again);

    const replacement = await manager.replace({
      ...spec,
      arguments: ["-e", "console.log('replaced run', process.pid); setInterval(() => {}, 1 << 30)", MARKER],
      environment: { XDG_STATE_HOME: join(workDirectory, "state-replaced") },
    });
    check("replace", replacement.outcome === "replaced", replacement);
    // systemd reports running at fork, before node has exec'd and printed, so wait on the output itself.
    const printed = await waitFor("the replaced unit's output", () => Promise.resolve(readFileSync(logPath, "utf8").includes("replaced run")));
    log(await printUnit(`${SMOKE_UNIT}.service`));
    check("the new definition is the one running", printed && (await show(`${SMOKE_UNIT}.service`, "SubState")).get("SubState") === "running", readFileSync(logPath, "utf8").split("\n").slice(-3).join("\n"));
    // The same query must see the process now for its empty answer after removal to mean anything.
    check("the replacement's process is alive", (await markerProcesses()).includes("replaced run"), await markerProcesses());

    const removal = await manager.remove(spec.target);
    registered = removal.outcome !== "removed";
    check("remove", removal.outcome === "removed", removal);
    check("no unit file remains", !existsSync(unitFile), `${unitFile} exists: ${String(existsSync(unitFile))}`);
    check("systemd no longer knows the unit", (await show(`${SMOKE_UNIT}.service`, "LoadState")).get("LoadState") === "not-found", await printUnit(`${SMOKE_UNIT}.service`));
    check("no process of the unit remains", (await markerProcesses()) === "", (await markerProcesses()) || "pgrep: none");
    const secondRemoval = await manager.remove(spec.target);
    check("removing it again says so by name", secondRemoval.outcome === "refused" && secondRemoval.reason === "not-registered", secondRemoval);

    const every = await manager.register({ ...spec, run: { kind: "every", intervalSeconds: 3600 }, arguments: ["-e", "console.log('scheduled run', process.pid)", MARKER] });
    registered = every.outcome === "registered";
    check("an interval unit registers as a timer", registered, every);
    const ranOnce = await waitFor("the scheduled run", () => Promise.resolve(existsSync(logPath) && readFileSync(logPath, "utf8").includes("scheduled run")));
    log(await printUnit(`${SMOKE_UNIT}.timer`));
    check("the timer ran the service once at start", ranOnce, readFileSync(logPath, "utf8").split("\n").slice(-2).join("\n"));
    const everyRemoval = await manager.remove(spec.target);
    registered = everyRemoval.outcome !== "removed";
    check("the interval unit is removed with its timer", everyRemoval.outcome === "removed" && !existsSync(join(unitDirectory, `${SMOKE_UNIT}.timer`)), everyRemoval);

    check("start-limit control: the default limit parks, the unit's setting keeps retrying", await startLimitControl(unitDirectory, process.execPath), "see the two units printed above");
  } catch (error) {
    check("the smoke ran without throwing", false, error instanceof Error ? error.stack ?? error.message : String(error));
  } finally {
    if (registered || existsSync(unitFile)) {
      const cleanup = await manager.remove(spec.target).catch((error: unknown) => ({ outcome: "threw", error: String(error) }));
      check("cleanup removed the unit this run left behind", cleanup.outcome === "removed", cleanup);
    }
    rmSync(workDirectory, { recursive: true, force: true });
  }
  return finish(failures);
}

function finish(failures: readonly string[]): number {
  log(failures.length === 0 ? "\nSMOKE PASSED" : `\nSMOKE FAILED: ${failures.join("; ")}`);
  return failures.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [phase = "", capturePath = ""] = process.argv.slice(2);
  if (!["linger-off", "full", "escaping", "throttle"].includes(phase) || capturePath === "") {
    console.error("usage: systemd-user.mts <linger-off|full|escaping|throttle> <capture.jsonl>");
    process.exitCode = 2;
  } else {
    mkdirSync(resolve(capturePath, ".."), { recursive: true });
    process.exitCode = await main(phase, capturePath);
  }
}
