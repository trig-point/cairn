import assert from "node:assert/strict";
import fs, { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { museMachineConfigRefusal, museVersionText, prepareCli, qualifyCli, readMuseContributorMode, reviewCodexStore, reviewMachinePolicy, SeatUnavailable } from "../src/seat-cli-profile.ts";
import { approachLauncher, approachSeats, launchApproachSeat } from "../src/approach-seat.ts";
import { launchSignedInReviewSeat, reviewSeatScratchRoot } from "../src/seat-signed-in.ts";
import { reviewLauncherFingerprint } from "../src/review-launcher.ts";
import type { SeatProcessGate } from "../src/seat-cli-process.ts";
import { readReviewCredentials } from "../src/review-credentials.ts";
import { removeScratch } from "../../../test-support/remove-scratch.mts";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";

void test("Windows credential readings leave Muse policy unknown and keep the CLI roster supported", () => {
  const rows = readReviewCredentials("fixture", "win32", 100, { home: "fixture" });
  assert.deepEqual(Object.fromEntries(rows.map(({ seat, platform, policy }) => [seat, [platform, policy]])), {
    "codex-gpt-6.2-sol": ["supported", "unknown"],
    sonnet: ["supported", "unknown"],
    conventions: ["supported", "unknown"],
    "musewonder-1.0": ["supported", "unknown"],
  });
});

function codexProfileFixture(context: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-profile-fixture-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home"), scratch = join(home, "scratch"), workspace = join(scratch, "workspace");
  const repo = join(root, "checkout"), codex = join(home, ".codex");
  for (const directory of [workspace, repo, codex]) mkdirSync(directory, { recursive: true });
  const auth = join(codex, "auth.json"), lock = join(codex, "auth.lock");
  writeFileSync(auth, "fake authentication");
  writeFileSync(lock, "");
  return { home, scratch, workspace, repo, codex, auth, lock };
}

void test("Windows Codex profile links the live auth and lock outside the checkout", {
  skip: process.platform !== "win32" || fileSymlinkSkip,
}, context => {
  const { home, scratch, workspace, repo, codex, auth, lock } = codexProfileFixture(context);
  const store = reviewCodexStore(home, codex);
  assert.equal(store?.path, auth);
  const profile = prepareCli("codex", process.execPath, "", repo, home, scratch, workspace);
  const config = join(scratch, "codex");
  assert.deepEqual(profile.codexStore, store);
  assert.equal(readlinkSync(join(config, "auth.json")), auth);
  assert.equal(readlinkSync(join(config, "auth.lock")), lock);
  assert.equal(profile.env.TEMP, scratch);
  assert.equal(profile.env.USERPROFILE, join(scratch, "home"));
  assert.equal(reviewMachinePolicy("muse", home), "unknown");
});

void test("Windows Codex reports missing file symlink permission", { skip: process.platform !== "win32" }, context => {
  const { home, scratch, workspace, repo } = codexProfileFixture(context);
  const denied = context.mock.method(fs, "symlinkSync", () => { throw Object.assign(new Error("Permission denied"), { code: "EPERM" }); });
  syncBuiltinESMExports();
  try {
    assert.throws(() => prepareCli("codex", process.execPath, "", repo, home, scratch, workspace),
      { name: "Error", message: "Codex login requires Windows file symlink permission", axis: "login" });
  } finally {
    denied.mock.restore();
    syncBuiltinESMExports();
  }
});

void test("Windows admitted sign-out refuses the seat without rejecting the preparation gate", {
  skip: process.platform !== "win32",
}, async context => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-signed-out-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const command = join(root, "codex.js");
  writeFileSync(command, `
    if (process.argv.includes("--version")) console.log("codex-cli 0.169.1");
    else { console.log("Not logged in"); process.exitCode = 1; }
  `);
  const panel = new AbortController();
  const pids: Array<number | undefined> = [];
  const start: SeatProcessGate = action => Promise.resolve(action(pid => pids.push(pid))).catch(error => {
    panel.abort(error);
    throw error;
  });
  const deadline = Date.now() + 15_000;
  const gate = Object.assign(start, { windowsPreparation: { deadline, unverifiedDrain: () => assert.fail("Job did not drain") } });
  const login: string[] = [];
  const profile = { binary: "codex" as const, command, cwd: root, env: process.env, scratch: root, toolSurface: [],
    review: () => assert.fail("Qualification launched a review") };
  await assert.rejects(qualifyCli(profile, "fixture", deadline, panel.signal, gate, undefined, undefined, reading => login.push(reading.login)), SeatUnavailable);
  assert.deepEqual(login, ["unknown", "unqualified"]);
  assert.equal(panel.signal.aborted, false);
  assert.equal(pids.length, 2);
  assert.ok(pids.every(pid => pid && pid !== process.pid));
});

/** The shape `muse config status --json` printed on native Windows with no machine source present. */
function museConfigReport(change: (sources: Array<Record<string, string>>) => void = () => {}, schema = 1) {
  const sources = ["system_file", "windows_machine_policy"].flatMap(kind =>
    ["defaults", "policy"].map(plane => ({ plane, source_class: kind, state: "absent" })));
  change(sources);
  return JSON.stringify({ schema_version: schema, generation: "sha256:609defc2d94b40e3d6e41472981b4cc5223800127c407707853f82615165c70d",
    pinned_at: "runtime_open", sources }, null, 2);
}

void test("Muse machine configuration is accepted only when every known source is absent", () => {
  assert.equal(museMachineConfigRefusal(museConfigReport()), undefined);
  const refusals: ReadonlyArray<readonly [string, string]> = [
    [museConfigReport(sources => { sources[3]!.state = "loaded"; }), "policy windows_machine_policy is loaded"],
    [museConfigReport(sources => { sources.push({ plane: "policy", source_class: "cloud", state: "absent" }); }), "unexpected source policy cloud is absent"],
    [museConfigReport(sources => { sources[1] = { ...sources[0]! }; }), "unexpected source defaults system_file is absent"],
    [museConfigReport(sources => { sources.pop(); }), "policy windows_machine_policy is not reported"],
    [museConfigReport(() => {}, 2), "unreadable output"],
    ["null", "unreadable output"],
    [museConfigReport(sources => { Object.assign(sources[0]!, { plane: ["defaults"] }); }), "unreadable output"],
    ["not a report", "unreadable output (SyntaxError)"],
  ];
  for (const [report, refusal] of refusals) assert.equal(museMachineConfigRefusal(report), refusal);
});

void test("the expected Muse version text drops .exe only for a Windows build", () => {
  assert.equal(museVersionText("muse-bin-1.5.4-R11531.1.exe", "win32"), "Muse Code 1.5.4 (1.5.4-R11531.1)");
  assert.equal(museVersionText("muse-bin-1.5.4-R11531.1.exe", "darwin"), "Muse Code 1.5.4 (1.5.4-R11531.1.exe)");
});

function museFixture(context: TestContext, remove: (root: string) => unknown = root => rmSync(root, { recursive: true, force: true })) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-muse-windows-")));
  context.after(() => remove(root));
  const home = join(root, "home"), scratch = join(home, "scratch"), workspace = join(scratch, "workspace");
  const repo = join(root, "checkout"), config = join(home, ".config", "muse");
  for (const directory of [workspace, repo, config]) mkdirSync(directory, { recursive: true });
  context.mock.property(process, "env", { ...process.env, XDG_CONFIG_HOME: undefined, MUSE_AUTH_PATH: undefined });
  return { root, home, scratch, workspace, repo, config };
}

const windowsOnly = { skip: process.platform !== "win32" };

void test("Windows Muse stages only a singly linked login from an unlinked folder", windowsOnly, context => {
  const { root, home, scratch, workspace, repo, config } = museFixture(context);
  let allowed = 0;
  const prepare = () => {
    rmSync(join(scratch, "config"), { recursive: true, force: true });
    return prepareCli("muse", process.execPath, "", repo, home, scratch, workspace, false, undefined, [], false, () => { allowed++; });
  };
  const signedOut = prepare();
  assert.equal(existsSync(signedOut.env.MUSE_AUTH_PATH!), false);
  assert.equal(signedOut.env.USERPROFILE, join(scratch, "home"));
  assert.equal(allowed, 0, "no machine source has been read yet");
  const auth = join(config, "auth.json"), login = '{"providers":{"meta":{"mechanism":"oauth"}}}';
  const settings = join(config, "settings.json");
  writeFileSync(auth, login);
  writeFileSync(settings, '{"contributor_mode_enabled":true}');
  assert.equal(readFileSync(prepare().env.MUSE_AUTH_PATH!, "utf8"), login);
  assert.equal(readMuseContributorMode(repo, home), true);
  linkSync(auth, join(root, "auth-copy.json"));
  linkSync(settings, join(root, "settings-copy.json"));
  assert.throws(prepare, /Muse auth path is unqualified/u);
  assert.equal(readMuseContributorMode(repo, home), false);
  rmSync(join(root, "auth-copy.json"));
  rmSync(join(root, "settings-copy.json"));
  const linked = join(root, "linked");
  symlinkSync(config, linked, "junction");
  process.env.MUSE_AUTH_PATH = join(linked, "auth.json");
  assert.throws(prepare, /Muse auth path is unqualified/u);
});

/** A copy of node.exe under a Muse build name, so the real Windows job launcher runs it. */
function museProbe(context: TestContext) {
  const { scratch, workspace } = museFixture(context, removeScratch);
  const command = join(scratch, "muse-bin-1.6.0-R2.1.exe");
  copyFileSync(process.execPath, command);
  const pids: Array<number | undefined> = [];
  const deadline = Date.now() + 15_000;
  const qualify = (gate: SeatProcessGate) => qualifyCli({ binary: "muse" as const, command, cwd: workspace, env: process.env, scratch,
    toolSurface: [], review: () => assert.fail("Qualification launched a review") }, "muse-wonder-1.0", deadline,
  new AbortController().signal, gate);
  return { workspace, pids, qualify };
}

void test("Windows Muse version probe runs in an admitted job", windowsOnly, async context => {
  const { pids, qualify } = museProbe(context);
  const gate: SeatProcessGate = action => Promise.resolve(action(pid => pids.push(pid)));
  await assert.rejects(qualify(gate), { message: "Muse version could not be verified" });
  assert.equal(pids.length, 1);
  assert.ok(pids[0] && pids[0] !== process.pid);
});

void test("Windows Muse runs only after its own machine report shows every source absent", windowsOnly, async context => {
  const { workspace, pids, qualify } = museProbe(context);
  writeFileSync(join(workspace, "config.js"), 'process.stdout.write(require("node:fs").readFileSync("report.json", "utf8"));');
  const afterVersion = () => {
    let calls = 0;
    // The copied node.exe cannot print a Muse version, so that probe is answered and only the report probe launches.
    return ((action: (record: (pid: number | undefined) => void) => unknown) => Promise.resolve(calls++ === 0
      ? { outcome: { status: "reviewed", text: "", usage: null }, canRemoveScratch: true, timedOut: false }
      : action(pid => pids.push(pid)))) as SeatProcessGate;
  };
  writeFileSync(join(workspace, "report.json"), museConfigReport(sources => { sources[0]!.state = "loaded"; }));
  await assert.rejects(qualify(afterVersion()),
    { axis: "policy", message: "CLI startup configuration is unqualified: defaults system_file is loaded" });
  writeFileSync(join(workspace, "report.json"), museConfigReport());
  await qualify(afterVersion());
  assert.equal(pids.length, 2);
  assert.ok(pids.every(pid => pid && pid !== process.pid));
});

void test("a failed admission of the Muse configuration probe names that probe", windowsOnly, async context => {
  const { qualify } = museProbe(context);
  let calls = 0;
  const gate = (() => calls++ === 0
    ? Promise.resolve({ outcome: { status: "reviewed", text: "", usage: null }, canRemoveScratch: true, timedOut: false })
    : Promise.reject(new Error("Not admitted"))) as SeatProcessGate;
  await assert.rejects(qualify(gate), { message: "Muse config probe could not be admitted" });
});

void test("Windows Muse review seat needs admission and the approach seat is refused by name", windowsOnly, async () => {
  const review = await launchSignedInReviewSeat({ kind: "muse", repo: "fixture", head: "HEAD", baseRef: "main", prompt: "Review" });
  assert.deepEqual(review.outcome, { status: "unavailable", reason: "Windows CLI seats require review admission" });
  const gate: SeatProcessGate = () => assert.fail("Nothing launches");
  const approach = await launchApproachSeat({ seat: approachSeats.find(seat => seat.kind === "muse")!, round: "R1", prompt: "Review",
    signal: new AbortController().signal, processGate: gate, preparationGate: gate, unverifiedDrain: () => {}, launcher: null, cwd: "fixture", deadline: 0 });
  assert.deepEqual(approach, { exitCode: 3, reason: "Muse approach seats are unavailable on Windows" });
});

void test("a Windows Codex approach seat answers from programs run in admitted jobs and removes its folder", {
  skip: process.platform !== "win32" || fileSymlinkSkip,
}, async context => {
  const { home, repo, codex } = codexProfileFixture(context);
  // A round without a checkout may start above the scratch root.
  const cwd = join(home, ".local");
  // Admission makes this folder on a real machine.
  mkdirSync(join(home, ".local", "state", "cairn"), { recursive: true });
  const prior = [["USERPROFILE", process.env.USERPROFILE], ["CODEX_HOME", process.env.CODEX_HOME]] as const;
  context.after(() => {
    for (const [name, value] of prior) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  Object.assign(process.env, { USERPROFILE: home, CODEX_HOME: codex });
  const command = join(repo, "..", "codex.js");
  writeFileSync(command, `
    const args = process.argv.slice(2);
    if (args[0] === "--version") console.log("codex-cli 0.172.0");
    else if (args.includes("login")) console.log("Logged in using ChatGPT");
    else if (args[0] === "debug") console.log(JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }] }));
    else process.stdin.resume().on("end", () => {
      require("node:fs").writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ review: "APPROVE" }));
      console.log(JSON.stringify({ type: "turn.completed" }));
    });
  `);
  const deadline = Date.now() + 15_000;
  const gate: SeatProcessGate = action => Promise.resolve(action(() => {}));
  const preparing: SeatProcessGate = action => Promise.resolve(action(() => {}));
  const preparationGate = Object.assign(preparing,
    { windowsPreparation: { deadline, unverifiedDrain: () => assert.fail("Job did not drain") } });
  const result = await launchApproachSeat({ seat: approachSeats.find(seat => seat.id === "codex")!, round: "R1", prompt: "Review",
    signal: context.signal, processGate: gate, preparationGate, unverifiedDrain: () => assert.fail("Job did not drain"), deadline,
    cwd, launcher: { path: command, digest: reviewLauncherFingerprint(command), resolvedPath: process.env.PATH } });
  assert.deepEqual([result.exitCode, result.text], [0, "APPROVE"], result.reason);
  assert.deepEqual(readdirSync(reviewSeatScratchRoot()), []);
});

void test("a Windows approach launcher is the program behind an npm shim", { skip: process.platform !== "win32" }, async context => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-npm-layout-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "npm"), repo = join(root, "checkout"), modules = join(bin, "node_modules");
  const codex = join(modules, "@openai", "codex", "bin", "codex.js");
  const claude = join(modules, "@anthropic-ai", "claude-code", "bin", "claude.exe");
  const native = join(modules, "@openai", "codex", "vendor",
    process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc", "bin", "codex.exe");
  for (const file of [codex, claude, native, join(repo, "plan.md")]) {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "fixture");
  }
  writeFileSync(join(bin, "codex.cmd"), '"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  writeFileSync(join(bin, "claude.cmd"), '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n');
  const paths = [];
  for (const id of ["codex", "claude-opus"]) {
    const found = await approachLauncher(approachSeats.find(seat => seat.id === id)!, repo, [], { ...process.env, PATH: bin });
    paths.push(found?.path);
  }
  assert.deepEqual(paths, [codex, claude]);
});

void test("a Claude approach reviewer with a repository view keeps the machine's own login folder", context => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-claude-seat-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  // A home with no settings folder: Windows looks no higher than the home, other systems look above it too.
  const home = join(root, "home"), scratch = join(home, "scratch"), workspace = join(scratch, "workspace"), repo = join(root, "checkout");
  for (const directory of [workspace, repo]) mkdirSync(directory, { recursive: true });
  const configured = process.env.CLAUDE_CONFIG_DIR;
  context.after(() => { if (configured !== undefined) process.env.CLAUDE_CONFIG_DIR = configured; });
  delete process.env.CLAUDE_CONFIG_DIR;
  const profile = prepareCli("claude", process.execPath, "", repo, home, scratch, workspace, true, join(scratch, "view"));
  assert.equal(profile.env.CLAUDE_CONFIG_DIR, undefined);
});
