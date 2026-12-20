import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type UninstallContext } from "../src/uninstall-plan.ts";
import { stopUninstallMux } from "../src/uninstall-mux.ts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
// Direct imports keep these cases in the Windows PR selection when uninstall sources change.
import "../src/herdr-signing/mac-tools.ts";
import "../src/install-shared-types.ts";
import "../src/model-gateway-install.ts";
import "../src/uninstall-mcp.ts";
import "../src/uninstall-legacy-corpus.ts";
import "../src/uninstall-gateway.ts";
import "../src/model-gateway-runtime.ts";
import "../src/uninstall-bootstrap.ts";
import "../src/snapshot-key-marker.ts";
import "../src/host-install-materials.ts";
import "../src/corpus-init.ts";
import "../src/uninstall-services.ts";
import "../src/outside-command.ts";
import "../src/setup-command-runner.ts";
import "../src/uninstall-command.ts";
import "../src/uninstall-receipt.ts";
import { sandbox, uninstall, put, entryAt } from "./support/uninstall-fixture.mts";

void test("CAI-3904: uninstall stops mux processes before removal or names the refusal", async () => {
  for (const outcome of ["stopped", "term", "stuck", "client"] as const) await sandbox(async fixture => {
    const pin = join(fixture.paths.home, ".local/share/cairn/tools/mcp-mux/0.31.0/darwin-arm64/mcp-mux");
    const node = join(fixture.paths.home, ".local/share/cairn/tools/node/bin/node");
    const namespace = join(fixture.paths.home, ".cm", "0123abcd");
    await mkdir(namespace, { recursive: true, mode: 0o700 });
    await put(join(namespace, "mcp-mux-muxd.ctl.sock"), "socket fixture");
    await put(pin, "pinned executable fixture");
    const row = (pid: number, parent: number, started: string, path: string) => `${String(pid)} ${String(parent)} ${String(process.getuid?.() ?? 0)} Wed Nov 11 ${started} 2026 ${path}\n`;
    const client = outcome === "client" ? row(7865, 9999, "12:00:04", pin) : "";
    const initial = row(7861, 1, "12:00:00", pin) + row(7862, 7861, "12:00:01", node) + client;
    const systemRows = "13097     1    -2 Fri Nov 13 10:08:51 2026     /usr/libexec/dhcp6d\n"
      + "71813     1    -2 Tue Oct 13 23:52:13 2026     /usr/sbin/distnoted\n";
    let active = true; let stopped = false; let replaced = false; let clock = 0;
    const events: string[] = [];
    const done = (stdout: string, code = 0) => ({ code, stdout, stderr: "" });
    const observe = (ceilingMs?: number) => {
      events.push("observe");
      if (stopped && outcome === "stopped") active = false;
      if (outcome === "stuck" && ceilingMs === 1) throw new Error("tool-hung /bin/ps");
      if (stopped) clock += 5_000;
      const reused = outcome === "term" ? row(7863, 7861, stopped ? "12:01:02" : "12:00:02", node) : "";
      const running = stopped && outcome === "client" ? (replaced ? row(7866, 1, "12:00:05", pin) : client) : initial + reused + (stopped ? row(7864, 7861, "12:00:03", node) : "");
      return done(systemRows + (active ? running : row(9999, 1, "12:00:00", "/bin/other")));
    };
    const run: NonNullable<UninstallContext["muxTools"]> = async request => {
      if (request.program === "/bin/ps") return observe(request.ceilingMs);
      if (request.program === "/bin/kill") {
        assert.ok(await entryAt(pin), "tools remain until every process exits");
        assert.equal(events.at(-1), "observe", "identity is checked immediately before each signal");
        assert.deepEqual(request.arguments, ["-TERM", request.arguments[1]]);
        assert.ok(["7861", "7862", "7864", "7865", "7866"].includes(request.arguments[1]!), "a reused PID or agent CLI is never signalled");
        events.push(`term ${request.arguments[1]!}`);
        if (request.arguments[1] === "7865") replaced = true;
        if (outcome === "stuck") clock += 30_001; else if (["7864", "7866"].includes(request.arguments[1]!)) active = false;
        return done("", outcome === "stuck" ? 1 : 0);
      }
      assert.ok(request.arguments.includes(`TMPDIR=${namespace}`));
      if (request.arguments.at(-1) === "status") return done(active ? JSON.stringify({ daemon: true, pid: 7861 }) : "null");
      assert.deepEqual(request.arguments.slice(-3), [pin, "stop", "--force"]);
      for (const path of [pin, fixture.paths.recordPath]) assert.ok(await entryAt(path), "stop precedes file removal");
      events.push("stop"); stopped = true;
      return done("", ["stopped", "client"].includes(outcome) ? 0 : 1);
    };
    assert.equal(await uninstall(fixture, { muxTools: run, muxNow: () => clock }), outcome === "stuck" ? 1 : 0, fixture.output.join("\n"));
    if (outcome === "stuck") {
      for (const path of [pin, fixture.paths.recordPath]) assert.ok(await entryAt(path));
      assert.ok(fixture.output.some(line => line.includes(`pid 7861 ${pin}`) && line.includes(`pid 7862 ${node}`)));
      for (const line of ["Cairn uninstall completed.", "Stopped the mcp-mux daemon and its servers.", "Stopped Cairn MCP processes; agent sessions lose Cairn tools until restarted."]) assert.equal(fixture.output.includes(line), false);
    } else {
      assert.deepEqual(events.filter(event => event.startsWith("term")), outcome === "client" ? ["term 7865", "term 7866"] : outcome === "stopped" ? [] : ["term 7861", "term 7862", "term 7864"]);
      const stoppedLine = fixture.output.findIndex(line => line.startsWith("Stopped"));
      assert.equal(fixture.output[stoppedLine], outcome === "client" ? "Stopped Cairn MCP processes; agent sessions lose Cairn tools until restarted." : "Stopped the mcp-mux daemon and its servers.");
      assert.ok(stoppedLine >= 0 && fixture.output.indexOf(`Removed ${join(fixture.paths.home, ".local/share/cairn/tools")}.`) > stoppedLine);
      assert.equal(await entryAt(pin), undefined);
      fixture.output.length = 0;
      await mkdir(namespace, { recursive: true, mode: 0o700 }); await put(join(namespace, "mcp-mux-muxd.ctl.sock"), "stale socket");
      await stopUninstallMux({ HOME: fixture.paths.home }, "darwin", line => fixture.output.push(line), run);
      assert.equal(fixture.output.some(line => line.includes("Stopped the mcp-mux")), false);
    }
  });
});

await finishTests();
