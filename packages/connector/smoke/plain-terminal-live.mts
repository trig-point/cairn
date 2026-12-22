#!/usr/bin/env node
/**
 * Drives the connector's plain-terminal code against this machine's real Herdr. It opens its own
 * workspaces, prints one line per check, and closes only those. It never restarts Herdr.
 *
 *   pnpm install --frozen-lockfile
 *   pnpm turbo run build --filter=@cairn/connector...
 *   node packages/connector/smoke/plain-terminal-live.mts
 *
 * The machine needs Node 22.23.4, a running Herdr, and its installed Cairn config, which names the
 * Herdr sockets. `gh auth status` and the XDG_CONFIG_HOME check read this shell's environment.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readWindowsProcessTable } from "../src/windows-process-end.ts";
import { startHarness, waitFor, type Frame } from "./plain-terminal-harness.mts";

const windows = process.platform === "win32";
type Harness = Awaited<ReturnType<typeof startHarness>>;

type Check = (name: string, passed: boolean, detail?: string) => void;

// Herdr's pane.keys has no Home or Delete, so both travel as the bytes a browser terminal types.
// Which Home form a shell binds is its own setting, so each form is tried and reported.
async function homeSequence(input: (text: string) => Promise<unknown>, line: (marker: string) => Promise<boolean>,
  print: (text: string) => void): Promise<string | undefined> {
  let home: string | undefined;
  for (const [form, sequence] of [["csi", "\u001b[H"], ["ss3", "\u001bOH"]] as const) {
    await input(`cho cairn-home-${form}${sequence}e\r`);
    const moved = await line(`cairn-home-${form}`);
    print(`INFO Home sent as ${form} ${moved ? "moves" : "does not move"} to the line start\n`);
    if (moved) home ??= sequence;
  }
  return home;
}

async function clearsScreen(harness: Harness, target: Readonly<{ paneId: string; expectedTerminalId: string }>,
  wait: typeof waitFor): Promise<boolean> {
  // Undefined when the read failed, which is neither a screen with the marker nor a cleared one.
  const showsMarker = async () => {
    const reply = await harness.action("pane.read", { ...target, source: "visible", lines: 40 });
    return reply.outcome === "ok" && typeof reply.result?.text === "string" ? reply.result.text.includes("cairn-kill") : undefined;
  };
  const shown = await showsMarker();
  await harness.action("pane.input", { ...target, text: "\u000c" });
  return shown === true && await wait(async () => {
    const now = await showsMarker();
    return now === true ? undefined : now === false;
  }) === true;
}

async function interrupt(harness: Harness, opened: readonly string[], check: Check): Promise<void> {
  try {
    const { panes } = await harness.daemonClient.request(harness.nodeId, "pane.list", {}, "pane_list");
    for (const pane of panes as Frame[]) {
      if (!opened.includes(pane.workspace_id as string)) continue;
      await harness.daemonClient.request(harness.nodeId, "pane.send_text", { pane_id: pane.pane_id, text: "\u0003" }, "ok");
    }
  } catch (error: unknown) {
    check("long-running commands interrupted", false, error instanceof Error ? error.message : String(error));
  }
}

/** Each close is tried on its own, and one that fails is named as left behind. */
async function closeOpened(harness: Harness, opened: readonly string[], check: Check): Promise<void> {
  // Without a list every opened workspace is closed, so one that already went is named too.
  const listed = await harness.daemonClient.request(harness.nodeId, "workspace.list", {}, "workspace_list")
    .then((reply) => reply.workspaces as Frame[], () => undefined);
  // A Windows close leaves a long ping behind, so a run that stopped halfway interrupts it before closing.
  if (windows) await interrupt(harness, opened, check);
  for (const workspaceId of opened) {
    if (listed !== undefined && !listed.some((workspace) => workspace.workspace_id === workspaceId)) continue;
    try {
      await harness.daemonClient.request(harness.nodeId, "workspace.close", { workspace_id: workspaceId }, "ok");
    } catch (error: unknown) {
      check(`workspace ${workspaceId} closed`, false, `left behind: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Returns the exit code. Its own workspaces are closed however the checks end. */
export async function runLive(harness: Harness, print: (text: string) => void, wait: typeof waitFor = waitFor): Promise<number> {
  const opened: string[] = [];
  let failures = 0;
  let completed = false;

  function check(name: string, passed: boolean, detail = ""): void {
    if (!passed) failures += 1;
    print(`${passed ? "PASS" : "FAIL"} ${name}${detail === "" ? "" : `: ${detail}`}\n`);
  }

  const printEnvironment = (name: string) => windows ? `$env:${name}` : `$${name}`;
  const markerCommand = (marker: string) => `echo ${marker}`;

  async function open() {
    const reply = await harness.action("terminal.open", { id: randomUUID(), workingDirectory: homedir() });
    const pane = reply.result as { workspaceId: string; paneId: string; terminalId: string } | undefined;
    if (pane !== undefined) opened.push(pane.workspaceId);
    return { reply, pane };
  }

  try {
    const { reply, pane } = await open();
    check("terminal.open with the relay down", pane !== undefined, JSON.stringify(reply.reason ?? ""));
    if (pane === undefined) throw new Error("no terminal to check");
    const target = { paneId: pane.paneId, expectedTerminalId: pane.terminalId };
    const input = async (text: string) => (await harness.action("pane.input", { ...target, text })).outcome;
    const read = async (source: "visible" | "recent", lines: number) => {
      const text = (await harness.action("pane.read", { ...target, source, lines })).result?.text;
      return typeof text === "string" ? text : "";
    };
    // A marker counts only on a line of its own, so the typed command never passes for its output.
    const line = async (marker: string) => await wait(async () =>
      (await read("recent", 500)).split(/\r?\n/u).some((row) => row.trimEnd() === marker) ? true : undefined) === true;

    const listed = await harness.action("terminal.list", { panes: [{ paneId: pane.paneId, terminalId: pane.terminalId }] });
    const terminals = (listed.result?.terminals ?? []) as Frame[];
    check("terminal.list marks the new pane", terminals.some((entry) => entry.paneId === pane.paneId),
      JSON.stringify(listed.result?.panes ?? listed.reason));

    const stream = await harness.observe(pane.paneId, pane.terminalId);
    check("stream delivers a first frame", stream.failed() === undefined && stream.frames().length > 0);
    const wrong = await harness.observe(pane.paneId, "not-this-terminal");
    check("observe.open with another terminal_id is refused", wrong.failed() !== undefined && wrong.frames().length === 0);
    const refused = await harness.action("pane.input", { paneId: pane.paneId, expectedTerminalId: "not-this-terminal", text: "x" });
    check("input with another terminal_id is refused", refused.outcome === "refused", JSON.stringify(refused.reason));

    await input(`${markerCommand("cairn-typed")}\r`);
    check("typing runs a command", await line("cairn-typed"));
    // A row holding only the marker: it starts at column 1 and nothing more is drawn on that row. The echo starts later.
    const escape = String.fromCharCode(27);
    const ownRow = new RegExp(`${escape}\\[(\\d+);1H(?:${escape}\\[[\\d;:]*m)?cairn-typed(?=${escape}|$)(?!${escape}\\[\\1;)`, "u");
    check("the stream carries the output", await wait(() => ownRow.test(stream.text()) ? true : undefined) === true);
    const home = await homeSequence(input, line, print);
    check("Home moves to the line start", home !== undefined);
    await input(`eecho cairn-delete${home ?? ""}\u001b[3~\r`);
    check("Delete removes under the cursor", await line("cairn-delete"));
    await input(`echo cairn-kill zzz${"\u001b[D".repeat(4)}\u000b\r`);
    check("Ctrl+K cuts to the line end", await line("cairn-kill"));
    check("Ctrl+L clears the screen", await clearsScreen(harness, target, wait));
    await input("\u001b[200~echo cairn-paste-one\recho cairn-paste-two\u001b[201~");
    await input("\r");
    check(`a multi-line paste runs both lines in ${windows ? "PowerShell" : "the login shell"}`,
      await line("cairn-paste-one") && await line("cairn-paste-two"));

    const resized = await harness.action("pane.resize", { ...target, columns: 100, rows: 30 });
    check("pane.resize on a pane with no agent", resized.outcome === "ok" && resized.result?.outcome === "applied", JSON.stringify(resized.result ?? resized.reason));
    const before = stream.frames().length;
    stream.resize(90, 25);
    const geometry = await wait(() => stream.frames().slice(before).map((frame) => JSON.stringify(frame.geometry)).find((text) => text.includes("90")));
    check("the stream re-observes at a new size", geometry !== undefined, geometry ?? "no frame at the new width");

    await input(windows ? "1..200 | ForEach-Object { \"cairn-row-$_\" }\r" : "for n in $(seq 1 200); do echo cairn-row-$n; done\r");
    check("scrollback holds the first of 200 rows", await line("cairn-row-200") && await line("cairn-row-1"));

    await input(windows ? "gh auth status *> $null; echo \"cairn-gh=$LASTEXITCODE\"\r" : "gh auth status >/dev/null 2>&1; echo cairn-gh=$?\r");
    const gh = await wait(async () => /^cairn-gh=(\d+)/mu.exec(await read("recent", 100))?.[1]);
    check("gh auth status exits 0 in the pane", gh === "0", `exit ${gh ?? "unread"}`);

    await input(`echo "cairn-xdg=[${printEnvironment("XDG_CONFIG_HOME")}]"\r`);
    const xdg = await wait(async () => /^cairn-xdg=\[(.*)\]/mu.exec(await read("recent", 100))?.[1]);
    const own = process.env.XDG_CONFIG_HOME ?? "";
    check("this process sees the pane's XDG_CONFIG_HOME", xdg === own, `pane [${xdg ?? "unread"}] process [${own}]`);

    const closed = await harness.action("pane.close", target);
    check("pane.close", closed.outcome === "ok", JSON.stringify(closed.reason ?? ""));
    const ended = (paneId: string) => harness.feed().map((frame) => frame.event as { event: string; data?: { pane_id?: string } })
      .find((event) => (event.event === "pane.closed" || event.event === "pane.exited") && event.data?.pane_id === paneId)?.event;
    check("closing sends a pane-end event", await wait(() => ended(pane.paneId)) !== undefined, ended(pane.paneId) ?? "none");
    const after = await harness.action("terminal.list", { panes: [{ paneId: pane.paneId, terminalId: pane.terminalId }] });
    check("terminal.list reports the closed pane gone", JSON.stringify(after.result?.panes).includes("gone"));
    const { workspaces } = await harness.daemonClient.request(harness.nodeId, "workspace.list", {}, "workspace_list");
    const left = (workspaces as Frame[]).some((workspace) => workspace.workspace_id === pane.workspaceId);
    print(`INFO after closing its only pane, Herdr ${left ? "keeps" : "removes"} the workspace\n`);

    const second = (await open()).pane;
    if (second !== undefined) {
      await harness.action("pane.input", { paneId: second.paneId, expectedTerminalId: second.terminalId, text: "exit\r" });
    }
    const exited = second === undefined ? undefined : await wait(() => ended(second.paneId));
    check("exiting the shell sends a pane-end event", exited !== undefined, second === undefined ? "no second terminal" : exited ?? "none");
    completed = true;
  } finally {
    await closeOpened(harness, opened, check);
    await harness.stop();
    const verdict = failures === 0 ? "ALL PASSED" : `${failures} FAILED`;
    print(`${completed ? verdict : `STOPPED before every check ran, ${failures} FAILED`}\n`);
  }
  return failures === 0 ? 0 : 1;
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const TABLE_READ_MILLISECONDS = 10_000;

async function children(harness: Harness, parentPid: number): Promise<{ pid: number; name: string }[]> {
  const table = await readWindowsProcessTable(TABLE_READ_MILLISECONDS, harness.processTableMaxBufferBytes, new AbortController().signal);
  return table.kind === "failed" ? [] : table.rows.flatMap((row) =>
    row.parentPid === parentPid && row.pid !== undefined && row.basename !== undefined ? [{ pid: row.pid, name: row.basename }] : []);
}

/** The shell and command pids of a pane, once its long-running command runs. */
async function longRunning(harness: Harness, paneId: string): Promise<number[] | undefined> {
  return await waitFor(async () => {
    const reply = await harness.daemonClient.request(harness.nodeId, "pane.process_info", { pane_id: paneId }, "pane_process_info");
    const info = reply.process_info as { shell_pid: number; foreground_processes: { pid: number; name: string }[] };
    // Windows lists only the shell as foreground, so the command is found as the shell's child.
    const candidates = windows ? await children(harness, info.shell_pid) : info.foreground_processes;
    const command = candidates.filter((entry) => /^(?:sleep|ping)(?:\.exe)?$/iu.test(entry.name));
    return command.length === 0 ? undefined : [info.shell_pid, ...command.map((entry) => entry.pid)];
  });
}

const LONG_COMMAND = windows ? "ping -n 600 127.0.0.1\r" : "sleep 600\r";

/** One close of a split terminal, against another marked workspace that must survive it. */
async function closeChecks(harness: Harness, opened: string[], check: Check): Promise<void> {
  const open = async () => {
    const id = randomUUID();
    const reply = await harness.action("terminal.open", { id, workingDirectory: homedir() });
    const pane = reply.result as { workspaceId: string; paneId: string; terminalId: string } | undefined;
    if (pane === undefined) throw new Error(`no terminal to close: ${JSON.stringify(reply.reason)}`);
    opened.push(pane.workspaceId);
    return { id, ...pane };
  };
  const workspaces = async () => ((await harness.daemonClient.request(harness.nodeId, "workspace.list", {}, "workspace_list"))
    .workspaces as Frame[]).map((workspace) => workspace.workspace_id as string);
  const other = await open();
  const terminal = await open();
  const split = (await harness.daemonClient.request(harness.nodeId, "pane.split",
    { target_pane_id: terminal.paneId, direction: "right", focus: false }, "pane_info")).pane as { pane_id: string; terminal_id: string };
  const pids: number[] = [];
  for (const [paneId, expectedTerminalId] of [[terminal.paneId, terminal.terminalId], [split.pane_id, split.terminal_id]] as const) {
    await harness.action("pane.input", { paneId, expectedTerminalId, text: LONG_COMMAND });
    pids.push(...await longRunning(harness, paneId) ?? []);
  }
  // Two shells and two commands; a check over fewer would pass without looking at them.
  const found = pids.length >= 4;
  check("both panes of the split terminal run a process", found, `pids ${pids.join(" ")}`);
  const payload = { id: terminal.id, paneId: terminal.paneId, expectedTerminalId: terminal.terminalId };
  const wrong = await harness.action("terminal.close", { ...payload, expectedTerminalId: "not-this-terminal" });
  check("terminal.close with a wrong terminal ID is refused", wrong.outcome === "refused", JSON.stringify(wrong.reason));
  check("the refused close left the workspace and its processes", found && (await workspaces()).includes(terminal.workspaceId) && pids.every(running));
  const before = await workspaces();
  const closed = await harness.action("terminal.close", payload);
  check("terminal.close ends the split terminal", closed.outcome === "ok" && closed.result?.alreadyGone === false,
    JSON.stringify(closed.result ?? closed.reason));
  const after = await workspaces();
  check("its workspace is gone", !after.includes(terminal.workspaceId));
  const ended = found && await waitFor(() => pids.some(running) ? undefined : true) === true;
  check("its processes ended", ended, ended ? "" : `still running ${pids.filter(running).join(" ")}`);
  const missing = before.filter((id) => id !== terminal.workspaceId && !after.includes(id));
  check("every other workspace survives", after.includes(other.workspaceId) && missing.length === 0, missing.join(" "));
  const again = await harness.action("terminal.close", payload);
  check("a second terminal.close succeeds", again.outcome === "ok" && again.result?.alreadyGone === true,
    JSON.stringify(again.result ?? again.reason));
}

/** CAI-6519: the pane an operator moves to another workspace is still named by the list. */
async function moveChecks(harness: Harness, opened: string[], check: Check): Promise<void> {
  const id = randomUUID();
  const reply = await harness.action("terminal.open", { id, workingDirectory: homedir() });
  const pane = reply.result as { workspaceId: string; paneId: string; terminalId: string } | undefined;
  if (pane === undefined) throw new Error(`no terminal to move: ${JSON.stringify(reply.reason)}`);
  opened.push(pane.workspaceId);
  // The move is the operator's own, so it goes through Herdr's command line and not through Cairn.
  execFileSync(process.env.HERDR_BIN_PATH ?? "herdr", ["pane", "move", pane.paneId, "--new-workspace", "--no-focus"], { windowsHide: true });
  const listed = await harness.action("terminal.list", { panes: [{ paneId: pane.paneId, terminalId: pane.terminalId }] });
  const entry = (listed.result?.panes as { movedTo?: { paneId: string; workspaceId: string } }[] | undefined)?.[0];
  const movedTo = entry?.movedTo;
  // Found by its terminal ID, so that the new workspace is closed even when the list names no movedTo.
  const { panes } = await harness.daemonClient.request(harness.nodeId, "pane.list", {}, "pane_list");
  for (const moved of panes as Frame[]) {
    if (moved.terminal_id === pane.terminalId) opened.push(moved.workspace_id as string);
  }
  check("terminal.list names the new pane of a moved terminal", movedTo !== undefined && movedTo.paneId !== pane.paneId,
    `${pane.paneId} -> ${JSON.stringify(entry ?? listed.reason)}`);
  if (movedTo === undefined) return;
  const refused = await harness.action("terminal.close", { id, paneId: movedTo.paneId, expectedTerminalId: pane.terminalId });
  check("terminal.close leaves a moved terminal's workspace alone", refused.outcome === "refused", JSON.stringify(refused.reason));
}

const RAW_READER = `process.stdin.setRawMode(true);
process.stdout.write("\\u001b[?2004hcairn-raw-ready\\n");
process.stdin.on("data", (data) => {
  process.stdout.write("cairn-hex=" + data.toString("hex") + "\\n");
  if (data.includes("q")) { process.stdout.write("\\u001b[?2004l"); process.exit(0); }
});
`;

/** CAI-6508: what each browser-terminal key does when its bytes go through pane.input. Printed, never failed. */
async function measureKeys(harness: Harness, opened: string[], print: (text: string) => void): Promise<void> {
  const reply = await harness.action("terminal.open", { id: randomUUID(), workingDirectory: homedir() });
  const pane = reply.result as { workspaceId: string; paneId: string; terminalId: string } | undefined;
  if (pane === undefined) throw new Error(`no terminal to measure: ${JSON.stringify(reply.reason)}`);
  opened.push(pane.workspaceId);
  const target = { paneId: pane.paneId, expectedTerminalId: pane.terminalId };
  const input = async (text: string) => { await harness.action("pane.input", { ...target, text }); };
  const rows = async () => ((await harness.action("pane.read", { ...target, source: "recent", lines: 500 })).result?.text as string | undefined ?? "")
    .split(/\r?\n/u).map((row) => row.trimEnd());
  const shows = async (marker: string, times = 1) => await waitFor(async () =>
    (await rows()).filter((row) => row === marker).length >= times ? true : undefined) === true;
  const report = (key: string, works: boolean) => print(`INFO ${key} through pane.input ${works ? "works" : "does not work"}\n`);
  const left = "\u001b[D";
  const right = "\u001b[C";

  await input("echo cairn-enter\r");
  report("Enter", await shows("cairn-enter"));
  await input(LONG_COMMAND);
  await longRunning(harness, pane.paneId);
  await input("\u0003");
  await input("echo cairn-interrupted\r");
  report("Ctrl+C on a running command", await shows("cairn-interrupted"));
  await input("echo cairn-kill zzz" + left.repeat(4) + "\u000b\r");
  report("Ctrl+K", await shows("cairn-kill"));
  await input("echo cairn-up\r");
  await shows("cairn-up");
  await input("\u001b[A\r");
  report("Up", await shows("cairn-up", 2));
  await input("echo cairn-first\r");
  await input("echo cairn-second\r");
  await shows("cairn-second");
  await input("\u001b[A\u001b[A\u001b[B\r");
  report("Down", await shows("cairn-second", 2));
  await input("echo cairn-rd" + left.repeat(2) + "lef" + right.repeat(2) + "ok\r");
  report("Left and Right", await shows("cairn-lefrdok"));
  const home = await homeSequence(async (text) => { await input(text); }, shows, print);
  report("Home", home !== undefined);
  await input("eecho cairn-delete" + (home ?? "") + "\u001b[3~\r");
  report("Delete", await shows("cairn-delete"));

  const scratch = mkdtempSync(join(tmpdir(), "cairn-keys-"));
  try {
    writeFileSync(join(scratch, "cairn-tab-target"), "");
    await input(`echo ${join(scratch, "cairn-tab-ta")}\t\r`);
    report("Tab", await waitFor(async () => (await rows()).some((row) => !row.includes("echo ") && row.endsWith("cairn-tab-target"))
      ? true : undefined) === true);
    await input("echo cairn-before-clear\r");
    await shows("cairn-before-clear");
    await input("\u000c");
    report("Ctrl+L", await waitFor(async () => {
      const screen = (await harness.action("pane.read", { ...target, source: "visible", lines: 40 })).result?.text;
      return typeof screen === "string" && !screen.includes("cairn-before-clear") ? true : undefined;
    }) === true);
    const reader = join(scratch, "raw-reader.mjs");
    writeFileSync(reader, RAW_READER);
    await input(`${windows ? "& " : ""}"${process.execPath}" "${reader}"\r`);
    await shows("cairn-raw-ready");
    // The reader asks for bracketed paste, so a wrapped write shows the paste markers 1b5b3230307e.
    await input("ab\rcd\tq");
    const hex = await waitFor(async () => {
      const got = (await rows()).filter((row) => row.startsWith("cairn-hex=")).map((row) => row.slice("cairn-hex=".length)).join("");
      return got.includes("71") ? got : undefined;
    });
    print(`INFO pane.input sent 61620d63640971, a raw reader that asked for bracketed paste got ${hex ?? "nothing"}\n`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Returns the exit code. It closes its own workspaces however the checks end. */
export async function runClose(harness: Harness, print: (text: string) => void): Promise<number> {
  const opened: string[] = [];
  let failures = 0;
  let completed = false;
  const check: Check = (name, passed, detail = "") => {
    if (!passed) failures += 1;
    print(`${passed ? "PASS" : "FAIL"} ${name}${detail === "" ? "" : `: ${detail}`}\n`);
  };
  try {
    await closeChecks(harness, opened, check);
    await measureKeys(harness, opened, print);
    // Last, so that a difference on one system does not cost the other measurements.
    await moveChecks(harness, opened, check);
    completed = true;
  } finally {
    await closeOpened(harness, opened, check);
    await harness.stop();
    const verdict = failures === 0 ? "ALL PASSED" : `${failures} FAILED`;
    print(`${completed ? verdict : `STOPPED before every check ran, ${failures} FAILED`}\n`);
  }
  return failures === 0 ? 0 : 1;
}

if (import.meta.main) {
  // A lane's shell may already set this, which the installed connector's does not and a new pane never inherits.
  if (process.env.GH_CONFIG_DIR !== undefined) {
    delete process.env.GH_CONFIG_DIR;
    process.stdout.write("INFO dropped GH_CONFIG_DIR from this process before starting the connector\n");
  }
  const print = (text: string) => { process.stdout.write(text); };
  const code = await runLive(await startHarness(), print);
  process.exitCode = await runClose(await startHarness(), print) || code;
}
