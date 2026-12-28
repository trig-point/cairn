// The bundle's build machine makes a corpus, and a test machine restores it: a backup from another machine.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { CorpusClient } from "./corpus-client.mts";
import { redactStageError } from "./install-download.mts";
import { HANG_CEILING_MS } from "./processes.mts";

/** For one run of `cairn corpus restore`, on both systems. */
export const RESTORE_CEILING_MS = HANG_CEILING_MS;

type Digests = Readonly<Record<string, string>>;
export type CorpusRestoreRun = Readonly<{
  /** The folder with the driver bundle, which holds the backup and its digests. */
  drivers: string; configPath: string; environment: NodeJS.ProcessEnv;
  restore: (folder: string) => Promise<{ code: number; output: string }>;
  setup: () => Promise<void>; report: (line: string) => void | Promise<void>;
}>;

const BACKUP = "corpus-backup", DIGESTS = `${BACKUP}.sha256.json`;
const KNOWN = { path: "_global/personal/harbour.md", phrase: "tangerine ferry timetable" };
const IN_THE_WAY = "_inbox/in-the-way.md", WRITTEN = "written-after-restore.md";
// Artifact uploads skip names that start with a dot, so there are none here.
const DOCUMENTS: Digests = {
  "aidb-conventions.md": "# Conventions\n\nMade up for an install run.\n",
  [KNOWN.path]: `# Harbour\n\nThe ${KNOWN.phrase} hangs by the gate.\n`,
  "_global/personal/two words/ferry log.md": "# Ferry log\n\nLeft on time.\n",
  "_topics/harbour.md": "---\nslug: harbour\ntitle: Harbour\nstatus: active\n---\n\n# Harbour\n",
  "_inbox/draft.md": "# Draft\n\nNot read yet.\n",
  "_global/personal/long.md": `# Long\n\n${"One more line about the harbour.\n".repeat(20_000)}`,
};
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

export function writeCorpusBackup(drivers: string): void {
  for (const [path, text] of Object.entries(DOCUMENTS)) {
    const target = join(drivers, BACKUP, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  writeFileSync(join(drivers, DIGESTS), JSON.stringify(Object.fromEntries(Object.entries(DOCUMENTS).map(([path, text]) => [path, sha256(text)]))));
}

export async function digestFolder(folder: string): Promise<Digests> {
  const files = (await readdir(folder, { recursive: true, withFileTypes: true })).filter(entry => !entry.isDirectory());
  return Object.fromEntries(await Promise.all(files.map(async entry => {
    const path = join(entry.parentPath, entry.name);
    return [relative(folder, path).split(sep).join("/"), sha256(await readFile(path))] as const;
  })));
}

/** The first path whose digest differs between the two sides. */
const difference = (left: Digests, right: Digests) => [...new Set([...Object.keys(left), ...Object.keys(right)])].find(path => left[path] !== right[path]);

/** Restores the backup over this machine's empty corpus, sets up again, and uses the corpus the way an agent does. */
export async function proveCorpusRestore({ drivers, configPath, environment, restore: runRestore, setup, report }: CorpusRestoreRun): Promise<void> {
  const backup = join(drivers, BACKUP), listed = JSON.parse(await readFile(join(drivers, DIGESTS), "utf8")) as Digests;
  const config = JSON.parse(await readFile(configPath, "utf8")) as { sidecar?: { authToken?: string }; corpus: { authoringRoot: string }; connector: { corpusMcpHost: { nodePath: string; serverPath: string } } };
  const corpus = config.corpus.authoringRoot, blocker = join(corpus, IN_THE_WAY);
  // A stopped restore still says how far it came, and its own error stays the stage's.
  const restore = (folder: string) => runRestore(folder).catch(async (error: unknown) => {
    const { privateOutput } = error as { privateOutput?: unknown };
    try { if (typeof privateOutput === "string" && privateOutput.trim() !== "") await report(redactStageError(privateOutput.trim(), config.sidecar?.authToken)); }
    catch (unsaved) { console.error(`Restore lines not saved: ${unsaved instanceof Error ? unsaved.message : String(unsaved)}`); }
    throw error;
  });
  const requireRestored = async (mayAdd: boolean) => {
    const found = await digestFolder(corpus), wrong = mayAdd ? Object.keys(listed).find(path => found[path] !== listed[path]) : difference(found, listed);
    if (wrong !== undefined) throw new Error(`Restored corpus differs: ${wrong}`);
  };
  if (difference(await digestFolder(backup), listed) !== undefined) throw new Error("The backup didn't arrive whole");

  await mkdir(dirname(blocker), { recursive: true });
  await writeFile(blocker, "# In the way\n", { flag: "wx" });
  const before = await digestFolder(corpus), refused = await restore(backup);
  await report(refused.output.trim());
  if (refused.code !== 1 || !refused.output.includes("already holds documents")) throw new Error(`Restore beside a document exited ${refused.code}`);
  if (difference(before, await digestFolder(corpus)) !== undefined) throw new Error("A refused restore changed the corpus");
  await rm(blocker);

  const restored = await restore(backup);
  await report(restored.output.trim());
  if (restored.code !== 0) throw new Error(`Restore exited ${restored.code}: ${restored.output.trim()}`);
  await requireRestored(false);
  await setup();
  // Setup and the server can add their own files, so from here only the listed ones are compared.
  await requireRestored(true);
  await useCorpus(config.connector.corpusMcpHost, corpus, environment);
  if (difference(await digestFolder(backup), listed) !== undefined) throw new Error("The backup changed");
  await report(`Corpus restore: ${Object.keys(listed).length} files match, read, search and write work.`);
}

async function useCorpus(command: Readonly<{ nodePath: string; serverPath: string }>, corpus: string, environment: NodeJS.ProcessEnv): Promise<void> {
  const child = spawn(command.nodePath, [command.serverPath], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: {
    ...environment, AIDB_CORPUS_CONFIG: resolveHostInstallPaths(environment, "").publisherConfigPath, CAIRN_DISABLE_DENSE: "1" } });
  const closed = new Promise(resolve => { child.once("close", resolve); }), ended = new AbortController();
  let errors = "";
  child.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString(); });
  child.once("error", error => { ended.abort(error); });
  // A write fails when the server is gone, so `close` has the reason to report.
  child.stdin.on("error", () => undefined);
  child.once("close", code => { ended.abort(new Error(`it ended with ${String(code)}`)); });
  try {
    const client = new CorpusClient(child, AbortSignal.any([ended.signal, AbortSignal.timeout(HANG_CEILING_MS)]));
    await client.connect();
    if (!(await client.call("aidb_get", { relative_path: KNOWN.path })).includes(KNOWN.phrase)) throw new Error("a restored document can't be read");
    if (!(await client.call("aidb_search", { query: KNOWN.phrase })).includes(KNOWN.path)) throw new Error("a restored document can't be found");
    await client.call("aidb_write", { relative_path: WRITTEN, content: "# Written after the restore\n" });
    if ((await digestFolder(corpus))[`_inbox/${WRITTEN}`] === undefined) throw new Error("a new document wasn't written");
  } catch (caught) {
    const error: unknown = ended.signal.aborted ? ended.signal.reason : caught;
    throw new Error(`Corpus server: ${error instanceof Error ? error.message : String(error)} ${errors.trim().slice(-500)}`.trim(), { cause: caught });
  } finally { child.kill("SIGKILL"); await closed; }
}
