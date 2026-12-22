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
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { startHarness, waitFor, type Frame } from "./plain-terminal-harness.mts";

const windows = process.platform === "win32";
type Harness = Awaited<ReturnType<typeof startHarness>>;

/** Returns the exit code. Its own workspaces are closed however the checks end. */
export async function runLive(harness: Harness, print: (text: string) => void): Promise<number> {
  const opened: string[] = [];
  let failures = 0;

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
    const line = async (marker: string) => await waitFor(async () =>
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
    check("the stream carries the output", await waitFor(() => stream.text().includes("cairn-typed") ? true : undefined) === true);
    // Herdr's pane.keys has no Home or Delete, so both travel as the bytes a browser terminal types.
    // Which Home form a shell binds is its own setting, so each form is tried and reported.
    let home: string | undefined;
    for (const [form, sequence] of [["csi", "\u001b[H"], ["ss3", "\u001bOH"]] as const) {
      await input(`cho cairn-home-${form}${sequence}e\r`);
      const moved = await line(`cairn-home-${form}`);
      print(`INFO Home sent as ${form} ${moved ? "moves" : "does not move"} to the line start\n`);
      if (moved) home ??= sequence;
    }
    check("Home moves to the line start", home !== undefined);
    await input(`eecho cairn-delete${home ?? ""}\u001b[3~\r`);
    check("Delete removes under the cursor", await line("cairn-delete"));
    await input(`echo cairn-kill zzz${"\u001b[D".repeat(4)}\u000b\r`);
    check("Ctrl+K cuts to the line end", await line("cairn-kill"));
    await input("\u000c");
    const cleared = await waitFor(async () => (await read("visible", 40)).includes("cairn-typed") ? undefined : true);
    check("Ctrl+L clears the screen", cleared === true);
    await input("\u001b[200~echo cairn-paste-one\recho cairn-paste-two\u001b[201~");
    await input("\r");
    check(`a multi-line paste runs both lines in ${windows ? "PowerShell" : "the login shell"}`,
      await line("cairn-paste-one") && await line("cairn-paste-two"));

    const resized = await harness.action("pane.resize", { ...target, columns: 100, rows: 30 });
    check("pane.resize on a pane with no agent", resized.outcome === "ok", JSON.stringify(resized.result ?? resized.reason));
    const before = stream.frames().length;
    stream.resize(90, 25);
    const geometry = await waitFor(() => stream.frames().slice(before).map((frame) => JSON.stringify(frame.geometry)).find((text) => text.includes("90")));
    check("the stream re-observes at a new size", geometry !== undefined, geometry ?? "no frame at the new width");

    await input(windows ? "1..200 | ForEach-Object { \"cairn-row-$_\" }\r" : "for n in $(seq 1 200); do echo cairn-row-$n; done\r");
    check("scrollback holds the first of 200 rows", await line("cairn-row-200") && await line("cairn-row-1"));

    await input(windows ? "gh auth status *> $null; echo \"cairn-gh=$LASTEXITCODE\"\r" : "gh auth status >/dev/null 2>&1; echo cairn-gh=$?\r");
    const gh = await waitFor(async () => /^cairn-gh=(\d+)/mu.exec(await read("recent", 100))?.[1]);
    check("gh auth status exits 0 in the pane", gh === "0", `exit ${gh ?? "unread"}`);

    await input(`echo "cairn-xdg=[${printEnvironment("XDG_CONFIG_HOME")}]"\r`);
    const xdg = await waitFor(async () => /^cairn-xdg=\[(.*)\]/mu.exec(await read("recent", 100))?.[1]);
    const own = process.env.XDG_CONFIG_HOME ?? "";
    check("this process sees the pane's XDG_CONFIG_HOME", xdg === own, `pane [${xdg ?? "unread"}] process [${own}]`);

    const closed = await harness.action("pane.close", target);
    check("pane.close", closed.outcome === "ok", JSON.stringify(closed.reason ?? ""));
    const ended = (paneId: string) => harness.feed().map((frame) => frame.event as { event: string; data?: { pane_id?: string } })
      .find((event) => (event.event === "pane.closed" || event.event === "pane.exited") && event.data?.pane_id === paneId)?.event;
    check("closing sends a pane-end event", await waitFor(() => ended(pane.paneId)) !== undefined, ended(pane.paneId) ?? "none");
    const after = await harness.action("terminal.list", { panes: [{ paneId: pane.paneId, terminalId: pane.terminalId }] });
    check("terminal.list reports the closed pane gone", JSON.stringify(after.result?.panes).includes("gone"));
    const { workspaces } = await harness.daemonClient.request(harness.nodeId, "workspace.list", {}, "workspace_list");
    const left = (workspaces as Frame[]).some((workspace) => workspace.workspace_id === pane.workspaceId);
    print(`INFO after closing its only pane, Herdr ${left ? "keeps" : "removes"} the workspace\n`);

    const second = (await open()).pane;
    if (second !== undefined) {
      await harness.action("pane.input", { paneId: second.paneId, expectedTerminalId: second.terminalId, text: "exit\r" });
      check("exiting the shell sends a pane-end event", await waitFor(() => ended(second.paneId)) !== undefined, ended(second.paneId) ?? "none");
    }
  } finally {
    const { workspaces } = await harness.daemonClient.request(harness.nodeId, "workspace.list", {}, "workspace_list");
    for (const workspace of workspaces as Frame[]) {
      if (opened.includes(workspace.workspace_id as string)) {
        await harness.daemonClient.request(harness.nodeId, "workspace.close", { workspace_id: workspace.workspace_id }, "ok");
      }
    }
    await harness.stop();
    print(`${failures === 0 ? "ALL PASSED" : `${failures} FAILED`}\n`);
  }
  return failures === 0 ? 0 : 1;
}

if (import.meta.main) {
  // A lane's shell may already set this, which the installed connector's does not and a new pane never inherits.
  if (process.env.GH_CONFIG_DIR !== undefined) {
    delete process.env.GH_CONFIG_DIR;
    process.stdout.write("INFO dropped GH_CONFIG_DIR from this process before starting the connector\n");
  }
  process.exitCode = await runLive(await startHarness(), (text) => process.stdout.write(text));
}
