#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { digestFolder, proveCorpusRestore, writeCorpusBackup } from "../support/install-corpus-restore.mts";
import { commandEnd } from "../support/install-download.mts";
import { HANG_CEILING_MS } from "../support/processes.mts";

/** Answers like the installed corpus server, from the folder named by AIDB_CORPUS_CONFIG, and ignores a polite stop. */
const SERVER = `
import { createInterface } from "node:readline"; import { readFileSync, writeFileSync, readdirSync } from "node:fs"; import { join } from "node:path";
process.on("SIGTERM", () => {}); setInterval(() => {}, 60_000);
const root = JSON.parse(readFileSync(process.env.AIDB_CORPUS_CONFIG, "utf8")).canonical.authoringRoot;
const tools = {
  aidb_get: ({ relative_path }) => readFileSync(join(root, relative_path), "utf8"),
  aidb_search: ({ query }) => readdirSync(root, { recursive: true }).map(path => path.replaceAll("\\\\", "/")).filter(path => path.endsWith(".md") && readFileSync(join(root, path), "utf8").includes(query)).join("\\n") || "No matches",
  aidb_write: ({ relative_path, content }) => { writeFileSync(join(root, "_inbox", relative_path), content); return "staged"; },
};
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "tools/call" ? { content: [{ type: "text", text: tools[params.name](params.arguments) }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;
/** The same server with one tool that answers but does nothing. */
const serverWithout = (tool: string) => SERVER.replace("createInterface({ input", `tools.${tool} = () => "nothing";\ncreateInterface({ input`);

type Machine = Readonly<{ corpus: string; backup: string; lines: string[]; setups: string[]; prove: (restore: Restore, setup?: (corpus: string) => Promise<void>) => Promise<void> }>;
type Server = Readonly<{ source?: string; nodePath?: string }>;
type Restore = (folder: string, corpus: string) => Promise<{ code: number; output: string }>;
const REFUSED = { code: 1, output: "cairn corpus restore: the corpus already holds documents, such as _inbox/in-the-way.md. Nothing was changed." };

/** What the command promises: refuse beside a document, otherwise copy the folder. */
const honest: Restore = async (folder, corpus) => {
  if ((await digestFolder(corpus))["_inbox/in-the-way.md"] !== undefined) return REFUSED;
  await cp(folder, corpus, { recursive: true });
  return { code: 0, output: `Corpus ready: ${corpus}` };
};

async function withMachine(body: (machine: Machine) => Promise<void>, { source = SERVER, nodePath = process.execPath }: Server = {}): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-restore-stage-")));
  try {
    const corpus = join(root, "home", "authoring"), configPath = join(root, "home", "config.json"), publisher = join(root, "home", ".config", "aidb-corpus", "config.json");
    const serverPath = join(root, "server.mjs"), lines: string[] = [], setups: string[] = [];
    await mkdir(join(corpus, "_inbox"), { recursive: true });
    await mkdir(dirname(publisher), { recursive: true });
    await writeFile(serverPath, source);
    await writeFile(publisher, JSON.stringify({ canonical: { authoringRoot: corpus } }));
    await writeFile(configPath, JSON.stringify({ sidecar: { authToken: "made-up-token" }, corpus: { authoringRoot: corpus }, connector: { corpusMcpHost: { nodePath, serverPath } } }));
    writeCorpusBackup(root);
    await body({ corpus, backup: join(root, "corpus-backup"), lines, setups, prove: (restore, setup) => proveCorpusRestore({
      drivers: root, configPath, environment: { ...process.env, HOME: join(root, "home"), USERPROFILE: join(root, "home") },
      restore: folder => restore(folder, corpus), setup: async () => { setups.push("setup"); await setup?.(corpus); }, report: line => { lines.push(line); },
    }) });
  } finally { await rm(root, { recursive: true, force: true }); }
}

void test("the made-up corpus is listed whole and has no name that an artifact upload leaves out", () => withMachine(async ({ backup }) => {
  const listed = JSON.parse(await readFile(`${backup}.sha256.json`, "utf8")) as Record<string, string>;
  assert.ok(Object.keys(listed).length >= 5);
  assert.deepEqual(await digestFolder(backup), listed);
  assert.deepEqual(Object.keys(listed).filter(path => path.split("/").some(name => name.startsWith("."))), []);
}));

void test("a restored corpus passes: refused beside a document, whole, set up again, then read, searched and written", { timeout: HANG_CEILING_MS }, () => withMachine(async ({ corpus, lines, setups, prove }) => {
  await prove(honest);
  assert.deepEqual(setups, ["setup"]);
  assert.ok(lines.includes(REFUSED.output) && lines.includes(`Corpus ready: ${corpus}`), lines.join("\n"));
  assert.match(lines.at(-1)!, /^Corpus restore: \d+ files match, read, search and write work\.$/u);
  assert.equal((await digestFolder(corpus))["_inbox/in-the-way.md"], undefined);
}));

void test("a restore that doesn't keep its promise fails the stage by name", { timeout: HANG_CEILING_MS }, async context => {
  const cases: readonly Readonly<{ name: string; says: RegExp; restore?: Restore; setup?: (corpus: string) => Promise<void>; server?: Server }>[] = [
    { name: "a file is missing", says: /Restored corpus differs: _topics\/harbour\.md$/u,
      restore: async (folder, corpus) => { const result = await honest(folder, corpus); if (result.code === 0) await rm(join(corpus, "_topics", "harbour.md")); return result; } },
    { name: "a file is changed", says: /Restored corpus differs: _topics\/harbour\.md$/u,
      restore: async (folder, corpus) => { const result = await honest(folder, corpus); if (result.code === 0) await writeFile(join(corpus, "_topics", "harbour.md"), "Other.\n"); return result; } },
    { name: "a file is added", says: /Restored corpus differs: added\.md$/u,
      restore: async (folder, corpus) => { const result = await honest(folder, corpus); if (result.code === 0) await writeFile(join(corpus, "added.md"), "x"); return result; } },
    { name: "it doesn't refuse beside a document", says: /Restore beside a document exited 0/u,
      restore: async (folder, corpus) => { await cp(folder, corpus, { recursive: true }); return { code: 0, output: "Corpus ready" }; } },
    { name: "it refuses but changes the corpus", says: /A refused restore changed the corpus$/u,
      restore: async (folder, corpus) => { const result = await honest(folder, corpus); if (result.code === 1) await writeFile(join(corpus, "left-over.md"), "x"); return result; } },
    { name: "it refuses every time", says: /Restore exited 1: .*already holds documents/u, restore: () => Promise.resolve(REFUSED) },
    { name: "it changes the backup", says: /The backup changed$/u,
      restore: async (folder, corpus) => { const result = await honest(folder, corpus); if (result.code === 0) await writeFile(join(folder, "added.md"), "x"); return result; } },
    { name: "setup changes a file", says: /Restored corpus differs: _topics\/harbour\.md$/u, setup: corpus => writeFile(join(corpus, "_topics", "harbour.md"), "Other.\n") },
    { name: "the server can't read", says: /^Corpus server: a restored document can't be read/u, server: { source: serverWithout("aidb_get") } },
    { name: "the server can't search", says: /^Corpus server: a restored document can't be found/u, server: { source: serverWithout("aidb_search") } },
    { name: "the server doesn't write", says: /^Corpus server: a new document wasn't written/u, server: { source: serverWithout("aidb_write") } },
    { name: "the server ends at once", says: /^Corpus server: it ended with 1 .*no such table/su, server: { source: 'throw "no such table";' } },
    { name: "the server's program is missing", says: /^Corpus server: spawn .*no-node ENOENT$/u, server: { nodePath: join(tmpdir(), "no-node") } },
  ];
  for (const { name, says, restore = honest, setup, server } of cases) await context.test(name, () => withMachine(({ prove }) => assert.rejects(prove(restore, setup), { message: says }), server));
});

void test("a restore that is stopped leaves its printed lines, without the token, and its own error", { timeout: HANG_CEILING_MS }, () => withMachine(async ({ lines, setups, prove }) => {
  const stop = new AbortController();
  const failure = await prove(async (folder, corpus) => {
    if ((await digestFolder(corpus))["_inbox/in-the-way.md"] !== undefined) return REFUSED;
    // Prints one line and then hangs, as a restore does at its limit.
    const child = spawn(process.execPath, ["-e", 'console.error("Copying 6 files, made-up-token"); setInterval(() => {}, 60_000)'], { stdio: ["ignore", "pipe", "pipe"], signal: stop.signal, windowsHide: true });
    const ended = commandEnd(child);
    child.stderr.once("data", () => { stop.abort(); });
    return { code: 0, output: (await ended).output };
  }).then(() => assert.fail("a stopped restore passed"), (error: unknown) => error as Error);
  assert.deepEqual([failure.name, failure.message], ["AbortError", "The operation was aborted"]);
  assert.deepEqual(lines, [REFUSED.output, "Copying 6 files, [REDACTED]"]);
  assert.deepEqual(setups, []);
}));

void test("a stopped restore keeps its own error when its lines can't be saved", { timeout: HANG_CEILING_MS }, () => withMachine(async ({ lines, prove }) => {
  const stopped = Object.assign(new Error("The operation was aborted"), { privateOutput: "Copying 6 files" });
  await assert.rejects(prove(async (folder, corpus) => {
    if ((await digestFolder(corpus))["_inbox/in-the-way.md"] !== undefined) return REFUSED;
    lines.push = () => { throw new Error("no space left"); };
    throw stopped;
  }), error => error === stopped);
}));
