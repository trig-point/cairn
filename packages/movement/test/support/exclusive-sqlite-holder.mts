import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const exclusiveChildScriptPath = fileURLToPath(
  new URL("../claim-mutex-exclusive-child.mts", import.meta.url),
);

export interface ExclusiveSqliteHolder {
  readonly child: ChildProcessWithoutNullStreams;
  readonly holderPid: Promise<number>;
}

export function startExclusiveSqliteHolder(databasePath: string): ExclusiveSqliteHolder {
  const child = spawn(process.execPath, [exclusiveChildScriptPath, databasePath], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const outputLines = createInterface({ input: child.stdout });
  const holderPid = new Promise<number>((resolveHolderPid, rejectHolderPid) => {
    outputLines.once("line", (line) => {
      const parsedPid = Number(line);
      if (!Number.isSafeInteger(parsedPid) || parsedPid <= 0) {
        rejectHolderPid(new Error(`exclusive SQLite child printed an invalid pid: ${line}`));
        return;
      }
      resolveHolderPid(parsedPid);
    });
    child.once("error", rejectHolderPid);
    child.once("exit", (code, signal) => {
      rejectHolderPid(new Error(`exclusive SQLite child exited before acquiring: ${code ?? signal}`));
    });
  });
  return { child, holderPid };
}

export async function releaseExclusiveSqliteHolder(
  child: ChildProcessWithoutNullStreams,
): Promise<void> {
  child.stdin.end("release\n");
  if (child.exitCode !== null || child.signalCode !== null) return;
  await once(child, "exit");
}
