import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { isAlive, waitFor } from "./processes.mts";

function processIsAlive(pid: number): boolean {
  if (process.platform !== "win32") return isAlive(pid);
  const probe = spawnSync("powershell.exe", ["-NoProfile", "-Command", `if(Get-Process -Id ${pid} -ErrorAction SilentlyContinue){exit 1}else{exit 0}`], { windowsHide: true });
  assert.equal(probe.error, undefined);
  assert.ok(probe.status === 0 || probe.status === 1);
  return probe.status === 1;
}

export type ProcessTreeMode = "cleanup" | "ignore" | "ignore-tree" | "early-root" | "escaped-pipe";
type Message = { event: string; pid: number; eof?: boolean; signals?: string[]; descendant?: number };

/**
 * A process tree that reports its pids over a socket. With `mode`, the root also takes commands from the test
 * and reports stdin EOF and signals, which the cooperative-cancel tests need.
 */
export async function setupProcessTree(context: TestContext, options: { ignoreSigterm?: boolean; mode?: ProcessTreeMode; inheritOutput?: boolean } = {}) {
  const server = createServer();
  const events = new EventEmitter();
  const sockets: Socket[] = [];
  const identities: number[] = [];
  const messages: Message[] = [];
  let interrupted = false;
  let exited = false;
  context.after(async () => {
    interrupted = true;
    for (const pid of identities) {
      try { process.kill(pid, "SIGKILL"); }
      catch (error) { assert.ok(error instanceof Error && "code" in error && error.code === "ESRCH"); }
    }
    if (options.mode !== undefined) for (const pid of identities) await waitFor(() => Promise.resolve(!isAlive(pid) ? true : undefined), `fixture ${pid} to stop`);
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const connected = new Promise<void>((resolve) => {
    server.on("connection", (socket) => {
      sockets.push(socket);
      const reset = (error: Error): void => { assert.ok((interrupted || options.mode !== undefined) && (error as NodeJS.ErrnoException).code === "ECONNRESET"); };
      socket.on("error", reset);
      createInterface({ input: socket }).on("error", reset).on("line", (line) => {
        const message = JSON.parse(line) as Message;
        messages.push(message);
        for (const pid of [message.pid, message.descendant]) if (pid !== undefined && !identities.includes(pid)) identities.push(pid);
        events.emit("message");
        if (options.mode === undefined && identities.length === 2) resolve();
      });
      socket.on("close", () => { exited = true; events.emit("message"); });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const socketCode = `${options.ignoreSigterm ? "process.on('SIGTERM',()=>{});" : ""}import net from 'node:net'; const socket=net.connect(${address.port},'127.0.0.1',()=>socket.write(JSON.stringify({event:'identity',pid:process.pid})+'\\n'));`;
  const treeProgram = `${socketCode} import {spawn} from 'node:child_process'; spawn(process.execPath,['--input-type=module','-e',${JSON.stringify(socketCode)}],{stdio:${options.inheritOutput ? "['ignore',process.stdout,process.stderr]" : "'ignore'"},windowsHide:true});`;
  const controlledProgram = `
import {connect} from 'node:net'; import {createInterface} from 'node:readline'; import {spawn} from 'node:child_process';
let eof=false; const signals=[]; let descendant;
const socket=connect(${address.port},${JSON.stringify(address.address)});
const send=event=>socket.write(JSON.stringify({event,pid:process.pid,eof,signals,descendant:descendant?.pid})+'\\n');
for(const signal of ['SIGTERM','SIGINT','SIGHUP']) process.on(signal,()=>signals.push(signal));
const leave=()=>process.stdout.write('final-report\\n',()=>{socket.end();process.exit(0)});
const mode=${JSON.stringify(options.mode)};
socket.on('connect',()=>{
  if(mode==='early-root'||mode==='escaped-pipe'||mode==='ignore-tree') {
    descendant=spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});process.stdin.resume();setInterval(()=>{},2147483647)'],{detached:mode==='escaped-pipe',stdio:mode==='escaped-pipe'?['ignore',process.stdout,process.stderr]:'ignore',windowsHide:true});
    descendant.on('spawn',()=>{send('ready');if(mode==='escaped-pipe')leave()});
  } else send('ready');
});
process.stdin.on('end',()=>{eof=true;send('eof');if(mode==='early-root')leave()});process.stdin.resume();
createInterface({input:socket}).on('line',command=>{
  if(command==='finish')leave();
  else if(command==='progress')process.stdout.write('progress-record\\n',()=>send(command));
  else if(command==='overflow')process.stdout.write('x'.repeat(4096)+'later-report\\n',()=>send(command));
  else send(command);
});`;
  const next = async (event: string): Promise<Message> => {
    for (;;) {
      const message = messages.find((candidate) => candidate.event === event);
      if (message !== undefined) return message;
      assert.equal(exited, false, `child closed before ${event}`);
      await once(events, "message");
    }
  };
  let checkpointNumber = 0;
  const checkpoint = async (): Promise<Message> => {
    const event = `checkpoint-${checkpointNumber++}`;
    sockets[0]!.write(`${event}\n`);
    return next(event);
  };
  return {
    program: options.mode === undefined ? treeProgram : controlledProgram,
    connected,
    messages,
    next,
    checkpoint,
    send: (command: string) => sockets[0]!.write(`${command}\n`),
    noSignals: async () => { await checkpoint(); const reading = await checkpoint(); assert.deepEqual(reading.signals, []); return reading; },
    assertStopped: () => { for (const pid of identities) assert.equal(processIsAlive(pid), false, `process ${pid} still alive after capture settled`); },
    assertRunning: () => { for (const pid of identities) assert.doesNotThrow(() => process.kill(pid, 0)); },
    expectInterruption: () => { interrupted = true; },
    waitForStopped: () => waitFor(() => Promise.resolve(identities.every((pid) => !processIsAlive(pid)) ? true : undefined), "setup tool process tree to stop"),
  };
}
