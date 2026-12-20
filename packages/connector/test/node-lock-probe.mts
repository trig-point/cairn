#!/usr/bin/env node
/** A child-process probe verifies that `BEGIN IMMEDIATE` excludes a competing connector process. */
import { acquireNodeLock, NodeLockUnavailableError } from "../src/actions/node-lock.ts";
import { recordConnectorProcess } from "../src/restart.ts";

const [mode, stateRoot, nodeId] = process.argv.slice(2);
if (
  mode === undefined
  || stateRoot === undefined
  || nodeId === undefined
  || !["hold", "hold-with-record", "try"].includes(mode)
) {
  process.stderr.write("usage: node-lock-probe.mts <hold|hold-with-record|try> <stateRoot> <nodeId>\n");
  process.exit(2);
}

const lockMode: string = mode;
const lockStateRoot: string = stateRoot;
const lockNodeId: string = nodeId;

async function main(): Promise<void> {
  const lock = await acquireNodeLock({
    stateRoot: lockStateRoot,
    nodeId: lockNodeId,
    onCompromised: (error) => {
      process.stdout.write(`compromised:${error.message}\n`);
    },
  });
  if (lockMode === "hold-with-record") {
    const entrypoint = process.argv[1];
    if (entrypoint === undefined) {
      throw new Error("node-lock probe has no entrypoint argument");
    }
    await recordConnectorProcess(lock, entrypoint);
  }
  process.stdout.write("acquired\n");
  if (lockMode === "try") {
    await lock.release();
    process.stdout.write("released\n");
    return;
  }
  setInterval(() => undefined, 1_000_000);
  await new Promise<void>(() => undefined);
}

try {
  await main();
} catch (error: unknown) {
  if (error instanceof NodeLockUnavailableError) {
    process.stdout.write("elocked\n");
  } else {
    process.stdout.write("failed\n");
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 1;
  }
}
