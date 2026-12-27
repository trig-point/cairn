/** What runs in a throwaway container of a gateway's own image to read a volume. Nothing here writes into one. */
import type { ModelBalancerId } from "@cairn/contract/config";
import { PackProblem } from "./gateway-move-stream.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

/** Root keeps owners and rights; codex-lb's image runs as `app`. */
export const helperArguments = (image: string, volume: string, entrypoint: string, readOnly: boolean, input = false) =>
  ["run", "--rm", ...input ? ["-i"] : [], "--network", "none", "--log-driver", "none", "--user", "0",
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

export async function helperOutput(adapter: ModelGatewayDockerAdapter, argumentsList: readonly string[], problem: string, signal: AbortSignal): Promise<string> {
  const result = await adapter.run(argumentsList, "capture", signal);
  signal.throwIfAborted();
  // Docker's own words can hold file names, and a file can be named after an account.
  if (result.exitCode !== 0) throw new PackProblem(problem);
  return result.stdout;
}

export async function listVolume(adapter: ModelGatewayDockerAdapter, image: string, volume: string, signal: AbortSignal):
  Promise<Readonly<{ files: readonly string[]; sockets: readonly string[] }>> {
  const output = await helperOutput(adapter, [...helperArguments(image, volume, "sh", true), "-c", LIST_SCRIPT], `Volume ${volume} could not be read.`, signal);
  const lines = output.split("\n").filter((line) => line !== "").sort();
  if (lines.some((line) => CANNOT_CARRY.test(line))) throw new PackProblem(`Volume ${volume} holds a device file, which cannot move.`);
  const socket = "socket|";
  return { files: lines.filter((line) => !line.startsWith(socket)), sockets: lines.flatMap((line) => line.startsWith(socket) ? [line.slice(socket.length)] : []) };
}

// A store is checked on a copy: SQLite would write beside a WAL store, and this mount takes no write.
const PYTHON_STORES = `
import os, shutil, sqlite3, tempfile
for folder, _, names in os.walk("/v"):
    for name in names:
        path = os.path.join(folder, name)
        if os.path.islink(path) or not os.path.isfile(path):
            continue
        with open(path, "rb") as store:
            if store.read(15) != b"SQLite format 3":
                continue
        with tempfile.TemporaryDirectory() as work:
            copy = os.path.join(work, "store")
            for suffix in ("", "-wal", "-journal"):
                if os.path.exists(path + suffix):
                    shutil.copyfile(path + suffix, copy + suffix)
            if sqlite3.connect(copy).execute("pragma quick_check").fetchall() != [("ok",)]:
                raise SystemExit(1)
`;
const NODE_STORES = String.raw`
const fs = require("node:fs"), path = require("node:path"), { DatabaseSync } = require("node:sqlite");
for (const entry of fs.readdirSync("/v", { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const file = path.join(entry.parentPath, entry.name), head = Buffer.alloc(15), handle = fs.openSync(file, "r");
  fs.readSync(handle, head, 0, 15, 0);
  fs.closeSync(handle);
  if (head.toString() !== "SQLite format 3") continue;
  const copy = path.join(fs.mkdtempSync("/tmp/store-"), "store");
  for (const suffix of ["", "-wal", "-journal"]) if (fs.existsSync(file + suffix)) fs.copyFileSync(file + suffix, copy + suffix);
  const rows = new DatabaseSync(copy).prepare("pragma quick_check").all();
  if (rows.length !== 1 || rows[0].quick_check !== "ok") process.exit(1);
}
`;
/** CLIProxyAPI's image has nothing that reads SQLite, and it keeps no store; one that appears is refused. */
const NO_STORES = `for file do [ "$(head -c 15 "$file" | tr -d '\\000')" != "SQLite format 3" ] || exit 1; done`;

export async function checkStores(adapter: ModelGatewayDockerAdapter, kind: ModelBalancerId, image: string, volume: string, signal: AbortSignal): Promise<void> {
  const [entrypoint, ...rest] = kind === "claude" ? ["node", "-e", NODE_STORES] : kind === "codex" ? ["python3", "-c", PYTHON_STORES]
    : ["find", "/v", "-type", "f", "-exec", "sh", "-c", `${NO_STORES}`, "sh", "{}", "+"];
  await helperOutput(adapter, [...helperArguments(image, volume, entrypoint!, true), ...rest], `A store in volume ${volume} is damaged.`, signal);
}

export type CodexStore = Readonly<{ version: string; revisions: readonly string[] }>;

const CODEX_IMAGE_SCRIPT = `
import json, os, app
from alembic.script import ScriptDirectory
print(json.dumps({"version": app.__version__, "revisions": sorted(ScriptDirectory(os.path.join(os.path.dirname(app.__file__), "db", "alembic")).get_heads())}))
`;
const CODEX_STORE_SCRIPT = `
import json, os, shutil, sqlite3, tempfile, app
with tempfile.TemporaryDirectory() as work:
    copy = os.path.join(work, "store")
    for suffix in ("", "-wal", "-journal"):
        if os.path.exists("/v/store.db" + suffix):
            shutil.copyfile("/v/store.db" + suffix, copy + suffix)
    rows = sqlite3.connect(copy).execute("select version_num from alembic_version").fetchall()
print(json.dumps({"version": app.__version__, "revisions": sorted(row[0] for row in rows)}))
`;

/** The version of codex-lb's image and the revisions its store is at. */
export async function readCodexStore(adapter: ModelGatewayDockerAdapter, image: string, volume: string, signal: AbortSignal): Promise<CodexStore> {
  return JSON.parse(await helperOutput(adapter, [...helperArguments(image, volume, "python3", true), "-c", CODEX_STORE_SCRIPT],
    "codex-lb's store could not be read.", signal)) as CodexStore;
}

/** The version of an image and the newest store revisions it knows. */
export async function readCodexImage(adapter: ModelGatewayDockerAdapter, image: string, signal: AbortSignal): Promise<CodexStore> {
  return JSON.parse(await helperOutput(adapter, ["run", "--rm", "--network", "none", "--log-driver", "none", "--entrypoint", "python3", image, "-c", CODEX_IMAGE_SCRIPT],
    "codex-lb's image could not be read.", signal)) as CodexStore;
}

const CERTIFICATE_SCRIPT = String.raw`
process.env.TEAMCLAUDE_CONFIG = "/v/teamclaude.json";
const fs = require("node:fs");
(async () => {
  const { chainShortfall, mitmHosts } = await import("/app/src/mitm.js");
  const read = (name) => fs.readFileSync("/v/" + name, "utf8");
  const hosts = [...new Set([...mitmHosts(JSON.parse(read("teamclaude.json"))), "www.example.org"])];
  const { signed, shortfall } = chainShortfall(read("teamclaude-ca.pem"), read("teamclaude-leaf.pem"), hosts);
  read("teamclaude-leaf.key");
  process.stdout.write(signed && !shortfall ? "kept" : "renewed");
})().catch(() => process.stdout.write("renewed"));
`;

/** TeamClaude saves no CA key, so a leaf it has to renew comes with a new CA that running agents do not trust. */
export const NEW_CERTIFICATE = "TeamClaude would make a new certificate. Run: docker restart teamclaude, then cairn install, restart the Claude agents, then move.";

/** Undefined when the new machine's TeamClaude will go on with this CA. Reads only, so it runs before the gateways stop. */
export async function checkGatewayCertificate(adapter: ModelGatewayDockerAdapter, image: string, volume: string, signal: AbortSignal): Promise<string | undefined> {
  const answer = await helperOutput(adapter, [...helperArguments(image, volume, "node", true), "-e", CERTIFICATE_SCRIPT], "TeamClaude's certificate could not be checked.", signal);
  return answer === "kept" ? undefined : NEW_CERTIFICATE;
}
