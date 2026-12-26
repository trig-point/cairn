import assert from "node:assert/strict";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:net";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { startWindowsScriptProcess } from "@cairn/host-service";
import { SteppedClock } from "./support/setup-clock.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { createSetupHandoffs, desktopPasteFiles, HumanStepRequired, readPastedValue, readWindowsPasteWindow, runTerminalProgram } from "../src/setup-handoffs.ts";
import { readHiddenPassword } from "../src/herdr-signing/password.ts";
import type { SetupCheck } from "../src/setup-runner.ts";
import { SetupCancelled, SetupStepFailed } from "../src/setup-types.ts";
import type { DashboardBrowser } from "../src/dashboard-browser.ts";

function recordingBrowser(opened: boolean, opens: string[]): DashboardBrowser {
  return { open: (url) => { opens.push(url); return Promise.resolve(opened); }, highlight: (text) => `[[${text}]]` };
}

function fixture() {
  const clock = new SteppedClock();
  const controller = new AbortController();
  const lines: string[] = [];
  return {
    clock,
    step: () => { clock.step(); },
    signal: controller.signal, controller, print: (line: string) => lines.push(line), lines,
    mode: "interactive" as const, isTTY: true,
  };
}
await test("CAI-3134 GUI opens the exact page through the shared opener and waits for verified completion", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const runtime = fixture();
  const checked = Promise.withResolvers<void>();
  let completed = false;
  let ready = false;
  const opens: string[] = [];
  const handoffs = createSetupHandoffs({ ...runtime, browser: recordingBrowser(true, opens), runProgram: () => assert.fail("a page must not launch a terminal program") });
  const pending = handoffs.human("Approve access.", (): Promise<SetupCheck> => { checked.resolve(); return Promise.resolve(ready ? { state: "done-and-ours" } : { state: "absent" }); }, "https://127.0.0.1/approve").then(() => { completed = true; });
  await checked.promise;
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  assert.equal(runtime.clock.callbacks.size, 1);
  assert.equal(completed, false);
  ready = true;
  runtime.step();
  await pending;
  assert.equal(completed, true);
  assert.deepEqual(opens, ["https://127.0.0.1/approve"]);
  assert.deepEqual(runtime.lines, ["Approve access.", "Opened in your browser: https://127.0.0.1/approve"]);
});
await test("CAI-3134 a page that does not open, or has no opener, prints its address alone and the step still waits", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const browser of [recordingBrowser(false, []), undefined]) {
    const runtime = fixture();
    const handoffs = createSetupHandoffs({ ...runtime, ...(browser === undefined ? {} : { browser }) });
    await handoffs.human("Add your domain to Cloudflare.", () => Promise.resolve({ state: "done-and-ours" }), "https://127.0.0.1/add");
    const address = browser === undefined ? "https://127.0.0.1/add" : "[[https://127.0.0.1/add]]";
    assert.deepEqual(runtime.lines, ["Add your domain to Cloudflare.", "Open in a browser:", address]);
  }
});
await test("GUI cancellation and failed observations stop polling", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const state of ["unknown", "conflicting", "cancel"] as const) {
    const runtime = fixture();
    const probed = Promise.withResolvers<void>();
    const handoffs = createSetupHandoffs(runtime);
    const pending = handoffs.human("Approve access.", (): Promise<SetupCheck> => { probed.resolve(); return Promise.resolve(state === "cancel" ? { state: "absent" } : { state, reason: "Cannot continue." }); });
    await probed.promise;
    if (state === "cancel") runtime.controller.abort();
    await assert.rejects(pending);
  }
});
await test("answers mode and missing TTY reject each human method before side effects", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const settings of [{ mode: "answers" as const }, { isTTY: false }]) {
    const runtime = fixture();
    const handoffs = createSetupHandoffs({ ...runtime, ...settings, runProgram: () => assert.fail("must not launch"), readSecret: () => assert.fail("must not prompt") });
    await assert.rejects(handoffs.human("Approve access.", () => assert.fail("must not poll"), "https://127.0.0.1"), (error: Error) => error instanceof HumanStepRequired && error.message === "Approve access." && error.page === "https://127.0.0.1/");
    await assert.rejects(handoffs.terminal("Sign in.", "never-start", []), HumanStepRequired);
    await assert.rejects(handoffs.secret("Token", () => assert.fail("must not consume")), HumanStepRequired);
    assert.deepEqual(runtime.lines, []);
  }
});
function pasteWindowChild() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => { child.emit("close", null, "SIGTERM"); },
  });
  return child;
}

await test("Windows paste exit zero returns the exact bytes", async () => {
  const child = pasteWindowChild();
  const pending = readWindowsPasteWindow("token", fixture().signal, { start: () => child });
  const expected = Buffer.from(" synthetic café ");
  const chunk = Buffer.from(expected);
  child.stdout.write(chunk);
  child.emit("close", 0);
  assert.deepEqual(await pending, expected);
  assert.deepEqual(chunk, Buffer.alloc(chunk.length));
});

await test("Windows paste window script keeps its exit codes, masked input and desktop check", async () => {
  const child = pasteWindowChild();
  let script = "";
  const pending = readWindowsPasteWindow("token", fixture().signal, { start: text => { script = text; return child; } });
  child.emit("close", 0);
  await pending;
  for (const part of ["[Environment]::UserInteractive", ".SessionId -eq 0) { exit 3 }", ".UseSystemPasswordChar = $true", "[Windows.Forms.DialogResult]::OK) { exit 2 }"])
    assert.ok(script.includes(part), part);
});

// Reports once the paste window of the named process holds the keyboard focus, which is after it was shown.
const PASTE_WINDOW_PROBE = `
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class PasteWindowProbe {
  delegate bool Visit(IntPtr window, IntPtr data);
  [StructLayout(LayoutKind.Sequential)]
  struct Gui { public int size, flags; public IntPtr active, focus, capture, menu, move, caret; public int left, top, right, bottom; }
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent, IntPtr window);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref Gui info);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  public static IntPtr Find(uint target) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate(IntPtr window, IntPtr data) {
      uint owner;
      GetWindowThreadProcessId(window, out owner);
      StringBuilder title = new StringBuilder(64);
      GetWindowText(window, title, title.Capacity);
      if (owner == target && title.ToString() == "Cairn setup") found = window;
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static bool HasFocus(IntPtr window) {
    uint owner;
    Gui info = new Gui();
    info.size = Marshal.SizeOf(typeof(Gui));
    return GetGUIThreadInfo(GetWindowThreadProcessId(window, out owner), ref info) && IsChild(window, info.focus);
  }
}
'@
[Console]::Out.WriteLine("session=$([Diagnostics.Process]::GetCurrentProcess().SessionId) interactive=$([Environment]::UserInteractive)")
$target = [uint32][Console]::In.ReadLine()
$seen = $false
while ($true) {
  $window = [PasteWindowProbe]::Find($target)
  if ($window -ne [IntPtr]::Zero) {
    $visible = [PasteWindowProbe]::IsWindowVisible($window)
    if (-not $seen) { $seen = $true; [Console]::Out.WriteLine("found visible=$visible") }
    if ([PasteWindowProbe]::HasFocus($window)) { break }
  }
  Start-Sleep -Milliseconds 50
}
$visible = [PasteWindowProbe]::IsWindowVisible($window)
[Console]::Out.WriteLine("focused visible=$visible foreground=$([PasteWindowProbe]::GetForegroundWindow() -eq $window)")
`;

await test("CAI-7163 the Windows paste window is visible when the production start runs its script", {
  skip: process.platform === "win32" ? false : "needs a Windows window manager",
  timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const probe = startWindowsScriptProcess(PASTE_WINDOW_PROBE);
  context.after(() => { probe.kill(); });
  let errors = "";
  probe.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString("utf8"); });
  const lines = createInterface({ input: probe.stdout })[Symbol.asyncIterator]();
  const nextLine = async (): Promise<string> => {
    const line = await lines.next();
    if (line.done === true) assert.fail(`window probe ended: ${errors}`);
    context.diagnostic(line.value);
    return line.value;
  };
  const desktop = await nextLine();
  // Without a desktop the script exits 3 before the form, so only that line is taken out there.
  const headless = desktop.startsWith("session=0 ") || desktop.endsWith("interactive=False");
  if (headless) context.diagnostic("no desktop here: checking the form part of the script without its desktop check");

  const controller = new AbortController();
  let child: ReturnType<typeof startWindowsScriptProcess> | undefined;
  const pending = readWindowsPasteWindow("token", controller.signal, { start: (script, options) => {
    const form = headless ? script.replace(/^if \(-not \[Environment\]::UserInteractive.*$/mu, "") : script;
    assert.equal(form !== script, headless, "desktop check line");
    child = startWindowsScriptProcess(form, options);
    return child;
  } });
  context.after(() => { child?.kill(); });
  const ended = pending.then(() => assert.fail("the paste window ended before it was checked"));
  probe.stdin.write(`${child?.pid}\n`);
  let state = "";
  while (!state.startsWith("focused ")) state = await Promise.race([nextLine(), ended]);
  assert.match(state, /^focused visible=True /u);

  controller.abort();
  await assert.rejects(ended, SetupCancelled);
  assert.ok(child !== undefined && (child.exitCode !== null || child.signalCode !== null), "paste window process is gone");
});

await test("Windows paste exit two cancels without opening the hidden prompt", async () => {
  const runtime = fixture();
  const child = pasteWindowChild();
  const handoffs = createSetupHandoffs({ ...runtime,
    pasteFiles: { platform: "win32", folder: "unused", readWindow: (label, signal) => readWindowsPasteWindow(label, signal, { start: () => child }) },
    readSecret: () => assert.fail("unexpected hidden prompt"),
  });
  const pending = handoffs.secret("Paste a token.", () => assert.fail("unexpected value"), undefined, { label: "token", file: "unused" });
  child.emit("close", 2);
  await assert.rejects(pending, SetupCancelled);
  assert.deepEqual(runtime.lines, ["Paste a token.", "Paste the token in the setup window."]);
});

await test("Unavailable Windows paste window reports once before the hidden prompt", async () => {
  const outcomes = ["nonzero exit", "external stop", "child error", "failed start"] as const;
  const linesByOutcome: string[][] = [];
  for (const end of outcomes) {
    const runtime = fixture();
    const child = pasteWindowChild();
    const handoffs = createSetupHandoffs({ ...runtime,
      pasteFiles: { platform: "win32", folder: "unused", readWindow: (label, signal) => readWindowsPasteWindow(label, signal, {
        start: () => {
          if (end === "failed start") throw new Error("fixture start failure");
          return child;
        },
      }) },
      readSecret: () => {
        runtime.print("Hidden prompt.");
        return Promise.resolve(Buffer.from("synthetic"));
      },
    });
    const pending = handoffs.secret("Paste a token.", value => {
      assert.equal(value.toString(), "synthetic");
      return Promise.resolve();
    }, undefined, { label: "token", file: "unused" });
    if (end === "child error") child.emit("error", new Error("fixture child error"));
    if (end !== "failed start") child.emit("close", end === "external stop" ? null : end === "child error" ? 0 : 3);
    await pending;
    linesByOutcome.push(runtime.lines);
  }
  assert.deepEqual(linesByOutcome, outcomes.map(() => ["Paste a token.", "Paste the token in the setup window.",
    "The setup window closed or did not open.", "Hidden prompt."]));
});

await test("Stopping setup ends the Windows paste helper", async (context) => {
  const runtime = fixture();
  const child = pasteWindowChild();
  const kill = context.mock.method(child, "kill");
  const pending = readWindowsPasteWindow("token", runtime.signal, { start: () => child });
  runtime.controller.abort();
  assert.equal(kill.mock.callCount(), 1);
  await assert.rejects(pending, SetupCancelled);
});

function assertNoSecret(output: string, environment: NodeJS.ProcessEnv): void {
  assert.equal(output.includes("dummy-private-token"), false, "Secret reached output.");
  assert.equal(Object.values(environment).includes("dummy-private-token"), false, "Secret reached environment.");
}
await test("Windows paste retries from the window and consumes the value without a paste file", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const runtime = fixture();
  const root = await mkdtemp(join(tmpdir(), "setup-paste-window-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const rejected = Buffer.from(" ");
  const submitted = Buffer.from(" dummy-private-token ");
  const replies = [rejected, submitted];
  let consumed: Buffer | undefined;
  const handoffs = createSetupHandoffs({
    ...runtime,
    readSecret: () => assert.fail("must not fall back to the terminal"),
    pasteFiles: {
      folder: join(root, "paste"),
      platform: "win32",
      secure: () => assert.fail("must not create a paste folder"),
      readWindow: () => Promise.resolve(replies.shift() ?? assert.fail("unexpected retry")),
    },
  });
  await handoffs.secret("Paste token.", async (value) => {
    assert.equal(value.toString(), "dummy-private-token");
    assert.deepEqual(await readdir(root), []);
    consumed = value;
  }, undefined, { label: "token", file: "token.txt" });
  assert.deepEqual(replies, []);
  assert.ok(submitted.every(byte => byte === 0));
  assert.ok(rejected.every(byte => byte === 0));
  assert.ok(consumed?.every(byte => byte === 0));
  assertNoSecret(runtime.lines.join("\n"), process.env);
});

await test("secret memory is wiped on success and failure without reaching output or child arguments", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const fail of [false, true]) {
    const runtime = fixture();
    const buffer = Buffer.from("dummy-private-token");
    const handoffs = createSetupHandoffs({ ...runtime, readSecret: () => Promise.resolve(buffer), runProgram: () => assert.fail("secret must not launch a child") });
    const pending = handoffs.secret("Token", (value) => { assert.equal(value.toString(), "dummy-private-token"); if (fail) throw new Error("consumer failed"); return Promise.resolve(); });
    if (fail) await assert.rejects(pending); else await pending;
    assert.ok(buffer.every((byte) => byte === 0));
    assertNoSecret(runtime.lines.join("\n"), process.env);
  }
});
await test("terminal delegates argv unchanged and checks real child exit without a shell", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const runtime = fixture();
  const calls: unknown[] = [];
  const handoffs = createSetupHandoffs({ ...runtime, runProgram: (...request) => { calls.push(request.slice(0, 2)); return Promise.resolve(); } });
  await handoffs.terminal("Sign in.", "vendor", ["a b", "$(never-execute)"]);
  assert.deepEqual(calls, [["vendor", ["a b", "$(never-execute)"]]]);
  await runTerminalProgram(process.execPath, ["-e", "process.exit(0)"], runtime.signal);
  await assert.rejects(runTerminalProgram(process.execPath, ["-e", "process.exit(9)"], runtime.signal));
  await assert.rejects(runTerminalProgram("missing-cairn-test-program", [], runtime.signal));
  await assert.rejects(runTerminalProgram(process.execPath, [], AbortSignal.abort()));
});
await test("GUI refuses non-web URLs and embedded credentials before opening", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const page of ["file:///tmp/example", "javascript:alert(1)", "https://user:password@127.0.0.1", "malformed"]) {
    const handoffs = createSetupHandoffs({ ...fixture(), runProgram: () => assert.fail("must not open") });
    await assert.rejects(handoffs.human("Approve access.", () => Promise.resolve({ state: "done-and-ours" }), page));
  }
});
await test("human check resolving after abort cannot advance", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const runtime = fixture();
  const entered = Promise.withResolvers<void>();
  const checked = Promise.withResolvers<SetupCheck>();
  const pending = createSetupHandoffs(runtime).human("Approve access.", () => { entered.resolve(); return checked.promise; });
  await entered.promise;
  runtime.controller.abort();
  checked.resolve({ state: "done-and-ours" });
  await assert.rejects(pending);
});
await test("CAI-3195 setup hidden prompt waits for the person while sign-herdr keeps 60 seconds", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const runtime = fixture();
  const raw = Promise.withResolvers<void>();
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(mode: boolean) { this.isRaw = mode; if (mode) raw.resolve(); return this; } });
  const original = Object.getOwnPropertyDescriptor(process, "stdin")!;
  Object.defineProperty(process, "stdin", { configurable: true, value: input });
  context.after(() => { Object.defineProperty(process, "stdin", original); input.destroy(); });
  let pasted = "";
  const setup = createSetupHandoffs(runtime).secret("Token", (secret) => { pasted = secret.toString(); return Promise.resolve(); });
  await raw.promise;
  runtime.clock.advance(3_600_000);
  assert.equal(input.isRaw, true);
  input.write("cfut_token\n");
  await setup;
  assert.equal(pasted, "cfut_token");
  assert.equal(input.isRaw, false);
  const signing = readHiddenPassword(input as unknown as import("node:tty").ReadStream, runtime.print, runtime.clock).catch((error: unknown) => error);
  runtime.clock.advance(59_999);
  assert.equal(input.isRaw, true);
  runtime.clock.advance(1);
  assert.ok(await signing instanceof Error);
  assert.equal(input.isRaw, false);
});
await test("terminal abort sends SIGTERM then kills an uncooperative real child after the stepped grace", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS, skip: process.platform === "win32" }, async (context) => {
  const runtime = fixture();
  const root = await mkdtemp(join(tmpdir(), "setup-terminal-"));
  const path = join(root, "ready.sock");
  const connected = Promise.withResolvers<import("node:net").Socket>();
  const server = createServer((socket) => { connected.resolve(socket); });
  server.listen(path);
  await once(server, "listening");
  context.after(async () => { server.close(); await rm(root, { recursive: true, force: true }); });
  let child: ChildProcess | undefined;
  const start = ((program: string, argumentsList: string[]) => { child = spawn(program, argumentsList, { stdio: "ignore" }); return child; }) as typeof spawn;
  const pending = runTerminalProgram(process.execPath, ["-e", "const socket = require('node:net').connect(process.argv[1]); process.on('SIGTERM', () => socket.write('terminated')); socket.on('connect', () => socket.write('ready'));", path], runtime.signal, { clock: runtime.clock, start }).then(() => "resolved", () => "rejected");
  context.after(() => { child?.kill("SIGKILL"); runtime.controller.abort(); });
  const socket = await connected.promise;
  context.after(() => { socket.destroy(); });
  assert.equal(String((await once(socket, "data"))[0]), "ready");
  const terminated = Promise.race([once(socket, "data").then(([bytes]) => String(bytes)), pending.then(() => "closed")]);
  runtime.controller.abort();
  assert.equal(await terminated, "terminated");
  assert.equal(child!.exitCode, null);
  runtime.clock.advance(999);
  assert.equal(child!.signalCode, null);
  const closed = once(child!, "close");
  runtime.clock.advance(1);
  assert.equal(await pending, "rejected");
  assert.deepEqual(await closed, [null, "SIGKILL"]);
  assert.equal(runtime.clock.callbacks.size, 0);
});
await test("CAI-3195 confirmation needs an explicit yes or no, re-asks anything else and restores questions after refusal or cancellation", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const answers of [["yes"], ["Y"], ["no"], ["N"], ["", "anything", "yes"], ["", "no"], ["abort"]]) {
    const runtime = fixture();
    const events: string[] = [];
    const queue = [...answers];
    const handoffs = createSetupHandoffs({ ...runtime,
      suspendQuestions: () => { events.push("suspend"); return () => { events.push("restore"); }; },
      readConfirmation: () => { const answer = queue.shift() ?? assert.fail("Asked too often"); if (answer === "abort") runtime.controller.abort(); return Promise.resolve(answer); } });
    const pending = handoffs.confirm!("Did you verify all browser checks?");
    const confirmed = ["yes", "Y"].includes(answers.at(-1)!);
    if (answers.at(-1) === "abort") await assert.rejects(pending);
    else assert.equal(await pending, confirmed);
    assert.deepEqual(queue, []);
    assert.deepEqual(events, ["suspend", "restore"]);
    assert.equal(runtime.lines.includes("Confirmed by person"), confirmed);
  }
  for (const options of [{ isTTY: false }, { mode: "answers" as const }]) {
    const handoffs = createSetupHandoffs({ ...fixture(), ...options, readConfirmation: () => assert.fail("No question") });
    await assert.rejects(handoffs.confirm!("Enable Screen Recording?"), HumanStepRequired);
  }
});

function typedAheadTerminal(context: import("node:test").TestContext, typed: string) {
  const raw = Promise.withResolvers<void>();
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(mode: boolean) { this.isRaw = mode; if (mode) raw.resolve(); return this; } });
  input.write(typed);
  const original = Object.getOwnPropertyDescriptor(process, "stdin")!;
  Object.defineProperty(process, "stdin", { configurable: true, value: input });
  const asked = Promise.withResolvers<void>();
  context.mock.method(process.stdout, "write", (text: string | Uint8Array) => { if (String(text).includes("[y/n]")) asked.resolve(); return true; });
  context.after(() => { Object.defineProperty(process, "stdin", original); input.destroy(); });
  return { input, raw: raw.promise, asked: asked.promise };
}
await test("CAI-3195 an Enter typed before the confirmation appears does not answer it", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const terminal = typedAheadTerminal(context, "\n\n");
  const pending = createSetupHandoffs(fixture()).confirm!("Did you verify all browser checks?");
  await Promise.race([terminal.asked, pending]);
  terminal.input.write("yes\n");
  assert.equal(await pending, true);
});

async function pasteFixture() {
  const folder = join(await mkdtemp(join(tmpdir(), "cairn-paste-")), "paste");
  const runtime = fixture();
  const opens: string[] = [];
  const files = { folder, platform: "linux" as const, clock: runtime.clock, openEditor: (path: string) => { opens.push(path); return Promise.resolve(true); } };
  let settled = false;
  const read = (use: (value: Buffer) => Promise<void>): Promise<boolean> => readPastedValue({ ...files, label: "token", file: "token.txt", signal: runtime.signal, print: runtime.print }, use)
    .finally(() => { settled = true; });
  // A read that has already ended ignores further saves, so a wrong result fails at its assertion instead of hanging.
  const waiting = async (): Promise<void> => { while (runtime.clock.callbacks.size === 0 && !settled) await new Promise((resolve) => setImmediate(resolve)); };
  let saves = 0;
  const save = async (text: string): Promise<void> => {
    await waiting();
    if (settled) return;
    await writeFile(join(folder, "token.txt"), text);
    saves += 1;
    // Each save gets its own timestamp so a same-size save still reads as new.
    await utimes(join(folder, "token.txt"), 2_000_000_000 + saves, 2_000_000_000 + saves);
    runtime.step();
  };
  return { folder, runtime, opens, files, read, save, waiting };
}
await test("CAI-4034 a saved value is read trimmed, confirmed by length only, and its file deleted", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const paste = await pasteFixture();
  const used: string[] = [];
  const pending = paste.read((value) => { used.push(value.toString()); return Promise.resolve(); });
  await paste.save("  abc123  \r\n");
  assert.equal(await pending, true);
  assert.deepEqual(used, ["abc123"]);
  assert.deepEqual(paste.runtime.lines, [`Paste the token into ${join(paste.folder, "token.txt")}, then save.`, "Read the token (6 characters)."]);
  await assert.rejects(readdir(paste.folder), { code: "ENOENT" });
});
await test("CAI-4034 an empty save or a rejected value reopens the file", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const paste = await pasteFixture();
  const used: string[] = [];
  const pending = paste.read((value) => {
    used.push(value.toString());
    return value.toString() === "wrong" ? Promise.reject(new SetupStepFailed("Cloudflare rejected the token.")) : Promise.resolve();
  });
  await paste.save("\n");
  await paste.save("wrong");
  await paste.save("right");
  assert.equal(await pending, true);
  assert.deepEqual(used, ["wrong", "right"]);
  assert.equal(paste.opens.length, 3);
  assert.ok(paste.runtime.lines.includes("The file is empty."));
  assert.ok(paste.runtime.lines.includes("Cloudflare rejected the token."));
});
await test("CAI-4034 stopping while waiting deletes the file", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const paste = await pasteFixture();
  const pending = paste.read(() => assert.fail("nothing was saved"));
  await paste.waiting();
  paste.runtime.controller.abort();
  await assert.rejects(pending);
  await assert.rejects(readdir(paste.folder), { code: "ENOENT" });
});
await test("CAI-4034 an editor that will not reopen ends the wait instead of hanging", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const paste = await pasteFixture();
  let opens = 0;
  const pending = readPastedValue({ ...paste.files, openEditor: () => Promise.resolve(++opens === 1), label: "token", file: "token.txt",
    signal: paste.runtime.signal, print: paste.runtime.print }, () => assert.fail("nothing usable was saved"));
  await paste.save("\n");
  assert.equal(await pending, false);
  assert.ok(paste.runtime.lines.includes("The file is empty."));
  await assert.rejects(readdir(paste.folder), { code: "ENOENT" });
});
await test("CAI-4034 with no desktop editor the token is read at the terminal prompt", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  assert.equal(desktopPasteFiles({ HOME: tmpdir(), SSH_CONNECTION: "127.0.0.1 50000 127.0.0.1 22" }, "darwin"), undefined);
  assert.equal(desktopPasteFiles({ HOME: tmpdir() }, "linux"), undefined);
  const paste = await pasteFixture();
  const used: string[] = [];
  const handoffs = createSetupHandoffs({ ...paste.runtime, pasteFiles: { ...paste.files, openEditor: () => Promise.resolve(false) },
    readSecret: () => Promise.resolve(Buffer.from("typed-token")) });
  await handoffs.secret("Paste the token.", (value) => { used.push(value.toString()); return Promise.resolve(); }, undefined, { label: "token", file: "token.txt" });
  assert.deepEqual(used, ["typed-token"]);
  assert.deepEqual(paste.runtime.lines, ["Paste the token."]);
  await assert.rejects(readdir(paste.folder), { code: "ENOENT" });
});
