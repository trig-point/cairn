import { chmod } from "node:fs/promises";
import { resolve } from "node:path";
import { parseExistingConfig } from "@cairn/contract/config";
import { preflightCorpusHome } from "@cairn/contract/corpus-home-policy";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { parseCorpusConfig, shortHostnameAsync } from "@cairn/corpus-core/corpus-write-guard";
import { tryTakeRunLock } from "./backup/run-lock.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { corpusSite, type CorpusInitContext } from "./corpus-context.ts";
import { putCorpusInPlace, type CorpusPlaces } from "./corpus-in-place.ts";
import { refuseCorpusOverrides } from "./corpus-preflight.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { markInstallReceipt } from "./install-receipt-writes.ts";
import { requireNoMemberHandoff } from "./member-handoff-guard.ts";
import { readOptionalText } from "./optional-text.ts";

export const CORPUS_RESTORE_USAGE = "  cairn corpus restore <folder> (makes a backed-up corpus folder this host's corpus; the backup stays as it is)";

export async function runCorpusRestoreCommand(argumentsList: readonly string[], context: CorpusInitContext): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    const [folder] = argumentsList;
    if (argumentsList.length !== 1 || folder === undefined || folder === "" || folder.startsWith("-")) { context.print(CORPUS_RESTORE_USAGE); return exitCode = 2; }
    if (context.platform !== "darwin" && context.platform !== "win32") throw new Error("A corpus can be restored on macOS and Windows only.");
    await preflightCorpusHome(context.environment, context.platform);
    refuseCorpusOverrides(context.environment);
    const { lockPath } = resolveHostInstallPaths(context.environment, "");
    const lock = await tryTakeRunLock(lockPath, "cairn corpus restore");
    if (lock.kind !== "held") throw new Error(lock.kind === "busy" ? "Another Cairn setup or install is running." : `The install lock can't be taken: ${lock.message}`);
    try {
      await chmod(lockPath, 0o600);
      await requireNoMemberHandoff(context.environment);
      const { root, files } = await putCorpusInPlace(resolve(folder), await corpusPlaces(context.environment), context);
      await markInstallReceipt(corpusSite(context), "end");
      context.print(`Corpus ready: ${root} (${files} files)`);
      context.print("Next: cairn setup");
    } finally { lock.lock.release(); }
    return exitCode = 0;
  } catch (error) {
    context.print(`cairn corpus restore: ${error instanceof Error ? error.message : String(error)}`);
    return exitCode;
  } finally { await emitCommandRun("corpus-restore-command.ts", started, exitCode, context.environment); }
}

/** The places setup uses or will use; before the first setup there is no config, and setup puts its own machine name in the record. */
async function corpusPlaces(environment: NodeJS.ProcessEnv): Promise<CorpusPlaces> {
  const paths = resolveHostInstallPaths(environment, "");
  const text = await readOptionalText(paths.configPath);
  const config = text === undefined ? undefined : parseExistingConfig(text, paths.configPath);
  const problems: string[] = [];
  const { member } = await readInstallRecord(paths.recordPath, problems);
  if (problems.length > 0) throw new Error(problems.join("; "));
  const canonical = config?.corpus?.canonicalNodeId;
  if (member !== undefined || (canonical !== undefined && canonical !== config?.daemon.nodeId)) throw new Error("This machine is a member. Run this on the host.");
  const publisher = parseCorpusConfig(await readOptionalText(paths.publisherConfigPath) ?? "");
  return {
    root: config?.corpus?.authoringRoot ?? publisher?.canonical.authoringRoot ?? paths.authoringRoot,
    recordPath: paths.corpusBootstrapPath, publisherConfigPath: paths.publisherConfigPath,
    nodeId: config?.daemon.nodeId ?? await shortHostnameAsync(),
  };
}
