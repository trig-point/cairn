import filesystem, { rename } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";

export type BreakPoint = "second-file" | "before-set-aside" | "before-move" | "after-move" | "before-record";
export type RestoreWork = Readonly<{ backup: string; environment: NodeJS.ProcessEnv; platform: NodeJS.Platform; recordPath: string; stopAt: BreakPoint }>;

const { backup, environment, platform, recordPath, stopAt } = workerData as RestoreWork;

// Keeps the thread alive at its point until the test ends it.
parentPort!.on("message", () => undefined);

/** Reports the point and never settles there, so nothing after it runs: no cleanup, no release of a lock. */
async function reached(point: BreakPoint): Promise<void> {
  if (point !== stopAt) return;
  parentPort!.postMessage(point);
  await new Promise<never>(() => undefined);
}

const nativeOpen = filesystem.open;
let copied = 0;
filesystem.open = (async (...parameters: Parameters<typeof nativeOpen>) => {
  if (String(parameters[0]).includes(".cairn-corpus-restore-") && ++copied === 2) await reached("second-file");
  return nativeOpen(...parameters);
});
syncBuiltinESMExports();

const { runCorpusRestoreCommand } = await import("../../src/corpus-restore-command.ts");
const { exclusiveCorpusMove } = await import("../../src/corpus-files.ts");
const { createCorpusWriteOperations } = await import("../../src/corpus-init.ts");
const operations = platform === "win32" ? createCorpusWriteOperations(platform) : nodeConfigWriteOperations;
const beforeRecord = (target: string) => target === recordPath ? reached("before-record") : Promise.resolve();

const output: string[] = [];
const exitCode = await runCorpusRestoreCommand([backup], {
  environment, platform, repositoryRoot: "/unused", print: line => { output.push(line); },
  writeOperations: { ...operations,
    commitReplacing: async (temporary, target, baseline) => { await beforeRecord(target); await operations.commitReplacing(temporary, target, baseline); },
    commitWithoutReplacing: async (temporary, target, baseline) => { await beforeRecord(target); await operations.commitWithoutReplacing(temporary, target, baseline); } },
  async move(source, destination) {
    const placesCopy = source.includes(".cairn-corpus-restore-");
    await reached(placesCopy ? "before-move" : "before-set-aside");
    await (process.platform === "linux" ? rename(source, destination) : exclusiveCorpusMove(source, destination, platform));
    if (placesCopy) await reached("after-move");
  },
});
parentPort!.postMessage(`finished without reaching ${stopAt}: ${exitCode} ${output.join(" ")}`);
