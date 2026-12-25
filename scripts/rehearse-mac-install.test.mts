import assert from "node:assert/strict";
import { GITHUB_WEB_ORIGIN } from "../packages/contract/src/config-values.ts";
import { test } from "node:test";

import {
  CLEAN_COMMAND, DEFAULT_BASE, guardedTart, isRehearsalName, main, parseInventory, pickBase, RefusedNameError, TartMissingError,
  type CaptureResult, type RehearsalDeps, type RehearsalSignal, type TartRow,
} from "./rehearse-mac-install.mts";

// Row shape from cirruslabs/tart Sources/tart/Commands/List.swift (VMInfo; Source "local" or "OCI").
const FLEET_ROWS: TartRow[] = [
  { Source: "local", Name: "cairn-member-base", Running: false },
  { Source: "local", Name: "cairn-member-run-1-1", Running: true },
  { Source: "local", Name: "m1-cairn-replica", Running: true },
];
const SEQUOIA = { Source: "OCI", Name: DEFAULT_BASE, Running: false };
const STAMP = new Date("2026-12-18T12:00:00Z");
const VM = "cairn-rehearsal-20261218-120000-ab12";

type FakeTart = { rows: TartRow[]; calls: string[][]; log: string[]; deps: RehearsalDeps; lines: string[]; signal(name: RehearsalSignal): void; started: Promise<void> };
type FakeOverrides = {
  failDelete?: boolean | string; failClone?: boolean; cloneStderr?: string; cloneLeavesNothing?: boolean; failListAfterClone?: boolean;
  listText?: string; missing?: boolean; platform?: string;
};

/** In-memory Tart: `run` stays open until `stop` is called on that VM, and `delete` refuses a running VM, as in real `tart`. */
function fakeTart(rows: TartRow[], overrides: FakeOverrides = {}): FakeTart {
  const calls: string[][] = [];
  const lines: string[] = [];
  const log: string[] = [];
  let cloned = false;
  const running = new Map<string, (code: number) => void>();
  let handler: ((signal: RehearsalSignal) => void) | undefined;
  let markStarted: () => void = () => undefined;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const ok = (stdout = ""): CaptureResult => ({ code: 0, stdout, stderr: "" });
  const fake: FakeTart = {
    rows, calls, log, lines, started,
    signal: name => handler?.(name),
    deps: {
      platform: overrides.platform ?? "darwin",
      now: () => STAMP,
      randomSuffix: () => "ab12",
      print: line => { lines.push(line); log.push(`print ${line}`); },
      onSignal: next => { handler = next; return () => { handler = undefined; }; },
      tart: {
        capture: args => Promise.resolve().then(() => {
          calls.push(args);
          log.push(`capture ${args.join(" ")}`);
          if (overrides.missing === true) throw new TartMissingError("missing");
          const [verb, first, second] = args;
          if (verb === "list" && cloned && overrides.failListAfterClone === true) return { code: 1, stdout: "", stderr: "lock busy" };
          if (verb === "list") return ok(overrides.listText ?? JSON.stringify(fake.rows));
          if (verb === "clone") {
            cloned = true;
            if (overrides.cloneLeavesNothing !== true) fake.rows.push({ Source: "local", Name: second ?? "", Running: false });
            return overrides.failClone === true ? { code: 1, stdout: "", stderr: overrides.cloneStderr ?? "disk full\nmore" } : ok();
          }
          const row = fake.rows.find(entry => entry.Name === first);
          if (verb === "stop" && row !== undefined) {
            row.Running = false;
            running.get(row.Name)?.(0);
          }
          if (verb === "delete") {
            if (overrides.failDelete === true || overrides.failDelete === first) return { code: 1, stdout: "", stderr: "busy" };
            if (row?.Running === true) return { code: 1, stdout: "", stderr: "VMIsRunning" };
            fake.rows = fake.rows.filter(entry => entry.Name !== first);
          }
          return ok();
        }),
        attach: async args => {
          calls.push(args);
          log.push(`attach ${args.join(" ")}`);
          const [verb, name] = args;
          if (verb === "pull") {
            fake.rows.push({ Source: "OCI", Name: name ?? "", Running: false });
            return 0;
          }
          const row = fake.rows.find(entry => entry.Name === name);
          if (row !== undefined) row.Running = true;
          return new Promise<number>(resolve => { running.set(name ?? "", resolve); markStarted(); });
        },
      },
    },
  };
  return fake;
}

/** Runs the command and stops the VM externally once it is running, simulating a closed window. */
async function runToCompletion(fake: FakeTart, argv: string[]): Promise<number> {
  const result = main(argv, fake.deps);
  void fake.started.then(() => fake.deps.tart.capture(["stop", VM]));
  return result;
}

const mutating = (calls: string[][]): string[][] => calls.filter(args => args[0] === "stop" || args[0] === "delete");

void test("the guard accepts only the exact name shape the script creates", () => {
  assert.equal(isRehearsalName(VM), true);
  for (const name of ["cairn-member-base", "cairn-member-run", "m1-cairn-replica", "cairn-rehearsal", "cairn-rehearsal-",
    "xcairn-rehearsal-20261218-120000", "cairn-rehearsal-20261218-120000/../x", `${VM} `, `${VM}\n`, "cairn-rehearsal-20261218-120000",
    DEFAULT_BASE, "", 7]) assert.equal(isRehearsalName(name), false, JSON.stringify(name));
});

void test("guarded stop and delete refuse protected and look-alike names without calling tart", async () => {
  const fake = fakeTart([...FLEET_ROWS]);
  for (const name of ["cairn-member-base", "cairn-member-run", "m1-cairn-replica", "cairn-rehearsal", "cairn-rehearsal-",
    "xcairn-rehearsal-20261218-120000", "cairn-rehearsal-20261218-120000/../x", `${VM} `, DEFAULT_BASE]) {
    for (const verb of ["stop", "delete"] as const) await assert.rejects(guardedTart(fake.deps.tart, verb, name), RefusedNameError);
  }
  assert.deepEqual(fake.calls, []);
  await guardedTart(fake.deps.tart, "delete", VM);
  assert.deepEqual(fake.calls, [["delete", VM]]);
});

void test("tart list output that is not an array of named rows is an error, never an empty list", () => {
  for (const text of ["not json", "{}", '[{"Source":"local","Running":false}]', '[{"Name":3,"Source":"local","Running":false}]', '[{"Name":"a","Source":"local"}]']) {
    assert.throws(() => parseInventory(text), /Could not read tart list output/u, text);
  }
  assert.deepEqual(parseInventory("[]"), []);
});

void test("an unreadable inventory makes clean exit non-zero without stopping or deleting", async () => {
  const fake = fakeTart([...FLEET_ROWS], { listText: "garbage" });
  assert.equal(await main(["clean"], fake.deps), 1);
  assert.deepEqual(mutating(fake.calls), []);
  assert.deepEqual(fake.lines, ["Could not read tart list output"]);
});

void test("the base pick prefers cached Sequoia, falls back deterministically, and never picks a local VM", () => {
  const sonoma = { Source: "OCI", Name: DEFAULT_BASE.replace("sequoia-base", "sonoma-vanilla"), Running: false };
  const tahoe = { Source: "OCI", Name: DEFAULT_BASE.replace("sequoia", "tahoe"), Running: false };
  assert.equal(pickBase([...FLEET_ROWS, tahoe, SEQUOIA, sonoma]), DEFAULT_BASE);
  assert.equal(pickBase([tahoe, sonoma]), sonoma.Name);
  assert.equal(pickBase([...FLEET_ROWS, { Source: "local", Name: DEFAULT_BASE, Running: false },
    { Source: "OCI", Name: DEFAULT_BASE.replace("cirruslabs", "other"), Running: false }]), undefined);
});

void test("with a cached base the run clones it, prints the installer URL first, opens the GUI and deletes the VM after", async () => {
  const fake = fakeTart([...FLEET_ROWS, SEQUOIA]);
  assert.equal(await runToCompletion(fake, []), 0);
  const runIndex = fake.calls.findIndex(args => args[0] === "run");
  assert.deepEqual(fake.calls[runIndex], ["run", VM]);
  assert.ok(fake.calls.some(args => args.join(" ") === `clone ${DEFAULT_BASE} ${VM}`));
  const installerIndex = fake.log.indexOf(`print Installer: ${GITHUB_WEB_ORIGIN}/trig-point/cairn/releases/latest`);
  assert.ok(installerIndex >= 0 && installerIndex < fake.log.indexOf(`attach run ${VM}`));
  assert.deepEqual(mutating(fake.calls.slice(runIndex + 1)).at(-1), ["delete", VM]);
  assert.deepEqual(fake.rows, [...FLEET_ROWS, SEQUOIA]);
  assert.equal(fake.lines.at(-1), `Deleted ${VM}`);
});

void test("an explicit base is cloned as given without reading the cache for a pick", async () => {
  const fake = fakeTart([...FLEET_ROWS, SEQUOIA]);
  assert.equal(await runToCompletion(fake, ["--base", "my-own-image"]), 0);
  assert.deepEqual(fake.calls.filter(args => args[0] === "clone"), [["clone", "my-own-image", VM]]);
  assert.deepEqual(fake.rows, [...FLEET_ROWS, SEQUOIA]);
});

void test("with no cached base and no --pull it names --pull and --base and touches nothing", async () => {
  const fake = fakeTart([...FLEET_ROWS]);
  assert.equal(await main([], fake.deps), 1);
  assert.deepEqual(fake.lines, ["No cached macOS base image; rerun with --pull or --base <image>"]);
  assert.deepEqual(fake.calls.map(args => args[0]), ["--version", "list"]);
});

void test("--pull pulls the Sequoia base with visible progress and then clones it", async () => {
  const fake = fakeTart([...FLEET_ROWS]);
  assert.equal(await runToCompletion(fake, ["--pull"]), 0);
  assert.deepEqual(fake.calls[1], ["pull", DEFAULT_BASE]);
  assert.ok(fake.log.includes(`attach pull ${DEFAULT_BASE}`));
  assert.ok(fake.calls.some(args => args.join(" ") === `clone ${DEFAULT_BASE} ${VM}`));
});

void test("--vnc and --vnc-experimental reach tart run, and both together is a usage error", async () => {
  for (const flag of ["--vnc", "--vnc-experimental"]) {
    const fake = fakeTart([...FLEET_ROWS, SEQUOIA]);
    assert.equal(await runToCompletion(fake, [flag]), 0);
    assert.deepEqual(fake.calls.find(args => args[0] === "run"), ["run", VM, flag]);
  }
  for (const argv of [["--vnc", "--vnc-experimental"], ["--bogus"], ["clean", "--keep"], ["extra"], ["--base"], ["--base", "--pull"]]) {
    const fake = fakeTart([...FLEET_ROWS, SEQUOIA]);
    assert.equal(await main(argv, fake.deps), 2, argv.join(" "));
    assert.equal(fake.lines.length, 1);
    assert.match(fake.lines[0] ?? "", /^Usage: /u);
    assert.deepEqual(fake.calls, []);
  }
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  void test(`${signal} during the run stops and deletes the rehearsal VM and leaves every other VM alone`, async () => {
    const fake = fakeTart([...FLEET_ROWS, SEQUOIA]);
    const result = main(["--vnc-experimental"], fake.deps);
    await fake.started;
    fake.signal(signal);
    assert.equal(await result, signal === "SIGINT" ? 130 : 143);
    assert.deepEqual(mutating(fake.calls), [["stop", VM], ["delete", VM]]);
    assert.deepEqual(fake.rows, [...FLEET_ROWS, SEQUOIA]);
  });
}

void test("a signal during the clone skips the run and still deletes the clone", async () => {
  const fake = fakeTart([...FLEET_ROWS, SEQUOIA]);
  const clone = fake.deps.tart.capture;
  fake.deps.tart.capture = async args => {
    if (args[0] === "clone") fake.signal("SIGINT");
    return clone(args);
  };
  assert.equal(await main([], fake.deps), 130);
  assert.equal(fake.calls.some(args => args[0] === "run"), false);
  assert.deepEqual(fake.rows, [...FLEET_ROWS, SEQUOIA]);
});

void test("--keep skips cleanup and prints the VM name and the clean command", async () => {
  const fake = fakeTart([...FLEET_ROWS, SEQUOIA]);
  assert.equal(await runToCompletion(fake, ["--keep"]), 0);
  assert.deepEqual(mutating(fake.calls), [["stop", VM]]);
  assert.ok(fake.rows.some(row => row.Name === VM));
  assert.deepEqual(fake.lines.slice(-2), [`Kept ${VM}`, `Remove it with: ${CLEAN_COMMAND}`]);
});

void test("a failed delete exits non-zero and prints the clean command", async () => {
  const fake = fakeTart([...FLEET_ROWS, SEQUOIA], { failDelete: true });
  assert.equal(await runToCompletion(fake, []), 1);
  assert.deepEqual(fake.lines.slice(-2), [`Could not delete ${VM}`, `Run: ${CLEAN_COMMAND}`]);
});

void test("a failed clone never runs the VM and deletes a partial clone", async () => {
  const fake = fakeTart([...FLEET_ROWS, SEQUOIA], { failClone: true });
  assert.equal(await main([], fake.deps), 1);
  assert.equal(fake.calls.some(args => args[0] === "run"), false);
  assert.ok(fake.lines.includes("Clone failed: disk full"));
  assert.deepEqual(mutating(fake.calls), [["delete", VM]]);
  assert.deepEqual(fake.rows, [...FLEET_ROWS, SEQUOIA]);
});

void test("a clone that fails after a SIGINT exits 130 and prints no Clone failed line", async () => {
  const fake = fakeTart([...FLEET_ROWS, SEQUOIA], { failClone: true, cloneStderr: "" });
  const capture = fake.deps.tart.capture;
  fake.deps.tart.capture = async args => {
    if (args[0] === "clone") fake.signal("SIGINT");
    return capture(args);
  };
  assert.equal(await main([], fake.deps), 130);
  assert.equal(fake.lines.some(line => line.startsWith("Clone failed")), false);
  assert.deepEqual(fake.rows, [...FLEET_ROWS, SEQUOIA]);
});

void test("a failed clone with empty stderr prints Clone failed with no reason", async () => {
  const fake = fakeTart([...FLEET_ROWS, SEQUOIA], { failClone: true, cloneStderr: "" });
  assert.equal(await main([], fake.deps), 1);
  assert.ok(fake.lines.includes("Clone failed"));
});

void test("a failed clone that never created the VM prints no Deleted line", async () => {
  const fake = fakeTart([...FLEET_ROWS, SEQUOIA], { failClone: true, cloneLeavesNothing: true });
  assert.equal(await main([], fake.deps), 1);
  assert.equal(fake.lines.some(line => line.startsWith("Deleted")), false);
  assert.deepEqual(mutating(fake.calls), []);
});

void test("cleanup stops a VM that is still running before deleting it", async () => {
  const fake = fakeTart([...FLEET_ROWS, SEQUOIA]);
  fake.deps.tart.attach = args => {
    fake.calls.push(args);
    const row = fake.rows.find(entry => entry.Name === args[1]);
    if (row !== undefined) row.Running = true;
    return Promise.resolve(1);
  };
  assert.equal(await main([], fake.deps), 1);
  assert.deepEqual(mutating(fake.calls), [["stop", VM], ["delete", VM]]);
  assert.equal(fake.lines.at(-1), `Deleted ${VM}`);
  assert.deepEqual(fake.rows, [...FLEET_ROWS, SEQUOIA]);
});

void test("clean with one failing delete reports that VM and exits non-zero", async () => {
  const other = "cairn-rehearsal-20261217-090000-ffff";
  const fake = fakeTart([...FLEET_ROWS, { Source: "local", Name: VM, Running: false }, { Source: "local", Name: other, Running: false }], { failDelete: other });
  assert.equal(await main(["clean"], fake.deps), 1);
  assert.deepEqual(fake.lines, [`Could not delete ${other}`, "Removed 1 rehearsal VMs"]);
});

void test("a cleanup whose tart list fails reports the VM and the clean command and exits non-zero", async () => {
  const fake = fakeTart([...FLEET_ROWS, SEQUOIA], { failListAfterClone: true });
  assert.equal(await runToCompletion(fake, []), 1);
  assert.deepEqual(fake.lines.slice(-2), [`Could not delete ${VM}`, `Run: ${CLEAN_COMMAND}`]);
});

void test("an existing VM with the generated name is refused and left alone", async () => {
  const fake = fakeTart([...FLEET_ROWS, SEQUOIA, { Source: "local", Name: VM, Running: true }]);
  assert.equal(await main([], fake.deps), 1);
  assert.deepEqual(mutating(fake.calls), []);
  assert.equal(fake.calls.some(args => args[0] === "clone"), false);
});

void test("clean stops and deletes only local cairn-rehearsal VMs and reports the count", async () => {
  const other = "cairn-rehearsal-20261217-090000-ffff";
  const fake = fakeTart([...FLEET_ROWS, SEQUOIA, { Source: "local", Name: VM, Running: true }, { Source: "local", Name: other, Running: false },
    { Source: "OCI", Name: "cairn-rehearsal-20261217-090000-eeee", Running: false }, { Source: "local", Name: "cairn-rehearsal-old", Running: false }]);
  assert.equal(await main(["clean"], fake.deps), 0);
  assert.deepEqual(mutating(fake.calls), [["stop", VM], ["delete", VM], ["delete", other]]);
  assert.deepEqual(fake.lines, ["Removed 2 rehearsal VMs"]);
  const empty = fakeTart([...FLEET_ROWS]);
  assert.equal(await main(["clean"], empty.deps), 0);
  assert.deepEqual(empty.lines, ["Removed 0 rehearsal VMs"]);
  assert.deepEqual(mutating(empty.calls), []);
});

void test("off macOS it refuses in one line, and without tart it names the brew install", async () => {
  const linux = fakeTart([], { platform: "linux" });
  assert.equal(await main([], linux.deps), 1);
  assert.deepEqual(linux.lines, ["This command runs only on macOS"]);
  assert.deepEqual(linux.calls, []);
  const missing = fakeTart([], { missing: true });
  assert.equal(await main(["clean"], missing.deps), 1);
  assert.deepEqual(missing.lines, ["Install Tart: brew install cirruslabs/cli/tart"]);
});
