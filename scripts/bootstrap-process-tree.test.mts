import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import test, { type TestContext } from "node:test";
import { nativeRun } from "./bootstrap-tools.mts";
import { SCRIPT_TEST_HANG_CEILING_MILLISECONDS } from "./test-hang-ceiling.mts";

function cancellationListing(source: string, context: TestContext, identities: number[], inspection: boolean) {
  let listings = 0;
  let killedBeforeListing = false; const originalKill = process.kill.bind(process);
  if (source === "unobserved detached descendant") return { listing: () => {
    const result = spawnSync("/bin/ps", ["-axo", "pid=,ppid=,stat="], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.notEqual(result.stdout.trim(), "");
    // Keep this child unobserved even when the OS lists it before reparenting.
    return result.stdout.split("\n").filter((row) => !identities.includes(Number(row.trim().split(/\s+/u)[0]))).join("\n");
  }, wasGroupKilled: () => false };
  if (source === "abort") context.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => { if (pid < 0 && signal === "SIGKILL") killedBeforeListing = true; return originalKill(pid, signal); });
  const listing = source === "abort" && process.platform !== "win32" ? () => { assert.ok(killedBeforeListing, "Group kill must precede the first listing"); return spawnSync("/bin/ps", ["-axo", "pid=,ppid=,stat="], { encoding: "utf8" }).stdout; } : inspection ? () => {
    if (++listings === (source.startsWith("stop") ? 1 : 2)) throw new Error("Listing failed");
    return identities.map((pid) => `${pid} 0 R`).join("\n");
  } : undefined;
  return { listing, wasGroupKilled: () => killedBeforeListing };
}

function cancelTreeRun(source: string, inspection: boolean, controller: AbortController, interactive: boolean, getGrace: () => () => void, deadline: () => void, sockets: Socket[]): void {
  if (source === "abort" || inspection) { controller.abort("SIGTERM"); if (interactive) getGrace()(); }
  else if (source === "timeout") deadline();
  else for (const socket of sockets) socket.write("emit");
}

function assertTerminatedProcesses(identities: number[]): void {
  for (const pid of identities) {
    if (process.platform === "win32") {
      const probe = spawnSync("powershell.exe", ["-NoProfile", "-Command", `if(Get-Process -Id ${pid} -ErrorAction SilentlyContinue){exit 1}else{exit 0}`], { windowsHide: true });
      assert.equal(probe.status, 0, `Process ${pid} is still running`);
    } else {
      const probe = spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
      assert.ok(probe.status === 1 || (probe.status === 0 && probe.stdout.trim().startsWith("Z")), `Process ${pid} is still running: ${probe.stdout}`);
    }
  }
}

void test("cancelling a build terminates its child process tree before settling", { timeout: SCRIPT_TEST_HANG_CEILING_MILLISECONDS }, async (parentContext) => {
  for (const source of ["abort", "timeout", "output", "stop interactive", "force interactive", "stop build", "force build", "timeout inspection"]) await parentContext.test(source, async (context) => {
    const server = createServer();
    const controller = new AbortController();
    const interactive = source.endsWith("interactive"); const inspection = source.includes(" ");
    let grace: () => void = () => { assert.fail("Grace was not armed"); };
    let cancelling = false;
    let deadline: () => void = () => { assert.fail("Run deadline was not armed"); };
    const clock = { set: (callback: () => void, milliseconds: number) => { if (milliseconds === 30_000) deadline = callback; if (milliseconds === 6_000) grace = callback; return {}; }, clear: () => {} };
    const identities: number[] = [];
    const sockets: Socket[] = [];
    context.after(() => {
      controller.abort();
      for (const pid of identities) {
        try { process.kill(pid, "SIGKILL"); }
        catch (error) { assert.ok(error instanceof Error && "code" in error && error.code === "ESRCH"); }
      }
      for (const socket of sockets) socket.destroy();
      server.close();
    });
    const connected = new Promise<void>((accept) => {
      server.on("connection", (socket) => {
        sockets.push(socket);
        socket.on("error", (error: NodeJS.ErrnoException) => { assert.ok(cancelling && error.code === "ECONNRESET"); });
        socket.once("data", (data: Buffer) => { identities.push(Number(data.toString())); if (identities.length === (inspection ? 1 : 2)) accept(); });
      });
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); assert.ok(address !== null && typeof address !== "string");
    const socketCode = `import net from 'node:net'; const socket=net.connect(${address.port},'127.0.0.1',()=>socket.write(String(process.pid)));`;
    const program = `process.on('SIGINT',()=>{}); ${socketCode} socket.on('data',()=>process.stdout.write('x'.repeat(1048577))); ${inspection ? "" : `import {spawn} from 'node:child_process'; spawn(process.execPath,['--input-type=module','-e',${JSON.stringify(socketCode)}],{stdio:'ignore',windowsHide:true});`}`;
    const listingState = cancellationListing(source, context, identities, inspection);
    const pending = nativeRun(controller.signal, clock, listingState.listing)(process.execPath, ["--input-type=module", "-e", program], interactive);
    const rejection = assert.rejects(pending, inspection ? (error: Error) => {
      assert.match(error.message, /Cannot verify child processes/u);
      if (source === "timeout inspection") assert.match(error.message, /could not finish \(timeout\)/u);
      for (const pid of identities) { assert.ok(error.message.includes(String(pid))); assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }); }
      return true;
    } : /could not finish|did not finish|output limit/u);
    await connected;
    for (const pid of identities) assert.doesNotThrow(() => process.kill(pid, 0));
    cancelling = true;
    if (source === "timeout inspection") deadline();
    else cancelTreeRun(source, inspection, controller, interactive, () => grace, deadline, sockets);
    await rejection;
    if (source === "abort" && process.platform !== "win32") assert.ok(listingState.wasGroupKilled());
    assertTerminatedProcesses(identities);
  });
});
