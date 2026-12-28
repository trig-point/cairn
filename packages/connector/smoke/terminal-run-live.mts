#!/usr/bin/env node
/**
 * Drives `terminal.run` and `terminal.run.read` through the connector against this machine's real Herdr,
 * in the shell a command gets (zsh or Windows PowerShell 5.1), whatever the person's own shell is.
 * It opens its own workspaces and closes only those.
 *
 *   pnpm install --frozen-lockfile
 *   pnpm turbo run build --filter=@cairn/connector...
 *   node packages/connector/smoke/terminal-run-live.mts
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { startHarness, waitFor } from "./plain-terminal-harness.mts";

const windows = process.platform === "win32";
type Pane = Readonly<{ workspaceId: string; paneId: string; terminalId: string }>;
type Run = Readonly<{ nonce: string; reply: Awaited<ReturnType<Awaited<ReturnType<typeof startHarness>>["action"]>> }>;

const harness = await startHarness();
const opened: string[] = [];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-run-")));
const folder = join(root, "a b's \u2019c $e [f] `g ;h %i");
mkdirSync(folder);
let failures = 0;

function check(name: string, passed: boolean, detail: unknown = ""): void {
  if (!passed) failures += 1;
  process.stdout.write(`${passed ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(detail).slice(0, 300)}\n`);
}

async function open(): Promise<Pane> {
  const reply = await harness.action("terminal.open", { id: randomUUID(), workingDirectory: homedir(), forCommand: true });
  if (reply.result === undefined) throw new Error(`terminal.open: ${JSON.stringify(reply.reason)}`);
  const pane = reply.result as unknown as Pane;
  opened.push(pane.workspaceId);
  return pane;
}

const target = (pane: Pane) => ({ paneId: pane.paneId, expectedTerminalId: pane.terminalId });
const type = async (pane: Pane, text: string) => { await harness.action("pane.input", { ...target(pane), text }); };

async function start(pane: Pane, command: string, where = folder): Promise<Run> {
  const nonce = randomUUID().replaceAll("-", "");
  return { nonce, reply: await harness.action("terminal.run", { ...target(pane), folder: where, command, nonce }) };
}

async function ending(pane: Pane, run: Run) {
  return await waitFor(async () => {
    const reply = await harness.action("terminal.run.read", { ...target(pane), nonce: run.nonce });
    return reply.outcome !== "ok" || reply.result?.ended === true ? reply : undefined;
  });
}

async function started(pane: Pane, run: Run): Promise<boolean> {
  return await waitFor(async () => {
    const text = (await harness.action("pane.read", { ...target(pane), source: "recent", lines: 200 })).result?.text;
    return typeof text === "string" && text.split(/\r?\n/u).some((row) => row.trimEnd() === `${run.nonce}:start:`) ? true : undefined;
  }) === true;
}

async function expect(pane: Pane, name: string, command: string, code: number, output?: string | RegExp, where?: string): Promise<void> {
  const run = await start(pane, command, where);
  const result = (await ending(pane, run))?.result;
  const text = String(result?.output);
  check(name, run.reply.result?.sent === true && result?.exitCode === code
    && (output === undefined || (typeof output === "string" ? text === output : output.test(text))), result ?? run.reply);
}

const quoted = `"q" $x \`t %P% ; \u201cd\u201d`;
try {
  let pane = await open();
  const long = "echo ok #".padEnd(4_000, "x");
  await expect(pane, "4000 characters right after the open", long, 0, "ok");
  await expect(pane, "a comment at the end", "echo ok # note", 0, "ok");
  await expect(pane, "quotes arrive unchanged", windows ? `echo '${quoted} \u2019\u2019' "it's"` : `printf '%s\\n' '${quoted} \u2019' "it's"`,
    0, `${quoted} \u2019\nit's`);
  await expect(pane, "!x is left alone", `echo 'hello !x !!'`, 0, "hello !x !!");
  await expect(pane, "an open quote", "echo 'open", 1);
  await type(pane, windows ? "Set-Alias cairnalias Write-Output\r" : "alias cairnalias=echo\r");
  await expect(pane, "an alias of the shell", "cairnalias aliased", 0, "aliased");
  await type(pane, `cd '${tmpdir()}'\r`);
  await expect(pane, "the folder wins over an earlier change of folder", windows ? "(Get-Location).Path" : "pwd", 0, folder);
  await expect(pane, "a missing folder runs nothing", windows ? "New-Item ran" : "touch ran", 1, /missing/u, join(root, "missing"));
  await expect(pane, "the command did not run", windows ? "if (Test-Path -LiteralPath ran) { exit 3 } else { echo absent }" : "test ! -e ran && echo absent", 0, "absent");

  if (windows) {
    const stop = "$ErrorActionPreference='Stop'; echo before; ";
    for (const [name, failing] of [["a failing cmdlet", "Get-Item nothing-here"], ["Write-Error", "Write-Error nothing-here"],
      ["a throw", "throw 'nothing-here'"], ["a missing program", "nothing-here.exe"]] as const) {
      await expect(pane, `Stop preference: ${name} stops the command`, `${stop}${failing}; New-Item ran-on`, 1, /^before\n[^]*nothing-here/u);
      await expect(pane, `Stop preference: nothing ran after ${name}`, "if (Test-Path -LiteralPath ran-on) { exit 3 } else { echo absent }", 0, "absent");
    }
    // A native exit code is not an error to PowerShell, so the command goes on and the last code stands.
    await expect(pane, "Stop preference: a native failure does not stop PowerShell", `${stop}cmd /c exit 3; echo after`, 3, "before\nafter");
    await type(pane, "$ErrorActionPreference='Continue'\r");
    await expect(pane, "return after a success answers 1", "echo a; return; echo after", 1, "a");
    await expect(pane, "return after a native failure answers its code", "cmd /c exit 3; return", 3, "");
  }

  const asked = await start(pane, windows ? '$answer = Read-Host; echo "got-$answer"' : "read answer; echo got-$answer");
  if (await started(pane, asked)) await type(pane, "typed\r");
  const answered = (await ending(pane, asked))?.result;
  check("a prompt for input", answered?.exitCode === 0 && String(answered.output).endsWith("got-typed"), answered);

  const slept = await start(pane, windows ? "ping -n 600 127.0.0.1" : "sleep 600");
  const running = await started(pane, slept);
  const second = await start(pane, "echo no");
  check("a busy shell is not typed into", second.reply.outcome === "refused" && second.reply.reason?.code === "busy", second.reply);
  await type(pane, "\u0003");
  await type(pane, "echo cairn-back\r");
  const back = await waitFor(async () => /^cairn-back\s*$/mu.test(String((await harness.action("pane.read",
    { ...target(pane), source: "recent", lines: 50 })).result?.text)) ? true : undefined);
  const stopped = await harness.action("terminal.run.read", { ...target(pane), nonce: slept.nonce });
  check("Ctrl+C leaves no done marker", running && back === true && stopped.result?.ended === false, stopped);

  const other = await harness.action("terminal.run", { paneId: pane.paneId, expectedTerminalId: "not-this-terminal", folder, command: "echo no", nonce: "abc123def456" });
  check("another terminal ID is refused", other.outcome === "refused" && other.reason?.code === "not-found", other);
  const resized = await harness.action("pane.resize", { ...target(pane), columns: 40, rows: 30 });
  check("resized to 40 columns", resized.result?.outcome === "applied", resized.result ?? resized.reason);
  await expect(pane, "markers at 40 columns", "echo ok", 0, "ok");

  const gone = await start(pane, "exit 7");
  const exit = await ending(pane, gone);
  if (windows) check("exit ends PowerShell and loses the code", exit?.outcome === "refused" && exit.reason?.code === "not-found", exit);
  else check("exit 7", exit?.result?.exitCode === 7, exit);
  if (!windows) {
    pane = await open();
    await expect(pane, "set -e in the command stops at the failure", "set -e; sh -c 'exit 4'; echo after", 4, "");
    await expect(pane, "exit 3", "exit 3", 3, "");
    await expect(pane, "an open quote ends with 1", "echo 'open", 1);
    await expect(pane, "the next line works", "echo next", 0, "next");
    // The terminal's own shell, not the run's subshell.
    await type(pane, "set -e\r");
    await expect(pane, "errexit in the shell: the code is printed", "false", 1);
    await expect(pane, "errexit in the shell: a missing folder", "echo no", 1, /missing/u, join(root, "missing"));
    // The row is printed only if the shell lives with errexit still on, and the typed line never equals it.
    await type(pane, "[[ -o errexit ]] && builtin printf '%s-%s\\n' kept errexit\r");
    const kept = await waitFor(async () => /^kept-errexit\s*$/mu.test(String((await harness.action("pane.read",
      { ...target(pane), source: "recent", lines: 50 })).result?.text)) ? true : undefined);
    check("errexit in the shell: the shell lives and keeps errexit", kept === true, kept);
  }
  pane = await open();
  await expect(pane, "a native exit code", windows ? "cmd /c exit 7" : "sh -c 'exit 7'", 7, "");
} finally {
  for (const workspaceId of opened) {
    const { workspaces } = await harness.daemonClient.request(harness.nodeId, "workspace.list", {}, "workspace_list");
    if (!(workspaces as { workspace_id: string }[]).some((workspace) => workspace.workspace_id === workspaceId)) continue;
    await harness.daemonClient.request(harness.nodeId, "workspace.close", { workspace_id: workspaceId }, "ok")
      .catch((error: unknown) => check(`workspace ${workspaceId} closed`, false, String(error)));
  }
  await harness.stop();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.stdout.write(failures === 0 ? "ALL PASSED\n" : `${failures} FAILED\n`);
  process.exitCode = failures === 0 ? 0 : 1;
}
