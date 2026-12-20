import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test from "node:test";
import { captureToolProcess } from "../src/setup-tool-process.ts";
import type { ToolProcessResult } from "../src/setup-tool-process-types.ts";
import { SteppedClock } from "./support/setup-clock.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";

await test("native Windows cooperative runner", { skip: process.platform !== "win32", timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-runner-job-"));
  const originalSpawn = childProcess.spawn; const spawnSyncBeforeMock = childProcess.spawnSync;
  const children: { child: ChildProcess; wrapper: boolean; kill: () => boolean; closed: Promise<unknown> }[] = [];
  const forceKills: boolean[] = []; const wrapperOptions: childProcess.SpawnOptions[] = [];
  const requests: string[][] = []; const visibility: (boolean | undefined)[] = [];
  let mode = ""; let ready = Promise.withResolvers<{ pid: number; descendant?: number; port?: number }>(); let eof = Promise.withResolvers<void>();
  context.mock.method(childProcess, "spawn", (...args: Parameters<typeof originalSpawn>) => {
    const wrapper = String(args[0]).endsWith("powershell.exe");
    if (wrapper && ((mode.startsWith("fallback") && mode !== "fallback-crash") || mode === "pre-marker")) {
      const options = args[2]; const environment = { ...options.env };
      const spec = JSON.parse(environment.CAIRN_TOOL_SPEC!) as { sha256: string }; spec.sha256 = "0".repeat(64);
      environment.CAIRN_TOOL_SPEC = JSON.stringify(spec); args[2] = { ...options, env: environment };
    }
    const child = originalSpawn(...args); const kill = () => childProcess.ChildProcess.prototype.kill.call(child);
    children.push({ child, wrapper, kill, closed: once(child, "close") });
    if (wrapper) wrapperOptions.push(args[2]);
    if (wrapper && mode === "fallback-crash") kill();
    context.diagnostic(`started ${wrapper ? "wrapper" : "helper"} PID ${String(child.pid)} mode ${mode}`);
    if (wrapper && mode === "force") child.kill = signal => {
      const killed = childProcess.ChildProcess.prototype.kill.call(child, signal); forceKills.push(killed); return killed;
    };
    if (wrapper && mode === "force-false") child.kill = () => false;
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const line = output.split("\n").find(value => value.startsWith('{"ready":'));
      if (line !== undefined) ready.resolve(JSON.parse(line) as { pid: number; descendant?: number; port?: number });
      if (output.includes("helper-eof")) eof.resolve();
    });
    if (wrapper && mode === "pre-marker") child.stderr?.once("data", () => ready.resolve({ pid: 0 }));
    return child;
  });
  context.mock.method(childProcess, "spawnSync", (...args: Parameters<typeof spawnSyncBeforeMock>) => {
    const argumentsList = args[1] as string[]; requests.push(argumentsList);
    visibility.push((args[2] as childProcess.SpawnSyncOptions).windowsHide);
    return spawnSyncBeforeMock(...args);
  });
  syncBuiltinESMExports();
  const sentinel = originalSpawn(process.execPath, ["-e", "require('node:net').createServer().listen(0,'127.0.0.1')"], { windowsHide: true, stdio: "ignore" });
  const sentinelClosed = once(sentinel, "close"); await once(sentinel, "spawn");
  const cleanup = () => {
    for (const entry of children) if (entry.child.exitCode === null && entry.child.signalCode === null) {
      if (!entry.wrapper && entry.child.pid !== undefined) spawnSyncBeforeMock(win32.join(process.env.SystemRoot!, "System32", "taskkill.exe"), ["/PID", String(entry.child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 1000 });
      entry.kill();
    }
    sentinel.kill();
  };
  context.signal.addEventListener("abort", cleanup, { once: true });
  const assertStopped = (identity: { pid: number; descendant?: number }): void => {
    for (const pid of [identity.pid, identity.descendant]) if (pid !== undefined) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  };
  const finishOverSocket = async (port: number): Promise<void> => {
    const socket = connect(port, "127.0.0.1");
    const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
    socket.on("error", error => { assert.equal((error as NodeJS.ErrnoException).code, "ECONNRESET"); });
    await closed;
  };
  try {
    for (const scenario of ["contained", "force", "force-false", "fallback-success", "fallback-failure", "fallback-cancel", "pre-marker", "timeout", "zero-grace", "overflow", "wrapper-killed", "fallback-crash", "survivors"]) {
      // eslint-disable-next-line sonarjs/cognitive-complexity -- the scenarios share one ordered check, from the force kill result to the helper, the descendant and the sentinel.
      await context.test(`Windows runner ${scenario}`, { skip: process.platform === "win32" && scenario === "force-false" ? "CAI-3467: force-false runner fixture times out" : false, timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS / 6 }, async () => {
        mode = scenario; ready = Promise.withResolvers(); eof = Promise.withResolvers();
        const clock = new SteppedClock(); const controller = new AbortController(); const captures: ToolProcessResult[] = [];
        const counter = join(directory, `${scenario}.txt`); const before = requests.length;
        const utility = new URL("../src/setup-stdin-cancel.ts", import.meta.url).href;
        const source = `import {listenForStdinCancel} from ${JSON.stringify(utility)}; import {appendFileSync} from 'node:fs'; import {spawn} from 'node:child_process'; import {createServer} from 'node:net';
appendFileSync(${JSON.stringify(counter)},process.pid+'\\n');
const mode=${JSON.stringify(scenario)}; const server=createServer(); let descendant;
const leave=()=>{
  dispose();
  server.close();
  process.stdout.write('final-report\\n',()=>process.exit(0));
};
const dispose=listenForStdinCancel(process.stdin,()=>{console.log('helper-eof');if(mode==='contained'||mode==='timeout')leave();else if(mode.startsWith('fallback'))throw Error('unexpected fallback EOF')});
server.on('connection',socket=>{
  socket.end();
  if(mode==='fallback-success'||mode==='fallback-crash')leave();
  else process.stdout.write('x'.repeat(8192));
});
server.listen(0,'127.0.0.1',()=>{
  if(!['fallback-success','fallback-failure','fallback-crash','pre-marker','zero-grace'].includes(mode)){
    descendant=spawn(process.execPath,['-e',"require('node:net').createServer().listen(0,'127.0.0.1')"],{windowsHide:true,detached:true,stdio:'ignore'});
    descendant.once('spawn',()=>{console.log(JSON.stringify({ready:true,pid:process.pid,descendant:descendant.pid}));if(mode==='overflow')process.stdout.write('x'.repeat(8192));if(mode==='survivors')leave()});
  }else{
    console.log(JSON.stringify({
      ready:true,pid:process.pid,
      port:server.address().port
    }));
  }
});`;
        const pending = captureToolProcess({ platform: "win32", architecture: "x64", environment: process.env, signal: controller.signal },
          process.execPath, ["--input-type=module", "-e", source], process.env,
          { cancelViaStdin: true, clock, timeoutMs: 500, killGraceMs: scenario === "zero-grace" ? 0 : 6000, maxOutputBytes: ["fallback-failure", "overflow"].includes(scenario) ? 1024 : 1024 * 1024, onResult: result => captures.push(result) });
        const outcome = pending.then(value => ({ value, error: undefined }), (error: Error) => ({ value: undefined, error }));
        if (scenario === "zero-grace") {
          assert.equal(await Promise.race([outcome.then(() => "settled"), ready.promise.then(() => "started")]), "settled");
          assert.match((await outcome).error!.message, /grace must exceed 5000/u);
          assert.equal(captures.length, 1); assert.equal(captures[0]!.containment, undefined);
          await assert.rejects(readFile(counter), { code: "ENOENT" });
          return;
        }
        const identity = await ready.promise;
        if (["fallback-failure", "fallback-success", "fallback-crash"].includes(scenario)) await finishOverSocket(identity.port!);
        if (scenario === "wrapper-killed") children.filter(entry => entry.wrapper).at(-1)!.kill();
        if (scenario === "timeout") clock.advance(500);
        if (["contained", "force", "force-false", "fallback-cancel", "pre-marker"].includes(scenario)) controller.abort();
        if (scenario === "contained" || scenario === "timeout" || scenario.startsWith("force")) await eof.promise;
        if (scenario.startsWith("force")) { clock.advance(5999); assert.doesNotThrow(() => process.kill(identity.pid, 0)); clock.advance(1); }
        const result = await outcome; assert.equal(captures.length, 1);
        for (const hidden of visibility.slice(before)) assert.equal(hidden, true);
        const output = captures[0]!;
        if (scenario === "pre-marker") assert.equal(output.containment, undefined);
        else assert.equal(output.containment, scenario.startsWith("fallback") ? "taskkill" : "job");
        if (scenario === "fallback-crash") {
          const options = wrapperOptions.at(-1)!;
          assert.deepEqual([options.detached, options.windowsHide, options.stdio], [false, true, ["pipe", "pipe", "pipe"]]);
        }
        if (scenario.startsWith("fallback")) assert.match(output.terminationDiagnostics!.join(" "), scenario === "fallback-crash" ? /Tool process containment unavailable:/u : /Tool process containment unavailable:.*asset digest mismatch/u);
        if (["fallback-success", "fallback-crash", "survivors"].includes(scenario)) { assert.equal(result.value!.exitCode, 0); assert.match(output.stdout, /final-report/u); }
        else assert.ok(result.error);
        if (scenario === "fallback-failure") { assert.match(result.error!.message, /output limit/u); assert.match(output.stdout, /ready/u); }
        if (scenario === "timeout") assert.match(result.error!.message, /timed out/u);
        if (scenario === "overflow") {
          assert.match(result.error!.message, /output limit/u); assert.equal(output.outputLimitExceeded, true); assert.equal(output.stdinCancelSent, false);
          assert.match(output.terminationDiagnostics!.join(" "), /job closed by terminating the wrapper \(unconfirmed\)/u);
        }
        if (scenario === "wrapper-killed") assert.match(output.terminationDiagnostics!.join(" "), /cleanup unconfirmed/u);
        if (scenario === "survivors") { assert.match(output.stdout, /final-report/u); assert.equal(output.terminationDiagnostics, undefined); }
        if (scenario === "contained" || scenario === "timeout") { assert.match(output.stdout, /helper-eof[\s\S]*final-report/u); assert.equal(output.terminationDiagnostics, undefined); }
        if (scenario.startsWith("force")) assert.match(output.terminationDiagnostics!.join(" "), /job closed by terminating the wrapper \(unconfirmed\)/u);
        if (scenario === "force") { assert.deepEqual(forceKills, [true]); assert.deepEqual(requests.slice(before), []); }
        if (scenario === "force-false") assert.deepEqual(requests.slice(before).map(request => request.filter(value => value !== String(children.at(-1)!.child.pid))), [["/PID", "/F"]]);
        if (scenario === "fallback-cancel") assert.ok(requests.slice(before).some(request => request.includes("/T")));
        if (scenario === "pre-marker") await assert.rejects(readFile(counter), { code: "ENOENT" });
        else { assert.equal((await readFile(counter, "utf8")).trim().split("\n").length, 1); assertStopped(identity); }
        assert.doesNotThrow(() => process.kill(sentinel.pid!, 0));
        context.diagnostic(JSON.stringify({ scenario, identity, output, failure: result.error?.message, sentinel: sentinel.pid, forceKills }));
      });
    }
  } finally {
    cleanup(); await Promise.all(children.map(entry => entry.closed)); await sentinelClosed;
    context.signal.removeEventListener("abort", cleanup); context.mock.restoreAll(); syncBuiltinESMExports();
    await rm(directory, { recursive: true, force: true });
  }
});
