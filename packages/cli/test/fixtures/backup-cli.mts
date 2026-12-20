#!/usr/bin/env node
/*
 * The real `cairn backup` dispatch, supervisor, controller and worker processes, with test seams:
 * a fixed node identity and visibility answer, a step at which the worker starts a `sleep` child (or,
 * with CAIRN_TEST_CHILD=witness, a node child that ignores SIGTERM) and then blocks synchronously
 * (CAIRN_TEST_BLOCK_AT, where `first` means whichever step the worker reports first), a step at which
 * it starts a `sleep` child and carries on to finish normally (CAIRN_TEST_LINGER_AT), and a stepped
 * controller scheduler driven by a control file (CAIRN_TEST_CONTROL). Each process re-enters this
 * file, as `cairn` re-enters its bin.
 */
import childProcess, { spawn } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runBackupCommand } from "../../src/backup/commands.ts";
import { fileSteppedScheduler } from "./stepped-scheduler.mts";
import { processRecord } from "../support/processes.mts";

const blockAt = process.env.CAIRN_TEST_BLOCK_AT;
const lingerAt = process.env.CAIRN_TEST_LINGER_AT;
let firstStep = true;
const childKind = process.env.CAIRN_TEST_CHILD ?? "sleep";
const WITNESS_CODE = `process.on("SIGTERM", () => undefined); setInterval(() => undefined, 1 << 30);`;
const marker = process.env.CAIRN_TEST_MARKER ?? "";
const control = process.env.CAIRN_TEST_CONTROL;
const nodeId = process.env.CAIRN_TEST_NODE_ID ?? "test-node";
const argumentList = process.argv.slice(3);
const owners = process.env.CAIRN_TEST_OWNERS;
if (owners && process.platform !== "win32") {
  appendFileSync(owners, `${JSON.stringify(processRecord(process.pid, argumentList[0] ?? "supervisor"))}\n`);
}

function recordChild(pid: number | undefined, role = "member"): void {
  if (owners && pid !== undefined && process.platform !== "win32") appendFileSync(owners, `${JSON.stringify(processRecord(pid, role))}\n`);
}
if (owners && process.platform !== "win32" && argumentList[0] === "run") {
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = ((...argumentsList: Parameters<typeof spawn>) => {
    const child = Reflect.apply(originalSpawn, childProcess, argumentsList);
    if (argumentsList[1]?.includes("controller")) recordChild(child.pid, "controller");
    return child;
  }) as typeof spawn;
  syncBuiltinESMExports();
}

process.exitCode = await runBackupCommand(argumentList, {
  environment: process.env,
  platform: process.platform,
  wiring: { nodeProgram: process.execPath, nodeArguments: ["--disable-warning=ExperimentalWarning"], cliEntry: fileURLToPath(import.meta.url) },
  print: (line) => process.stdout.write(`${line}\n`),
  ...(argumentList[0] === "controller" && control !== undefined ? { controllerScheduler: fileSteppedScheduler(control, marker) } : {}),
  worker: {
    readNodeIdentity: () => Promise.resolve({ nodeId, canonicalNodeId: nodeId }),
    classifyVisibility: () => Promise.resolve("private"),
    beforeStep: (step) => {
      const isFirst = firstStep;
      firstStep = false;
      if (step === lingerAt) {
        const lingering = spawn("sleep", ["600"], { stdio: "ignore" });
        recordChild(lingering.pid);
        lingering.unref();
        appendFileSync(marker, `lingering ${String(process.pid)} ${String(lingering.pid)}\n`);
        return;
      }
      if (step !== blockAt && !(blockAt === "first" && isFirst)) return;
      const sleeper = childKind === "witness" ? spawn(process.execPath, ["-e", WITNESS_CODE], { stdio: "ignore" }) : spawn("sleep", ["600"], { stdio: "ignore" });
      recordChild(sleeper.pid);
      appendFileSync(marker, `blocked ${String(process.pid)} ${String(sleeper.pid)}\n`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    },
  },
});
