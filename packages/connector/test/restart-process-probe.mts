import { createConnection } from "node:net";
import { acquireNodeLock } from "../src/actions/node-lock.ts";
import { recordConnectorProcess } from "../src/restart.ts";

const stateRoot = process.argv[2];
const nodeId = process.argv[3];
if (stateRoot === undefined || nodeId === undefined) {
  throw new Error("restart process probe needs a state root and node id");
}

const acquiredNodeLock = await acquireNodeLock({
  stateRoot,
  nodeId,
  onCompromised: (error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  },
});
const pipePath = process.argv[4];
const nodeLock = await recordConnectorProcess(acquiredNodeLock, process.argv[1] ?? "", process.pid,
  pipePath === undefined ? undefined : () => Promise.resolve({ startTime: new Date(performance.timeOrigin).toISOString(), commandLine: process.argv.join(" ") }));
process.once("SIGTERM", () => {
  void nodeLock.release().then(() => {
    process.stdout.write("stopped\n");
    process.exit(0);
  });
});
process.stdin.resume();
process.stdout.write("ready\n");
if (pipePath !== undefined) {
  const notice = createConnection(pipePath);
  notice.once("connect", () => notice.write("ready\n"));
}
