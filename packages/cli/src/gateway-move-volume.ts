/** What runs in a throwaway container of a gateway's own image to read a volume. Nothing here writes into one. */
import { randomUUID } from "node:crypto";
import type { ModelBalancerId } from "@cairn/contract/config";
import { customCodexImageIdSchema } from "@cairn/contract/host-move-view";
import { removeThrowaway, type GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { moveLabel, removeOwnedContainer } from "./gateway-move-plan.ts";
import { GATEWAY_STORES } from "./gateway-move-items.ts";
import { PackProblem } from "./gateway-move-stream.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

/** Root keeps owners and rights; codex-lb's image runs as `app`. */
export const helperArguments = (image: string, volume: string, entrypoint: string, readOnly: boolean, input = false) =>
  ["run", "--rm", ...input ? ["-i"] : [], "--network", "none", "--log-driver", "none", "--user", "0",
    ...customCodexImageIdSchema.safeParse(image).success ? ["--pull", "never"] : [],
    "--mount", `type=volume,src=${volume},dst=/v,volume-nocopy${readOnly ? ",readonly" : ""}`, "--entrypoint", entrypoint, image];

/** Kinds, rights and owners of everything, a checksum per file and the target per link. A socket is no data, so tar skips it. */
const LIST_SCRIPT = `
set -e
cd /v
find . ! -type s -exec stat -c '%F|%a|%u:%g|%n' {} +
find . -type f -exec sha256sum {} +
find . -type l -exec sh -c 'for link; do printf "%s>%s\\n" "$link" "$(readlink "$link")"; done' sh {} +
find . -type s -exec sh -c 'for socket; do printf "socket|%s\\n" "$socket"; done' sh {} +
`;

const CANNOT_CARRY = /^(?:block|character) special file\|/u;

/** A failure with what could not be removed after it, so that the caller can name it. */
export const withStays = (problem: string, stays: readonly GatewayMoveRefusal[], cause?: unknown) =>
  Object.assign(new PackProblem([problem, ...stays.map((stay) => stay.message)].join(" "), { cause }),
    stays.length === 0 ? {} : { code: "GATEWAY_LEFTOVER" });

export type HelperJournal = Readonly<{ sourceId: string; save(name: string): Promise<void | string> }>;
export async function namedHelperArguments(name: string, argumentsList: readonly string[], journal?: HelperJournal): Promise<readonly string[]> {
  const saved = await journal?.save(name);
  return ["run", "--name", saved ?? name, ...journal === undefined ? [] : ["--label", moveLabel(journal.sourceId)], ...argumentsList.slice(1)];
}

export async function helperOutput(adapter: ModelGatewayDockerAdapter, argumentsList: readonly string[], problem: string, signal: AbortSignal,
  stays: GatewayMoveRefusal[] = [], journal?: HelperJournal): Promise<string> {
  const args = argumentsList[0] === "run" ? await namedHelperArguments(`cairn-move-helper-${randomUUID()}`, argumentsList, journal) : argumentsList;
  const name = args[0] === "run" ? args[2] : undefined;
  let exitCode: number | undefined;
  try {
    const result = await adapter.run(args, "capture", signal);
    exitCode = result.exitCode;
    signal.throwIfAborted();
    // Docker's own words can hold file names, and a file can be named after an account.
    if (exitCode === 0) return result.stdout;
  } finally {
    if (name !== undefined && (exitCode !== 0 || signal.aborted)) {
      if (journal === undefined) await removeThrowaway(adapter, ["rm", "--force", name], `container ${name}`, stays);
      else await removeOwnedContainer(adapter, name, journal.sourceId, stays, true);
    }
  }
  throw withStays(problem, stays);
}

export async function listVolume(adapter: ModelGatewayDockerAdapter, image: string, volume: string, signal: AbortSignal, stays?: GatewayMoveRefusal[], journal?: HelperJournal):
  Promise<Readonly<{ files: readonly string[]; sockets: readonly string[] }>> {
  const output = await helperOutput(adapter, [...helperArguments(image, volume, "sh", true), "-c", LIST_SCRIPT], `Volume ${volume} could not be read.`, signal, stays, journal);
  const lines = output.split("\n").filter((line) => line !== "").sort();
  if (lines.some((line) => CANNOT_CARRY.test(line))) throw new PackProblem(`Volume ${volume} holds a device file, which cannot move.`);
  const socket = "socket|";
  return { files: lines.filter((line) => !line.startsWith(socket)), sockets: lines.flatMap((line) => line.startsWith(socket) ? [line.slice(socket.length)] : []) };
}

/**
 * Opened in place where SQLite can do so without writing. A store with a WAL or journal that holds something is opened on
 * a copy: in place, SQLite would skip those rows or write beside the store, and this mount takes no write.
 */
const PYTHON_OPEN = `
import os, pathlib, shutil, sqlite3, sys, tempfile
def opened(path):
    if not any(os.path.exists(path + suffix) and os.path.getsize(path + suffix) for suffix in ("-wal", "-journal")):
        return sqlite3.connect(pathlib.Path(path).as_uri() + "?mode=ro&immutable=1", uri=True)
    copy = os.path.join(tempfile.mkdtemp(), "store")
    for suffix in ("", "-wal", "-journal"):
        if os.path.exists(path + suffix):
            shutil.copyfile(path + suffix, copy + suffix)
    return sqlite3.connect(copy)
`;
const PYTHON_STORES = `${PYTHON_OPEN}
for name in sys.argv[1:]:
    path = "/v/" + name
    if os.path.exists(path) and opened(path).execute("pragma quick_check").fetchall() != [("ok",)]:
        raise SystemExit(1)
`;
const NODE_STORES = String.raw`
const fs = require("node:fs"), path = require("node:path"), { pathToFileURL } = require("node:url"), { DatabaseSync } = require("node:sqlite");
for (const name of process.argv.slice(1)) {
  const file = "/v/" + name;
  if (!fs.existsSync(file)) continue;
  let store;
  if (["-wal", "-journal"].some((suffix) => fs.existsSync(file + suffix) && fs.statSync(file + suffix).size > 0)) {
    const copy = path.join(fs.mkdtempSync("/tmp/store-"), "store");
    for (const suffix of ["", "-wal", "-journal"]) if (fs.existsSync(file + suffix)) fs.copyFileSync(file + suffix, copy + suffix);
    store = new DatabaseSync(copy);
  } else {
    const address = pathToFileURL(file);
    address.search = "?mode=ro&immutable=1";
    store = new DatabaseSync(address, { readOnly: true });
  }
  const rows = store.prepare("pragma quick_check").all();
  if (rows.length !== 1 || rows[0].quick_check !== "ok") process.exit(1);
}
`;

export async function checkStores(adapter: ModelGatewayDockerAdapter, kind: ModelBalancerId, image: string, volume: string, signal: AbortSignal, stays?: GatewayMoveRefusal[], journal?: HelperJournal): Promise<void> {
  const stores = GATEWAY_STORES[kind];
  if (stores.length === 0) return;
  const [entrypoint, ...script] = kind === "claude" ? ["node", "-e", NODE_STORES] : ["python3", "-c", PYTHON_STORES];
  await helperOutput(adapter, [...helperArguments(image, volume, entrypoint, true), ...script, ...stores], `A store in volume ${volume} is damaged.`, signal, stays, journal);
}

export type CodexStore = Readonly<{ version: string; revisions: readonly string[] }>;

const CODEX_IMAGE_SCRIPT = `
import json, os, app
from alembic.script import ScriptDirectory
print(json.dumps({"version": app.__version__, "revisions": sorted(ScriptDirectory(os.path.join(os.path.dirname(app.__file__), "db", "alembic")).get_heads())}))
`;
const CODEX_STORE_SCRIPT = `${PYTHON_OPEN}
import json, app
rows = opened("/v/store.db").execute("select version_num from alembic_version").fetchall()
print(json.dumps({"version": app.__version__, "revisions": sorted(row[0] for row in rows)}))
`;

/** The version of codex-lb's image and the revisions its store is at. */
export async function readCodexStore(adapter: ModelGatewayDockerAdapter, image: string, volume: string, signal: AbortSignal, journal?: HelperJournal): Promise<CodexStore> {
  return JSON.parse(await helperOutput(adapter, [...helperArguments(image, volume, "python3", true), "-c", CODEX_STORE_SCRIPT],
    "codex-lb's store could not be read.", signal, undefined, journal)) as CodexStore;
}

/** The version of an image and the newest store revisions it knows. */
export async function readCodexImage(adapter: ModelGatewayDockerAdapter, image: string, signal: AbortSignal, journal?: HelperJournal): Promise<CodexStore> {
  return JSON.parse(await helperOutput(adapter, ["run", "--rm", "--network", "none", "--log-driver", "none",
    ...customCodexImageIdSchema.safeParse(image).success ? ["--pull", "never"] : [], "--entrypoint", "python3", image, "-c", CODEX_IMAGE_SCRIPT],
    "codex-lb's image could not be read.", signal, undefined, journal)) as CodexStore;
}

const CERTIFICATE_SCRIPT = String.raw`
process.env.TEAMCLAUDE_CONFIG = "/v/teamclaude.json";
const fs = require("node:fs");
(async () => {
  const { chainShortfall, mitmHosts, TEST_HOST } = await import("/app/src/mitm.js");
  const read = (path) => fs.readFileSync(path, "utf8");
  const config = JSON.parse(read("/v/teamclaude.json"));
  const names = [...new Set([...mitmHosts(config), TEST_HOST])];
  const { signed, shortfall } = chainShortfall(read("/v/teamclaude-ca.pem"), read("/v/teamclaude-leaf.pem"), names);
  read("/v/teamclaude-leaf.key");
  process.stdout.write(signed && !shortfall ? "kept" : "renewed");
})().catch(() => process.stdout.write("renewed"));
`;

/** TeamClaude saves no CA key, so a leaf it has to renew comes with a new CA that running agents do not trust. */
const NEW_CERTIFICATE = "TeamClaude would make a new certificate. Run: docker restart teamclaude, then cairn install, restart the Claude agents, then move.";

/** Undefined when the new machine's TeamClaude will go on with this CA. Reads only, so it runs before the gateways stop. */
export async function checkGatewayCertificate(adapter: ModelGatewayDockerAdapter, image: string, volume: string, signal: AbortSignal, journal?: HelperJournal): Promise<string | undefined> {
  const answer = await helperOutput(adapter, [...helperArguments(image, volume, "node", true), "-e", CERTIFICATE_SCRIPT], "TeamClaude's certificate could not be checked.", signal, undefined, journal);
  return answer === "kept" ? undefined : NEW_CERTIFICATE;
}
