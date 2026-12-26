import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { readTestTimeout } from "../../../scripts/run-package-tests.mts";
import { runGateSupervisor, type GateSupervisorDependencies } from "../src/workload-supervisor.mts";

const CEILING = 1_000;
const workloadFile = fileURLToPath(new URL("../src/ledger-workload.mts", import.meta.url));
const posixOnly = { skip: process.platform === "win32" };

function folder(context: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "push ceiling "));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function steppedSupervisor() {
  let now = 0;
  let timers: { at: number; run: () => void }[] = [];
  const signals: NodeJS.Signals[] = [];
  let alive = true;
  let start = (): void => undefined;
  const commandStarted = new Promise<void>((done) => { start = done; });
  const dependencies: GateSupervisorDependencies = {
    supervisorPid: 1,
    attach: () => Promise.resolve({ ok: true }),
    release: () => Promise.resolve({ ok: true }),
    spawnWorkload: () => ({ pid: 2, outcome: new Promise(() => undefined) }),
    hookExited: new Promise(() => undefined),
    commandStarted,
    scheduleTimer: (delay, run) => {
      const timer = { at: now + delay, run };
      timers.push(timer);
      return () => { timers = timers.filter((other) => other !== timer); };
    },
    processGroupIsAlive: () => alive,
    listProcessGroup: () => [],
    signalProcessGroup: (_group, signal) => { signals.push(signal); alive = false; },
    reportProcessTree: () => undefined,
    writeStderr: () => undefined,
    monotonicMilliseconds: () => now,
  };
  return {
    dependencies,
    signals,
    start: () => start(),
    async step(milliseconds: number): Promise<void> {
      await new Promise(setImmediate);
      now += milliseconds;
      for (const timer of timers.filter((entry) => entry.at <= now)) {
        timers = timers.filter((other) => other !== timer);
        timer.run();
      }
      await new Promise(setImmediate);
    },
  };
}

void test("waiting in line longer than the ceiling ends nothing; the command's own time is limited", async () => {
  const supervisor = steppedSupervisor();
  const result = runGateSupervisor({
    ledgerPath: "external", taskId: "external", workload: ["x"], environment: {},
    workloadHangCeilingMilliseconds: CEILING,
  }, supervisor.dependencies);
  await supervisor.step(CEILING * 10);
  assert.deepEqual(supervisor.signals, []);
  supervisor.start();
  await supervisor.step(CEILING - 1);
  assert.deepEqual(supervisor.signals, []);
  await supervisor.step(1);
  await supervisor.step(50);
  assert.equal((await result).terminal, "timedOut");
  assert.deepEqual(supervisor.signals, ["SIGTERM"]);
});

function node(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, args, {
    encoding: "utf8", env, timeout: readTestTimeout(undefined, "hangCeilingMs"), windowsHide: true,
  });
}

void test("the starter writes its mark before the command starts", (context) => {
  const mark = join(folder(context), "started");
  const result = node([workloadFile, "--started", mark, process.execPath, "-e",
    "process.exit(require('node:fs').existsSync(process.argv[1]) ? 23 : 1)", mark]);
  assert.equal(result.status, 23, result.stderr);
});

void test("a starter that cannot write its mark does not start the command", (context) => {
  const directory = folder(context);
  const ran = join(directory, "ran");
  const result = node([workloadFile, "--started", join(directory, "gone", "started"), process.execPath, "-e",
    "require('node:fs').writeFileSync(process.argv[1], '')", ran]);
  assert.equal(result.status, 75, result.stderr);
  assert.match(result.stderr, /the command did not start/u);
  assert.equal(existsSync(ran), false);
});

/** A push through a stand-in `task-ledger`, which either refuses or runs what follows `--`. */
function pushThrough(context: TestContext, refuse: boolean) {
  const directory = folder(context);
  const ledger = join(directory, "task-ledger");
  const seen = join(directory, "seen.json");
  writeFileSync(ledger, `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const argv = process.argv.slice(2);
writeFileSync(${JSON.stringify(seen)}, JSON.stringify(argv));
if (${String(refuse)}) process.exit(75);
const [command, ...args] = argv.slice(argv.indexOf("--") + 1);
process.exit(spawnSync(command, args, { stdio: "inherit" }).status ?? 1);
`);
  chmodSync(ledger, 0o755);
  const ran = join(directory, "ran");
  const driver = `
    import { runLedgerWorkload } from ${JSON.stringify(new URL("../src/ledger-workload.mts", import.meta.url).href)};
    const result = await runLedgerWorkload("gate", "pre-push", process.execPath,
      ["-e", "require('node:fs').writeFileSync(process.argv[1], '')", ${JSON.stringify(ran)}], process.cwd());
    process.exitCode = result.exitCode;
  `;
  const result = node(["--input-type=module", "-e", driver], {
    ...process.env, PATH: [directory, dirname(process.execPath), process.env.PATH].join(delimiter),
  });
  const argv = JSON.parse(readFileSync(seen, "utf8")) as string[];
  return { result, argv, ran: existsSync(ran), mark: argv[argv.indexOf("--started") + 1]! };
}

void test("a push marks its command's start in its own folder and removes it", posixOnly, (context) => {
  const first = pushThrough(context, false);
  const second = pushThrough(context, false);
  assert.equal(first.result.status, 0, first.result.stderr);
  assert.equal(first.ran, true);
  assert.notEqual(first.mark, second.mark);
  assert.equal(existsSync(dirname(first.mark)), false);
});

void test("a push whose place is refused fails with 75 and runs nothing", posixOnly, (context) => {
  const push = pushThrough(context, true);
  assert.equal(push.result.status, 75, push.result.stderr);
  assert.equal(push.ran, false);
  assert.equal(existsSync(dirname(push.mark)), false);
});

void test("a killed push leaves no mark folder behind", posixOnly, async (context) => {
  const directory = folder(context);
  const ledger = join(directory, "task-ledger");
  const seen = join(directory, "mark");
  writeFileSync(ledger, `#!/usr/bin/env node
const argv = process.argv.slice(2);
const [command, ...args] = argv.slice(argv.indexOf("--") + 1);
require("node:child_process").spawnSync(command, args, { stdio: "inherit" });
`);
  chmodSync(ledger, 0o755);
  // The command reports the mark it runs under, then stays until the push ends and takes it along.
  const command = `require('node:fs').writeFileSync(process.argv[1], require('node:child_process')
    .execFileSync('ps', ['-o', 'command=', '-p', String(process.ppid)], { encoding: 'utf8' })); setInterval(() => {}, 1000)`;
  const push = spawn(process.execPath, ["--input-type=module", "-e", `
    import { runLedgerWorkload } from ${JSON.stringify(new URL("../src/ledger-workload.mts", import.meta.url).href)};
    await runLedgerWorkload("gate", "pre-push", process.execPath, ["-e", ${JSON.stringify(command)}, ${JSON.stringify(seen)}], process.cwd());
  `], {
    env: { ...process.env, PATH: [directory, dirname(process.execPath), process.env.PATH].join(delimiter) },
    stdio: "ignore", windowsHide: true,
  });
  await eventually(context, () => existsSync(seen) && readFileSync(seen, "utf8").includes("--started"));
  const mark = /--started (.*\/started) /u.exec(readFileSync(seen, "utf8"))![1]!;
  assert.equal(existsSync(mark), true);
  push.kill("SIGKILL");
  await eventually(context, () => !existsSync(dirname(mark)));
});

/** Waits for something another process does; the test runner's time limit is the only clock. */
async function eventually(context: TestContext, condition: () => boolean): Promise<void> {
  while (!condition()) {
    context.signal.throwIfAborted();
    await new Promise(setImmediate);
  }
}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; return false; }
};

/** A stand-in `task-ledger` that stays in line for ever, saying who it is and what it was given. */
function waitingLedger(directory: string): string {
  const seen = join(directory, "seen.json");
  writeFileSync(join(directory, "task-ledger"), `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }));
setInterval(() => {}, 1000);
`);
  chmodSync(join(directory, "task-ledger"), 0o755);
  return seen;
}

const STARTED = "Sat Dec 26 04:14:40 2026";

/** A `ps` that answers the look at the caller as the test says, and is the real one for everything else. */
function standInPs(directory: string) {
  const answer = join(directory, "ps-answer");
  const log = join(directory, "ps-log");
  const say = (mode: string): void => {
    writeFileSync(`${answer}.next`, mode);
    renameSync(`${answer}.next`, answer);
  };
  say("real");
  writeFileSync(join(directory, "ps"), `#!/bin/sh
case "$*" in *stat=,lstart=*) ;; *) exec /bin/ps "$@" ;; esac
mode=$(cat "${answer}")
echo "$mode" >> "${log}"
case "$mode" in
  real) exec /bin/ps "$@" ;;
  alive) echo "S ${STARTED}" ;;
  moved) echo "S Sat Dec 26 04:14:42 2026" ;;
  other) echo "S Sat Dec 26 04:15:40 2026" ;;
  zombie) echo "Z ${STARTED}" ;;
  refused) echo "ps: cannot read" >&2; exit 1 ;;
  broken) exit 2 ;;
esac
`);
  chmodSync(join(directory, "ps"), 0o755);
  const count = (mode: string): number => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line === mode).length : 0;
  return { say, count };
}

/** A push waiting in line whose looks at its caller are answered by the stand-in `ps`. */
async function watchedPush(context: TestContext, first: string) {
  const directory = folder(context);
  const seen = waitingLedger(directory);
  const ps = standInPs(directory);
  ps.say(first);
  const driver = `
    import { runLedgerWorkload } from ${JSON.stringify(new URL("../src/ledger-workload.mts", import.meta.url).href)};
    await runLedgerWorkload("gate", "pre-push", process.execPath, ["-e", ""], process.cwd());
  `;
  const push = spawn(process.execPath, ["--input-type=module", "-e", driver], {
    env: { ...process.env, CAIRN_PUSH_CALLER: String(process.pid), PATH: [directory, dirname(process.execPath), process.env.PATH].join(delimiter) },
    stdio: "ignore", windowsHide: true,
  });
  context.after(() => push.kill("SIGKILL"));
  await eventually(context, () => existsSync(seen) && readFileSync(seen, "utf8").endsWith("}"));
  const { pid } = JSON.parse(readFileSync(seen, "utf8")) as { pid: number };
  context.after(() => { if (alive(pid)) process.kill(pid, "SIGKILL"); });
  /** Answers two looks with `mode`, so the first has been acted on. */
  const answered = async (mode: string): Promise<void> => {
    ps.say(mode);
    const before = ps.count(mode);
    await eventually(context, () => ps.count(mode) >= before + 2 || !alive(pid));
  };
  return { answered, waits: () => alive(pid), ended: () => eventually(context, () => !alive(pid)) };
}

void test("a push whose first look at git fails still leaves the line once git is gone", posixOnly, async (context) => {
  const push = await watchedPush(context, "broken");
  await push.answered("broken");
  await push.answered("alive");
  assert.equal(push.waits(), true);
  await push.answered("zombie");
  await push.ended();
});

void test("only a silent status 1, a zombie or another start time counts as a dead git", posixOnly, async (context) => {
  const push = await watchedPush(context, "alive");
  for (const mode of ["alive", "refused", "broken", "moved"]) {
    await push.answered(mode);
    assert.equal(push.waits(), true, mode);
  }
  await push.answered("other");
  await push.ended();
});

void test("when the git that runs the hook is killed, the hook leaves the line", posixOnly, async (context) => {
  const directory = folder(context);
  const seen = waitingLedger(directory);
  const looks = standInPs(directory);
  writeFileSync(join(directory, "pnpm"), `#!/usr/bin/env node
console.log(JSON.stringify({ packages: ["fixture"], tasks: [{ package: "fixture" }] }));
`);
  chmodSync(join(directory, "pnpm"), 0o755);
  const hook = fileURLToPath(new URL("../../../.githooks/pre-push", import.meta.url));
  // Stands in for git, the hook's parent; no input means no refs, so the gate runs.
  const git = spawn(process.execPath, ["-e",
    "require('node:child_process').spawn(process.argv[1], { stdio: ['ignore', 'ignore', 'ignore'] }); setInterval(() => {}, 1000)", hook], {
    cwd: new URL("../../../", import.meta.url),
    env: { ...process.env, PATH: [directory, dirname(process.execPath), process.env.PATH].join(delimiter), TURBO_CACHE_DIR: directory },
    stdio: "ignore", windowsHide: true,
  });
  context.after(() => git.kill("SIGKILL"));
  await eventually(context, () => existsSync(seen) && readFileSync(seen, "utf8").endsWith("}"));
  const { pid, argv } = JSON.parse(readFileSync(seen, "utf8")) as { pid: number; argv: string[] };
  context.after(() => { if (alive(pid)) process.kill(pid, "SIGKILL"); });
  await eventually(context, () => looks.count("real") >= 3);
  assert.equal(alive(pid), true);
  git.kill("SIGKILL");
  await eventually(context, () => !alive(pid));
  assert.equal(existsSync(dirname(argv[argv.indexOf("--started") + 1]!)), false);
});

void test("the push check finds task-ledger in the user's local bin when PATH does not have it", posixOnly, (context) => {
  const home = folder(context);
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "task-ledger"), "#!/bin/sh\nexit 23\n");
  chmodSync(join(bin, "task-ledger"), 0o755);
  const driver = `
    import { runLedgerWorkload } from ${JSON.stringify(new URL("../src/ledger-workload.mts", import.meta.url).href)};
    process.exitCode = (await runLedgerWorkload("gate", "pre-push", process.execPath, ["-e", ""], process.cwd())).exitCode;
  `;
  const result = node(["--input-type=module", "-e", driver], { PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), HOME: home });
  assert.equal(result.status, 23, result.stderr);
});

void test("the supervisor's ceiling waits for the start mark", posixOnly, async (context) => {
  const directory = folder(context);
  const mark = join(directory, "started");
  // Steps the supervisor's clock on request and reports which process groups it signalled.
  const clock = join(directory, "clock.mjs");
  writeFileSync(clock, `
    import { mock } from "node:test";
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const signals = [];
    const kill = process.kill.bind(process);
    process.kill = (pid, signal) => { if (pid < 0 && signal !== 0) signals.push(signal); return kill(pid, signal); };
    process.on("message", (milliseconds) => {
      mock.timers.tick(milliseconds);
      setImmediate(() => process.send(signals));
    });
  `);
  const request = JSON.stringify({ workload: [process.execPath, "-e", "setInterval(() => {}, 1000)"], kind: "gate", cwd: directory, startMark: mark });
  const supervisor = spawn(process.execPath, ["--import", clock, workloadFile, request], {
    stdio: ["pipe", "ignore", "ignore", "pipe", "ipc"], windowsHide: true,
  });
  context.after(() => supervisor.kill("SIGKILL"));
  let result = "";
  (supervisor.stdio[3] as Readable).setEncoding("utf8").on("data", (chunk: string) => { result += chunk; });
  const closed = new Promise((done) => supervisor.once("close", done));
  // The supervisor can end between two steps, so a step also ends with it.
  const step = (milliseconds: number) => Promise.race([closed, new Promise<unknown>((done) => {
    supervisor.once("message", done);
    supervisor.send(milliseconds, () => undefined);
  })]);
  const day = 24 * 60 * 60 * 1_000;
  assert.deepEqual(await step(day), []);
  writeFileSync(mark, "");
  // One step to see the mark, then past the ceiling and the grace after it.
  await step(1_000);
  while (result === "" && supervisor.exitCode === null) {
    context.signal.throwIfAborted();
    await step(day);
  }
  supervisor.kill("SIGKILL");
  await closed;
  assert.equal((JSON.parse(result) as { terminal: string }).terminal, "timedOut");
});
