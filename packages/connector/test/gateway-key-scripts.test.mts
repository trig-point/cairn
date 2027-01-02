import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { GATEWAY_KEY_PLACEHOLDER_PREFIX, gatewayKeyName, isPlaceholderAccount, managedGatewayKeyOwner } from "@cairn/contract/fleet";
import { CODEX_LB_KEYS_SCRIPT } from "../src/model-gateway/scripts/codex-lb-keys.ts";
import { TEAMCLAUDE_KEYS_SCRIPT } from "../src/model-gateway/scripts/teamclaude-keys.ts";
import { createClaudeAccounts } from "../src/uplink/claude-accounts.ts";
import { normalizeTeamClaudeUsage, TEAMCLAUDE_PLANS_SCRIPT } from "../src/uplink/teamclaude-usage.ts";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const options = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };
// On Windows `python3` is usually a Microsoft Store stub that fails; the real interpreter is `python`.
const PYTHON = process.platform === "win32" ? "python" : "python3";
const KEY = "fixture-key:script:test:0001";
const OTHER = "fixture-key:script:test:0002";
const fingerprintOf = (key: string): string => createHash("sha256").update(key).digest("hex");
const nameOf = (nodeId: string, key: string): string => gatewayKeyName(nodeId, fingerprintOf(key));
const WRONG = "cairn-alpha-000000000000";
const OPERATOR = { name: "operator-laptop", key: "operator-own-key-000000" };

async function run(command: string, argumentsList: readonly string[], input: string, cwd: string, environment: NodeJS.ProcessEnv = {}): Promise<Readonly<{ code: number; stdout: string; stderr: string }>> {
  const child = spawn(command, [...argumentsList], { cwd, env: { ...process.env, ...environment }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  child.stdin.end(input);
  const [code] = await once(child, "close") as [number];
  return { code, stdout, stderr };
}

// A stand-in for TeamClaude's src/config.js: the names the script relies on, over one JSON file.
const TEAMCLAUDE_STUB = `import { readFileSync, writeFileSync } from "node:fs";
const path = process.env.STUB_CONFIG_PATH;
export const getConfigPath = () => path;
export async function loadConfig() {
  return JSON.parse(readFileSync(path, "utf8"));
}
export async function atomicConfigUpdate(updater) {
  const config = JSON.parse(readFileSync(path, "utf8"));
  await updater(config);
  writeFileSync(path, JSON.stringify(config));
  return config;
}
`;

type Reload = { status: number; body: unknown; onReload?: () => void };
type TeamClaudeRig = Readonly<{
  configPath: string;
  reload: Reload;
  reloads: () => number;
  run: (input: Readonly<Record<string, unknown>>, stub?: string) => Promise<Readonly<{ code: number; stdout: string; stderr: string }>>;
  close: () => Promise<void>;
}>;

async function teamClaudeRig(proxy: Readonly<Record<string, unknown>> = { port: 3456, clientKeys: [OPERATOR] }): Promise<TeamClaudeRig> {
  const root = mkdtempSync(join(tmpdir(), "cairn-tc-script-"));
  const configPath = join(root, "teamclaude.json");
  writeFileSync(configPath, JSON.stringify({ proxy, accounts: [], cairnSetPoolQuotaHeaders: true }));
  let reloads = 0;
  const reload: Reload = { status: 200, body: { ok: true, added: 0 } };
  const server: Server = createServer((request, response) => {
    if (request.method === "POST" && request.url === "/teamclaude/reload") {
      reloads += 1;
      reload.onReload?.();
    }
    response.writeHead(reload.status, { "content-type": "application/json" }).end(JSON.stringify(reload.body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const reloadUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/teamclaude/reload`;
  return {
    configPath,
    reload,
    reloads: () => reloads,
    run: async (input, stub = TEAMCLAUDE_STUB) => {
      const modulePath = join(root, `config-${String(Math.random()).slice(2)}.mjs`);
      writeFileSync(modulePath, stub);
      const fullInput = { configModule: pathToFileURL(modulePath).href, configPath, reloadUrl, placeholderPrefix: GATEWAY_KEY_PLACEHOLDER_PREFIX, ...input };
      return await run(process.execPath, ["--input-type=module", "-"], `const INPUT = ${JSON.stringify(fullInput)};\n${TEAMCLAUDE_KEYS_SCRIPT}`, root, { STUB_CONFIG_PATH: configPath });
    },
    close: async () => {
      server.close();
      await once(server, "close");
      rmSync(root, { recursive: true, force: true });
    },
  };
}

type ClientKeyEntry = Readonly<{ name: string; key: string }>;

function clientKeys(configPath: string): readonly ClientKeyEntry[] {
  return (JSON.parse(readFileSync(configPath, "utf8")) as { proxy: { clientKeys: ClientKeyEntry[] } }).proxy.clientKeys;
}

function noKeyIn(output: Readonly<{ stdout: string; stderr: string }>, ...keys: readonly string[]): boolean {
  return keys.every((key) => !output.stdout.includes(key) && !output.stderr.includes(key));
}

void test("TeamClaude script: an add writes the named key beside the operator's, reloads once, and prints no key", options, async () => {
  const rig = await teamClaudeRig();
  try {
    const reply = await rig.run({ op: "add", name: nameOf("alpha", KEY), key: KEY });
    assert.deepEqual(JSON.parse(reply.stdout), { done: true });
    assert.deepEqual(clientKeys(rig.configPath), [OPERATOR, { name: nameOf("alpha", KEY), key: KEY }]);
    assert.equal(rig.reloads(), 1);
    assert.ok(noKeyIn(reply, KEY));
  } finally {
    await rig.close();
  }
});

void test("TeamClaude script: an add whose name an entry holding another key already has is refused, and nothing is written or reloaded", options, async () => {
  const before = [OPERATOR, { name: nameOf("alpha", KEY), key: OTHER }];
  const rig = await teamClaudeRig({ port: 3456, clientKeys: before });
  try {
    const configBefore = readFileSync(rig.configPath, "utf8");
    const reply = await rig.run({ op: "add", name: nameOf("alpha", KEY), key: KEY });
    assert.equal(reply.code, 0);
    assert.deepEqual(JSON.parse(reply.stdout), { refused: "gateway-key-name-taken" });
    assert.equal(readFileSync(rig.configPath, "utf8"), configBefore);
    assert.deepEqual(clientKeys(rig.configPath), before);
    assert.equal(rig.reloads(), 0);
    assert.ok(noKeyIn(reply, KEY, OTHER));
  } finally {
    await rig.close();
  }
});

void test("TeamClaude script: an add of a key already held under its name keeps the one entry and reloads", options, async () => {
  const before = [{ name: nameOf("alpha", KEY), key: KEY }, OPERATOR];
  const rig = await teamClaudeRig({ port: 3456, clientKeys: before });
  try {
    assert.deepEqual(JSON.parse((await rig.run({ op: "add", name: nameOf("alpha", KEY), key: KEY })).stdout), { done: true });
    assert.deepEqual(clientKeys(rig.configPath), before);
    assert.equal(rig.reloads(), 1);
  } finally {
    await rig.close();
  }
});

void test("TeamClaude script: a list reports Cairn keys by fingerprint only once the reload says ok, and never a mislabelled one", options, async () => {
  const rig = await teamClaudeRig({ port: 3456, clientKeys: [OPERATOR, { name: nameOf("alpha", KEY), key: KEY }, { name: WRONG, key: OTHER }] });
  try {
    const reply = await rig.run({ op: "list" });
    assert.deepEqual(JSON.parse(reply.stdout), { entries: [{ name: nameOf("alpha", KEY), fingerprint: fingerprintOf(KEY) }] });
    assert.equal(rig.reloads(), 1);
    assert.ok(noKeyIn(reply, KEY, OTHER, OPERATOR.key));
  } finally {
    await rig.close();
  }
});

void test("TeamClaude script: a delete removes the named keys that certify their hash, and keeps a named one that does not", options, async () => {
  const rig = await teamClaudeRig({ port: 3456, clientKeys: [OPERATOR, { name: nameOf("alpha", KEY), key: KEY }, { name: WRONG, key: OTHER }] });
  try {
    const reply = await rig.run({ op: "delete", names: [nameOf("alpha", KEY), WRONG] });
    assert.deepEqual(JSON.parse(reply.stdout), { done: true });
    assert.deepEqual(clientKeys(rig.configPath), [OPERATOR, { name: WRONG, key: OTHER }]);
    assert.equal(rig.reloads(), 1);
  } finally {
    await rig.close();
  }
});

void test("TeamClaude script: with no shared apiKey, a delete that would leave no usable key first adds a placeholder nobody holds", options, async () => {
  const rig = await teamClaudeRig({ port: 3456, clientKeys: [{ name: nameOf("beta", KEY), key: KEY }, { name: "", key: "nameless" }] });
  try {
    const reply = await rig.run({ op: "delete", names: [nameOf("beta", KEY)] });
    assert.deepEqual(JSON.parse(reply.stdout), { done: true });
    const left = clientKeys(rig.configPath);
    const placeholder = left.find((entry) => entry.name.startsWith(GATEWAY_KEY_PLACEHOLDER_PREFIX));
    assert.ok(placeholder !== undefined && placeholder.key.length >= 32, "a usable placeholder entry");
    assert.equal(placeholder.name, `${GATEWAY_KEY_PLACEHOLDER_PREFIX}${fingerprintOf(placeholder.key).slice(0, 12)}`);
    assert.equal(managedGatewayKeyOwner(placeholder.name, fingerprintOf(placeholder.key)), undefined, "never a machine's key");
    assert.ok(noKeyIn(reply, placeholder.key));
    const again = await rig.run({ op: "list" });
    assert.deepEqual(JSON.parse(again.stdout), { entries: [] }, "the placeholder is never listed as Cairn's");
  } finally {
    await rig.close();
  }
});

void test("TeamClaude script: with a shared apiKey the list may empty, because the proxy stays closed", options, async () => {
  const rig = await teamClaudeRig({ port: 3456, apiKey: "operator-shared-key-0000", clientKeys: [{ name: nameOf("beta", KEY), key: KEY }] });
  try {
    await rig.run({ op: "delete", names: [nameOf("beta", KEY)] });
    assert.deepEqual(clientKeys(rig.configPath), []);
  } finally {
    await rig.close();
  }
});

void test("TeamClaude script: a list only reads and says the marker is missing, then pool-quota switches the headers on and marks the file, changing nothing else", options, async () => {
  for (const before of [{ poolQuotaHeaders: false }, {}]) {
    const rig = await teamClaudeRig();
    try {
      const original = JSON.stringify({ proxy: { port: 3456, clientKeys: [OPERATOR] }, accounts: [], switchThreshold: 1, ...before }, undefined, 2);
      writeFileSync(rig.configPath, original);
      assert.deepEqual(JSON.parse((await rig.run({ op: "list" })).stdout), { entries: [], poolQuotaUnmarked: true });
      assert.equal(readFileSync(rig.configPath, "utf8"), original);
      assert.deepEqual(JSON.parse((await rig.run({ op: "pool-quota" })).stdout), { done: true });
      assert.deepEqual(JSON.parse(readFileSync(rig.configPath, "utf8")), { ...JSON.parse(original) as object, poolQuotaHeaders: true, cairnSetPoolQuotaHeaders: true });
      assert.equal(rig.reloads(), 2);
    } finally {
      await rig.close();
    }
  }
});

void test("TeamClaude script: a marked file keeps a later false, and its list no longer says the marker is missing", options, async () => {
  const rig = await teamClaudeRig();
  try {
    const switchedOff = { ...JSON.parse(readFileSync(rig.configPath, "utf8")) as object, poolQuotaHeaders: false, cairnSetPoolQuotaHeaders: true };
    writeFileSync(rig.configPath, JSON.stringify(switchedOff));
    assert.deepEqual(JSON.parse((await rig.run({ op: "list" })).stdout), { entries: [] });
    await rig.run({ op: "pool-quota" });
    assert.deepEqual(JSON.parse(readFileSync(rig.configPath, "utf8")), switchedOff);
  } finally {
    await rig.close();
  }
});

const PYTHON_STUB_FILES: Readonly<Record<string, string>> = {
  "app/__init__.py": "",
  "app/db/__init__.py": "",
  "app/modules/__init__.py": "",
  "app/modules/api_keys/__init__.py": "",
  "app/modules/settings/__init__.py": "",
  "app/core/__init__.py": "",
  "app/core/cache/__init__.py": "",
  "app/stub_state.py": `import json, os
PATH = os.environ["STUB_STATE"]
def load():
    with open(PATH) as handle:
        return json.load(handle)
def save(state):
    with open(PATH, "w") as handle:
        json.dump(state, handle)
`,
  "app/db/session.py": `class _Session:
    async def __aenter__(self):
        return self
    async def __aexit__(self, *exc):
        return False
def SessionLocal():
    return _Session()
`,
  "app/modules/api_keys/repository.py": `import datetime
from types import SimpleNamespace
from app import stub_state
def _moment(text):
    return None if text is None else datetime.datetime.fromisoformat(text)
class ApiKeysRepository:
    def __init__(self, session):
        self.session = session
    async def list_all(self):
        rows = stub_state.load()["keys"]
        return [SimpleNamespace(id=row["id"], name=row["name"], key_hash=row["key_hash"], is_active=row["is_active"],
                                created_at=_moment(row["created_at"]), expires_at=_moment(row["expires_at"])) for row in rows]
`,
  "app/modules/api_keys/service.py": `import hashlib, os
from dataclasses import dataclass
from app import stub_state
def _generate_plain_key():
    return "fixture-key:stub:generated"
def _hash_key(plain_key):
    return hashlib.sha256(plain_key.encode("utf-8")).hexdigest()
@dataclass
class ApiKeyCreateData:
    name: str
    allowed_models: object
class ApiKeysService:
    def __init__(self, repository):
        pass
    async def create_key(self, payload):
        plain = _generate_plain_key()
        state = stub_state.load()
        state["serial"] += 1
        state["keys"].append({"id": "id-%d" % state["serial"], "name": payload.name, "key_hash": _hash_key(plain), "is_active": True,
                              "created_at": "2026-10-07T00:00:%02d" % state["serial"], "expires_at": None})
        stub_state.save(state)
    async def _delete_key(self, key_id):
        state = stub_state.load()
        state["keys"] = [row for row in state["keys"] if row["id"] != key_id]
        stub_state.save(state)
if os.environ.get("STUB_MISSING") != "delete_key":
    ApiKeysService.delete_key = ApiKeysService._delete_key
`,
  "app/modules/settings/repository.py": `from types import SimpleNamespace
from app import stub_state
class SettingsRepository:
    def __init__(self, session):
        pass
    async def get_or_create(self):
        return SimpleNamespace(**stub_state.load()["settings"])
    async def update(self, **fields):
        state = stub_state.load()
        state["settings"].update(fields)
        stub_state.save(state)
`,
  "app/core/cache/invalidation.py": `import os
from app import stub_state
NAMESPACE_API_KEY = "api_key"
NAMESPACE_SETTINGS = "settings"
class CacheInvalidationPoller:
    def __init__(self, session_factory):
        pass
    async def bump(self, namespace):
        if os.environ.get("STUB_BUMP_FAILS") == "1":
            return False
        state = stub_state.load()
        state["bumps"].append(namespace)
        stub_state.save(state)
        return True
`,
};

type CodexRow = { id: string; name: string; key_hash: string; is_active: boolean; created_at: string | null; expires_at: string | null };
type CodexState = { serial: number; keys: CodexRow[]; settings: Record<string, unknown>; bumps: string[] };

async function codexLbRun(state: CodexState, input: Readonly<Record<string, unknown>>, environment: NodeJS.ProcessEnv = {}): Promise<Readonly<{ reply: unknown; state: CodexState; stdout: string; stderr: string }>> {
  const root = mkdtempSync(join(tmpdir(), "cairn-codexlb-script-"));
  try {
    for (const [path, content] of Object.entries(PYTHON_STUB_FILES)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const statePath = join(root, "state.json");
    writeFileSync(statePath, JSON.stringify(state));
    const header = `import json as _json\nINPUT = _json.loads(${JSON.stringify(JSON.stringify(input))})\n`;
    const result = await run(PYTHON, ["-"], header + CODEX_LB_KEYS_SCRIPT, root, { STUB_STATE: statePath, ...environment });
    return { reply: JSON.parse(result.stdout) as unknown, state: JSON.parse(readFileSync(statePath, "utf8")) as CodexState, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function emptyCodexState(): CodexState {
  return { serial: 0, keys: [], settings: { api_key_auth_enabled: false }, bumps: [] };
}

function codexRow(id: string, name: string, key: string, overrides: Partial<CodexRow> = {}): CodexRow {
  return { id, name, key_hash: fingerprintOf(key), is_active: true, created_at: "2026-10-01T00:00:00", expires_at: null, ...overrides };
}

void test("codex-lb script: an add stores the key Cairn minted under its certifying name, turns key auth on and bumps both caches", options, async () => {
  const result = await codexLbRun(emptyCodexState(), { op: "add", name: nameOf("alpha", KEY), key: KEY });
  assert.deepEqual(result.reply, { done: true });
  assert.deepEqual(result.state.keys.map((row) => [row.name, row.key_hash]), [[nameOf("alpha", KEY), fingerprintOf(KEY)]]);
  assert.equal(result.state.settings["api_key_auth_enabled"], true);
  assert.deepEqual(result.state.bumps, ["api_key", "settings"]);
  assert.ok(noKeyIn(result, KEY));
});

void test("codex-lb script: an add of a key already held under its name keeps that row and adds no second", options, async () => {
  const before = { ...emptyCodexState(), serial: 2, keys: [codexRow("id-1", nameOf("alpha", KEY), KEY), codexRow("id-2", "operator", OTHER)] };
  const { reply, state } = await codexLbRun(before, { op: "add", name: nameOf("alpha", KEY), key: KEY });
  assert.deepEqual(reply, { done: true });
  assert.deepEqual(state.keys.map((row) => [row.id, row.name]), [["id-1", nameOf("alpha", KEY)], ["id-2", "operator"]]);
});

void test("TeamClaude script: a take-over's list also names the entries that are not Cairn's, without the placeholder", options, async () => {
  const placeholder = { name: `${GATEWAY_KEY_PLACEHOLDER_PREFIX}000000000000`, key: "fixture-placeholder-key-0001" };
  const rig = await teamClaudeRig({ port: 3456, clientKeys: [OPERATOR, placeholder, { key: "fixture-unnamed-key-0001" }, { name: WRONG, key: OTHER }] });
  try {
    const reply = await rig.run({ op: "list", others: true, placeholderPrefix: GATEWAY_KEY_PLACEHOLDER_PREFIX });
    assert.deepEqual(JSON.parse(reply.stdout), { entries: [], others: [OPERATOR.name, WRONG], unnamed: 1, keyless: false });
    assert.ok(noKeyIn(reply, OTHER, OPERATOR.key, placeholder.key));
  } finally {
    await rig.close();
  }
});

void test("TeamClaude script reports a take-over list as keyless only without usable credentials", options, async () => {
  for (const [proxy, keyless] of [
    [{ clientKeys: [] }, true],
    [{ clientKeys: [{ name: " ", key: KEY }] }, true],
    [{ apiKey: KEY, clientKeys: [] }, false],
    [{ clientKeys: [OPERATOR] }, false],
  ] as const) {
    const rig = await teamClaudeRig(proxy);
    try {
      const reply = await rig.run({ op: "list", others: true, placeholderPrefix: GATEWAY_KEY_PLACEHOLDER_PREFIX });
      const listing = JSON.parse(reply.stdout) as { keyless?: boolean };
      assert.equal(listing.keyless === true, keyless);
    } finally {
      await rig.close();
    }
  }
});

void test("codex-lb script: a take-over's list also names the other rows and says whether keys are checked", options, async () => {
  const before: CodexState = { ...emptyCodexState(), keys: [codexRow("id-1", "operator", OTHER), codexRow("id-2", nameOf("alpha", KEY), KEY)] };
  const { reply } = await codexLbRun(before, { op: "list", others: true });
  const { others, unnamed, keyless } = reply as Record<string, unknown>;
  assert.deepEqual({ others, unnamed, keyless }, { others: ["operator"], unnamed: 0, keyless: true });
});

void test("codex-lb script: an add whose name a row holding another key already has is refused, and nothing is written", options, async () => {
  const before: CodexState = { ...emptyCodexState(), serial: 1, keys: [codexRow("id-1", nameOf("alpha", KEY), OTHER)] };
  const { reply, state } = await codexLbRun(before, { op: "add", name: nameOf("alpha", KEY), key: KEY });
  assert.deepEqual(reply, { refused: "gateway-key-name-taken" });
  assert.deepEqual(state, before);
});

void test("codex-lb script: a list reports certified rows by stored hash, with acceptance, and nothing else", options, async () => {
  const expired = "fixture-key:script:expired";
  const inactive = "fixture-key:script:inactive";
  const before: CodexState = { ...emptyCodexState(), settings: { api_key_auth_enabled: true }, keys: [
    codexRow("id-1", nameOf("alpha", KEY), KEY),
    codexRow("id-2", nameOf("beta", expired), expired, { expires_at: "2020-01-01T00:00:00+00:00" }),
    codexRow("id-3", nameOf("beta", inactive), inactive, { is_active: false }),
    codexRow("id-4", WRONG, OTHER),
    codexRow("id-5", "operator", "fixture-key:operator:0001"),
  ] };
  const result = await codexLbRun(before, { op: "list" });
  assert.deepEqual(result.reply, { entries: [
    { name: nameOf("alpha", KEY), fingerprint: fingerprintOf(KEY), accepted: true },
    { name: nameOf("beta", expired), fingerprint: fingerprintOf(expired), accepted: false },
    { name: nameOf("beta", inactive), fingerprint: fingerprintOf(inactive), accepted: false },
  ] });
  const authOff = await codexLbRun({ ...before, settings: { api_key_auth_enabled: false } }, { op: "list" });
  assert.ok((authOff.reply as { entries: Array<{ accepted: boolean }> }).entries.every((entry) => !entry.accepted), "with key auth off nothing is enforced");
});

void test("codex-lb script: a delete removes the named rows that certify their hash and keeps a named one that does not", options, async () => {
  const before: CodexState = { ...emptyCodexState(), keys: [codexRow("id-1", nameOf("alpha", KEY), KEY), codexRow("id-2", WRONG, OTHER), codexRow("id-3", "operator", "fixture-key:operator:0001")] };
  const { reply, state } = await codexLbRun(before, { op: "delete", names: [nameOf("alpha", KEY), WRONG, "operator"] });
  assert.deepEqual(reply, { done: true });
  assert.deepEqual(state.keys.map((row) => row.name), [WRONG, "operator"]);
});

/** Docker as the Claude account list uses it: two inspects, then the script, run here against the stand-ins. */
function claudeDocker(directory: string, digest: string, input: Readonly<Record<string, string>>, execs: string[] = []): Parameters<typeof createClaudeAccounts>[0]["docker"] {
  return async (argumentsList, script) => {
    if (argumentsList[0] === "container") return { exitCode: 0, stdout: `${"a".repeat(64)} true image\n` };
    if (argumentsList[0] === "image") return { exitCode: 0, stdout: JSON.stringify([digest]) };
    const [header, ...body] = script!.split("\n");
    // What the product sends, with only TeamClaude's paths pointed at the stand-ins.
    const sent = JSON.parse(header!.slice("const INPUT = ".length, -1)) as object;
    const ran = await run(process.execPath, ["--input-type=module", "-"], `const INPUT = ${JSON.stringify({ ...sent, ...input })};\n${body.join("\n")}`, directory,
      { STUB_CONFIG_PATH: input.configPath });
    execs.push(ran.stdout);
    return { exitCode: ran.code, stdout: ran.stdout };
  };
}

const account = (name: string, id: string) => ({ id, name, type: "oauth", accountUuid: `uuid-${id}`, accessToken: `token-${id}-000000` });
const row = (name: string) => ({ name, provider: "anthropic", status: "active",
  entitlementDenial: { reason: "reason-text" },
  errorReason: { code: "other", detail: "reason-text", remedy: "reason-text", link: "reason-text" } });

/** A TeamClaude with trustLoopback off, holding these entries and reporting these status rows. */
async function claudeRig(context: test.TestContext, accounts: readonly object[], rows: readonly object[]) {
  const directory = mkdtempSync(join(tmpdir(), "cairn-claude-list-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const configPath = join(directory, "teamclaude.json");
  writeFileSync(configPath, JSON.stringify({ proxy: { apiKey: KEY, trustLoopback: false, clientKeys: [OPERATOR] }, accounts }));
  const configModule = join(directory, "config.mjs");
  writeFileSync(configModule, TEAMCLAUDE_STUB);
  const server = createServer((request, response) => {
    if (request.headers["x-api-key"] !== KEY) { response.writeHead(401).end(); return; }
    response.end(JSON.stringify({ accounts: rows }));
  });
  context.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const logged: string[] = [];
  const stdout: string[] = [];
  const port = createClaudeAccounts({ onDiagnostic: (message) => logged.push(message),
    docker: claudeDocker(directory, MODEL_GATEWAY_IMAGES.claude.repoDigest, {
      configModule: pathToFileURL(configModule).href, configPath,
      statusUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/teamclaude/status` }, stdout) });
  const list = async () => {
    const result = await port.list(AbortSignal.timeout(CONNECTOR_TEST_HANG_CEILING_MS));
    assert.ok(result.status === "available");
    return result;
  };
  return { list, logged, stdout };
}
const shownRows = (result: { accounts: readonly { displayLabel: string | null; accountState: string }[] }) =>
  result.accounts.map((entry) => [entry.displayLabel, entry.accountState]).sort();

void test("the Claude account list and the script's output hold no email, key, token or error text", options, async (context) => {
  const accounts = [account("Work", "one"), account("someone@example.invalid", "two"), account(`a ${KEY}`, "three"),
    account("b token-four-000000", "four"), account(`c ${OPERATOR.key}`, "five")];
  const rig = await claudeRig(context, accounts, accounts.map(({ name }) => row(name)));
  const first = await rig.list();
  assert.deepEqual(shownRows(first), [["Work", "active"], [null, "active"], [null, "unknown"], [null, "unknown"], [null, "unknown"]].sort());
  assert.equal(new Set(first.accounts.map((entry) => entry.handle)).size, 5);
  assert.deepEqual((await rig.list()).accounts.map((entry) => entry.handle), first.accounts.map((entry) => entry.handle));
  assert.doesNotMatch(rig.stdout.join("\n"), /token-|fixture-key|operator-own-key|reason-text/u);
  assert.doesNotMatch(JSON.stringify(first), /@|fixture-key|token-|uuid-/u);
  assert.doesNotMatch(rig.logged.join("\n"), /@|fixture-key|token-|Work/u);
});

void test("two Claude entries with one status row read state unknown", options, async (context) => {
  const rig = await claudeRig(context, [account("Twin", "one"), account("Twin", "two")], [{ ...row("Twin"), errorReason: null }]);
  assert.deepEqual(shownRows(await rig.list()), [["Twin", "unknown"], ["Twin", "unknown"]]);
});

void test("one Claude entry with two status rows reads state unknown", options, async (context) => {
  const active = { ...row("Double"), errorReason: null };
  const rig = await claudeRig(context, [account("Double", "one")], [active, active]);
  assert.deepEqual(shownRows(await rig.list()), [["Double", "unknown"]]);
});

void test("an earlier TeamClaude pin is not asked for its accounts and reads as needing an update", options, async () => {
  const execs: string[] = [];
  const port = createClaudeAccounts({ onDiagnostic: () => undefined,
    docker: claudeDocker(tmpdir(), MODEL_GATEWAY_IMAGES.claude.earlier[0]!.repoDigest, {}, execs) });
  assert.deepEqual(await port.list(AbortSignal.timeout(CONNECTOR_TEST_HANG_CEILING_MS)), { status: "unavailable", reason: "unsupported" });
  assert.deepEqual(execs, [], "nothing ran in the container");
});

void test("TeamClaude reads as not running only when Docker answers that", options, async () => {
  for (const [exitCode, reason] of [[1, "not-teamclaude"], [124, "read-failed"], [127, "read-failed"]] as const) {
    const port = createClaudeAccounts({ onDiagnostic: () => undefined, docker: () => Promise.resolve({ exitCode, stdout: "" }) });
    assert.deepEqual(await port.list(AbortSignal.timeout(CONNECTOR_TEST_HANG_CEILING_MS)), { status: "unavailable", reason }, String(exitCode));
  }
});

const PLACEHOLDER = { id: "held", name: "cairn-placeholder", type: "apikey", disabled: true, apiKey: "fixture-key:placeholder:0001" };
const signInLink = `https://claude.ai/oauth/authorize?code=true&client_id=c&response_type=code&redirect_uri=${encodeURIComponent("https://console.anthropic.com/oauth/code/callback")}&scope=user%3Aprofile+user%3Ainference&code_challenge=c&code_challenge_method=S256&state=s`;
type Stored = { id?: string; name: string; type: string; accountUuid?: string; orgUuid?: string; accessToken?: string; importFrom?: string; revoked?: boolean; disabled?: boolean; upstream?: string };
const person = (who: string, name: string, extra: Partial<Stored> = {}): Stored =>
  ({ id: `id-${who}`, name, type: "oauth", accountUuid: `uuid-${who}`, orgUuid: `org-${who}`, accessToken: `token-${who}-000000`, ...extra });

type Changes = { orgs: (string | undefined)[]; also: string; sent: string[]; stale: boolean; lost: boolean; ignored: boolean; refused: boolean; running?: Stored[] | undefined };

/** The fake's two control routes: a removal writes the file, and both answer as a reload would. */
function fakeControl({ url, body, changes, read, write, response }: Readonly<{
  url: string; body: string; changes: Changes; read: () => Stored[]; write: (next: Stored[]) => void; response: ServerResponse;
}>): void {
  const reply = (status: number, value: object) => { response.writeHead(status).end(JSON.stringify(value)); };
  const asked = JSON.parse(body) as { account: string; org?: string };
  changes.sent.push(url === "/teamclaude/reload" ? "reload" : `remove ${asked.account}`);
  if (changes.refused) return reply(403, { error: "made-up@fixture" });
  if (url === "/teamclaude/account-remove") {
    changes.orgs.push(asked.org);
    if (!changes.ignored) write(read().filter((entry) => entry.name !== asked.account && entry.name !== changes.also));
  }
  if (changes.lost) { response.destroy(); return; }
  if (!changes.stale) delete changes.running;
  reply(changes.stale ? 500 : 200, { ok: !changes.stale });
}

/** A TeamClaude that keeps its accounts in the config file and signs in by the pasted code: "who" names the identity. */
async function signInRig(context: test.TestContext, accounts: Stored[]) {
  const directory = mkdtempSync(join(tmpdir(), "cairn-claude-sign-in-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const configPath = join(directory, "teamclaude.json");
  const write = (next: Stored[]) => writeFileSync(configPath, JSON.stringify({ proxy: {}, accounts: next }));
  const read = () => (JSON.parse(readFileSync(configPath, "utf8")) as { accounts: Stored[] }).accounts;
  write(accounts);
  const configModule = join(directory, "config.mjs");
  writeFileSync(configModule, TEAMCLAUDE_STUB);
  const configOpsModule = join(directory, "config-ops.mjs");
  writeFileSync(configOpsModule, `export function renameAccount(config, from, to) { config.accounts.find((account) => account.name === from).name = to; }`);
  const codes: string[] = [];
  let target: string | undefined;
  let waiting = false;
  const left: string[] = [];
  const leaveOut = (name: string) => void left.push(name);
  // What a change meets: the running accounts when a reload fails, a dropped reply, a refused key, and what was sent.
  const changes = { orgs: [] as (string | undefined)[], also: "", sent: [] as string[], stale: false, lost: false, ignored: false, refused: false, running: undefined as Stored[] | undefined };
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    request.on("end", () => {
      const reply = (status: number, value: object) => { response.writeHead(status).end(JSON.stringify(value)); };
      if (request.url === "/teamclaude/account-remove" || request.url === "/teamclaude/reload") {
        return fakeControl({ url: request.url, body, changes, read, write, response });
      }
      if (request.url === "/teamclaude/status") return reply(200, { accounts: (changes.running ?? (changes.stale ? accounts : read())).filter((entry) => !left.includes(entry.name)).map((entry) => ({ name: entry.name, provider: "anthropic", type: entry.type, disabled: entry.disabled === true, upstream: entry.upstream ?? null,
        status: entry.revoked ? "error" : "active", errorReason: entry.revoked ? { code: "refresh_rejected", detail: "made-up@example.invalid" } : null })) });
      const input = JSON.parse(body) as { account?: string; code?: string };
      if (request.url === "/teamclaude/login/start") {
        target = input.account;
        waiting = true;
        return reply(200, { id: "flow", url: signInLink });
      }
      const code = input.code!;
      codes.push(code);
      if (!waiting) return reply(404, { error: "made-up@fixture" });
      const head = code.split(".")[0]!;
      if (head === "bad") return reply(400, { error: "made-up@fixture" });
      if (head === "lost") return response.destroy();
      // "a.text" is identity a; ".stale" answers ok and saves nothing.
      const who = head.replace("-lost", "");
      const next = read();
      const found = next.findIndex((entry) => entry.accountUuid === `uuid-${who}`);
      const { name } = next[found] ?? {};
      if (target !== undefined && name !== target) return reply(409, { error: "made-up@fixture Made Up Org", url: signInLink });
      const saved = person(who, name ?? `${who}@example.invalid`, { accessToken: `token-${who}-renewed` });
      if (found < 0) next.push(saved); else next[found] = saved;
      if (!code.endsWith(".stale")) write(next);
      waiting = false;
      return head.endsWith("-lost") ? response.destroy() : reply(200, { ok: true, account: saved.name, action: found < 0 ? "added" : "updated" });
    });
  });
  context.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const logged: string[] = [];
  const stdout: string[] = [];
  const inner = claudeDocker(directory, MODEL_GATEWAY_IMAGES.claude.repoDigest, {
    configModule: pathToFileURL(configModule).href, configOpsModule: pathToFileURL(configOpsModule).href, configPath,
    statusUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/teamclaude/status` }, stdout);
  // What a case changes between steps: the running container, and the time each script run takes.
  const host = { container: "a".repeat(64), elapsed: 0, takes: {} as Record<string, number>, ran: [] as [string, number][] };
  const port = createClaudeAccounts({ clock: () => host.elapsed, onDiagnostic: (message) => logged.push(message),
    docker: async (argumentsList, script, cap, signal) => {
      if (argumentsList[0] === "container") return { exitCode: 0, stdout: `${host.container} true image\n` };
      if (argumentsList[0] === "exec") {
        const op = (JSON.parse(script!.split("\n")[0]!.slice("const INPUT = ".length, -1)) as { op?: string }).op ?? "read";
        host.ran.push([op, cap]);
        host.elapsed += host.takes[op] ?? 0;
      }
      return await inner(argumentsList, script, cap, signal);
    } });
  const signal = () => AbortSignal.timeout(CONNECTOR_TEST_HANG_CEILING_MS);
  const rows = async () => {
    const result = await port.list(signal());
    assert.ok(result.status === "available");
    return result.accounts;
  };
  const start = async (name?: string) => {
    const handle = name === undefined ? undefined : (await rows()).find((entry) => entry.displayLabel === name)!.handle;
    return await port.signIn(handle === undefined ? { balancer: "claude", op: "add" } : { balancer: "claude", op: "sign-in", handle }, signal());
  };
  const paste = async (link: Awaited<ReturnType<typeof start>>, code: string) => {
    assert.ok(link.status === "link", JSON.stringify(link));
    return await port.signIn({ balancer: "claude", op: "sign-in-code", attemptId: link.attemptId, code }, signal());
  };
  const handle = async (name: string) => (await rows()).find((entry) => entry.displayLabel === name)!.handle;
  const remove = async (held: string) => await port.write({ balancer: "claude", op: "remove", handle: held }, signal());
  const rename = async (held: string, label: string) => await port.write({ balancer: "claude", op: "rename", handle: held, label }, signal());
  return { rows, start, paste, read, write, codes, logged, stdout, host, expire: () => { waiting = false; }, changes, leaveOut, handle, remove, rename, port };
}

void test("a disposable add appears once in the next list, and the placeholder row in none", options, async (context) => {
  const rig = await signInRig(context, [PLACEHOLDER]);
  assert.deepEqual(await rig.rows(), []);
  const added = await rig.paste(await rig.start(), "new");
  const after = await rig.rows();
  assert.deepEqual(added, { status: "done", handle: after[0]!.handle });
  assert.equal(after.length, 1);
  // Only the placeholder's own shape is hidden.
  rig.write([{ ...PLACEHOLDER, type: "oauth" }]);
  assert.equal((await rig.rows()).length, 1);
});

void test("a targeted sign-in changes only the chosen account, and another account changes nothing", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First", { revoked: true }), person("b", "Second")]);
  const link = await rig.start("First");
  const before = rig.read();
  const refused = await rig.paste(link, "b.Zq9vKx");
  assert.ok(refused.status === "link" && refused.wrongAccount);
  assert.deepEqual(rig.read(), before);
  const done = await rig.paste(refused, "a.Wm4tRc");
  assert.deepEqual(done, { status: "done" });
  assert.deepEqual(rig.read()[1], before[1]);
  assert.equal(rig.read()[0]!.accessToken, "token-a-renewed");
  assert.deepEqual(rig.codes, ["b.Zq9vKx", "a.Wm4tRc"]);
  assert.doesNotMatch(JSON.stringify([link, refused, done, rig.logged, rig.stdout]), /Zq9vKx|Wm4tRc/u);
  const signInOutput = rig.stdout.filter((line) => line.includes("finished") || line.includes(`"url"`));
  assert.equal(signInOutput.length, 3);
  assert.doesNotMatch(JSON.stringify([refused, done, rig.logged]), /@|Made Up|token-|First/u);
  assert.doesNotMatch(JSON.stringify(signInOutput), /@|Made Up|token-/u);
});

void test("an expired or reused code changes nothing, and a refused paste leaves the sign-in waiting", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First", { revoked: true })]);
  const link = await rig.start("First");
  const before = rig.read();
  const refused = await rig.paste(link, "bad.Qk3nVt");
  assert.deepEqual(refused, { status: "unavailable", reason: "paste-refused" });
  assert.deepEqual(rig.read(), before);
  assert.deepEqual(await rig.paste(link, "a.Rk5tBn"), { status: "done" });
  const signedIn = rig.read();
  assert.deepEqual(await rig.paste(link, "a.Rk5tBn"), { status: "unconfirmed" });
  assert.deepEqual(rig.codes, ["bad.Qk3nVt", "a.Rk5tBn"], "a finished sign-in sends nothing");
  assert.deepEqual(rig.read(), signedIn);
  rig.write([person("a", "First", { revoked: true })]);
  const late = await rig.start("First");
  rig.expire();
  const waiting = rig.read();
  const expired = await rig.paste(late, "a.Vc9hZs");
  assert.deepEqual(expired, { status: "unavailable", reason: "sign-in-expired" });
  assert.deepEqual(rig.read(), waiting);
  assert.doesNotMatch(JSON.stringify([refused, expired, rig.logged, rig.stdout]), /Qk3nVt|Rk5tBn|Vc9hZs/u);
});

void test("a lost finish reply is settled by reading, and an unclear one reads not confirmed", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First", { revoked: true })]);
  const lost = await rig.paste(await rig.start("First"), "lost.Jd2wXe");
  assert.deepEqual(lost, { status: "unconfirmed" });
  const read = await rig.paste(await rig.start("First"), "a-lost.Hs8dLw");
  assert.deepEqual(read, { status: "done" });
  const added = await rig.paste(await rig.start(), "c-lost.Pf6yGm");
  assert.equal(added.status, "done");
  assert.deepEqual(rig.codes, ["lost.Jd2wXe", "a-lost.Hs8dLw", "c-lost.Pf6yGm"], "no code is sent twice");
  assert.doesNotMatch(JSON.stringify([lost, read, added, rig.logged, rig.stdout]), /Jd2wXe|Hs8dLw|Pf6yGm/u);
});

void test("only one stored, unique, identified account that needs it is signed in again", options, async (context) => {
  const revoked = { revoked: true };
  for (const [label, entries, reason] of [
    ["active", [person("a", "First")], "sign-in-not-needed"],
    ["no ids", [person("a", "First", { ...revoked, orgUuid: "" })], "write-refused"],
    ["imported", [person("a", "First", { ...revoked, importFrom: "file" })], "write-refused"],
    ["no stored id", [person("a", "First", { ...revoked, id: "" })], "write-refused"],
  ] as const) {
    const rig = await signInRig(context, [...entries]);
    assert.deepEqual(await rig.start("First"), { status: "unavailable", reason }, label);
  }
  const rig = await signInRig(context, [person("a", "First", revoked)]);
  const link = await rig.start("First");
  rig.write([person("a", "Renamed", revoked), person("b", "First")]);
  assert.deepEqual(await rig.paste(link, "a"), { status: "unavailable", reason: "unknown-account" });
  assert.deepEqual(rig.codes, [], "the code stayed here");
});

void test("a code is not sent once the time for its read is gone", options, async (context) => {
  const rig = await signInRig(context, [PLACEHOLDER]);
  const link = await rig.start();
  rig.host.takes = { read: 30_000 };
  assert.deepEqual(await rig.paste(link, "new"), { status: "unavailable", reason: "read-failed" });
  assert.deepEqual(rig.codes, []);
});

void test("the read after the code gets only what is left of the step's time", options, async (context) => {
  const rig = await signInRig(context, [PLACEHOLDER]);
  const link = await rig.start();
  rig.host.takes = { read: 15_000, finish: 20_000 };
  rig.host.ran.length = 0;
  await rig.paste(link, "new");
  assert.deepEqual(rig.host.ran, [["read", 15_000], ["finish", 10_000], ["read", 5_000]]);
});

void test("a new container between link and code takes no code and ends the sign-in", options, async (context) => {
  const rig = await signInRig(context, [PLACEHOLDER]);
  const link = await rig.start();
  rig.host.container = "c".repeat(64);
  assert.deepEqual(await rig.paste(link, "new"), { status: "unavailable", reason: "sign-in-expired" });
  assert.deepEqual(await rig.paste(link, "new"), { status: "unconfirmed" });
  assert.deepEqual(rig.codes, []);
});

void test("an add is judged against the accounts listed when its code is sent", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First")]);
  const link = await rig.start();
  rig.write([person("a", "First"), person("b", "Second")]);
  const added = await rig.paste(link, "new");
  assert.ok(added.status === "done" && added.handle !== undefined, JSON.stringify(added));
});

void test("an add TeamClaude calls a refresh is done with no new account", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First")]);
  assert.deepEqual(await rig.paste(await rig.start(), "a"), { status: "done" });
  for (const [label, entries] of [
    ["still needs sign-in", [person("a", "First", { revoked: true })]],
    ["two rows of that name", [person("a", "First"), person("b", "First")]],
  ] as const) {
    const other = await signInRig(context, [...entries]);
    assert.deepEqual(await other.paste(await other.start(), "a.stale"), { status: "unconfirmed" }, label);
  }
});

void test("success is not claimed for an account that still needs sign-in, or one signed in elsewhere", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First", { revoked: true })]);
  assert.deepEqual(await rig.paste(await rig.start("First"), "a.stale"), { status: "unconfirmed" });
  const link = await rig.start("First");
  rig.write([person("a", "First")]);
  assert.deepEqual(await rig.paste(link, "lost"), { status: "unconfirmed" });
});

void test("a second finish while one runs sends nothing", options, async (context) => {
  const rig = await signInRig(context, [PLACEHOLDER]);
  const link = await rig.start();
  const both = await Promise.all([rig.paste(link, "new"), rig.paste(link, "new")]);
  assert.deepEqual(both.map((result) => result.status === "unavailable" ? result.reason : result.status), ["done", "busy"]);
  assert.deepEqual(rig.codes, ["new"]);
});

void test("a removal takes only the chosen account and is done by a fresh read", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First"), person("b", "Second")]);
  const kept = rig.read()[1];
  assert.deepEqual(await rig.remove(await rig.handle("First")), { status: "done" });
  assert.deepEqual(rig.read(), [kept]);
  assert.deepEqual(rig.changes.sent, ["remove First"]);
  assert.doesNotMatch(JSON.stringify([rig.logged, rig.stdout.at(-2)]), /First|@|token-/u);
});

void test("a change is refused for a handle that is gone or a name held twice, and nothing is sent", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First"), person("b", "Second")]);
  const first = await rig.handle("First");
  rig.write([person("b", "Second")]);
  assert.deepEqual(await rig.remove(first), { status: "unavailable", reason: "unknown-account" });
  const second = await rig.handle("Second");
  rig.write([person("b", "Second"), person("c", "Second", { type: "apikey" })]);
  assert.deepEqual(await rig.remove(second), { status: "unavailable", reason: "write-refused" });
  assert.deepEqual(await rig.rename(second, "Spare"), { status: "unavailable", reason: "write-refused" });
  assert.deepEqual(rig.changes.sent, []);
});

void test("a lost change reply is settled by reading, and nothing is sent twice", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First"), person("b", "Second"), person("c", "Third")]);
  rig.changes.lost = true;
  assert.deepEqual(await rig.remove(await rig.handle("First")), { status: "done" });
  rig.changes.ignored = true;
  assert.deepEqual(await rig.remove(await rig.handle("Second")), { status: "unconfirmed" });
  assert.deepEqual(rig.changes.sent, ["remove First", "remove Second"]);
});

void test("a change saved but not reloaded reads not confirmed", options, async (context) => {
  for (const change of ["remove", "rename"] as const) {
    const rig = await signInRig(context, [person("a", "First"), person("b", "Second")]);
    const first = await rig.handle("First");
    rig.changes.stale = true;
    assert.deepEqual(change === "remove" ? await rig.remove(first) : await rig.rename(first, "Spare"), { status: "unconfirmed" }, change);
    assert.equal(rig.read().map((entry) => entry.name).includes("First"), false, change);
  }
});

void test("removing the last account keeps the placeholder row, which is never listed", options, async (context) => {
  const rig = await signInRig(context, [PLACEHOLDER, person("a", "First")]);
  assert.deepEqual(await rig.remove(await rig.handle("First")), { status: "done" });
  assert.deepEqual(rig.read(), [PLACEHOLDER]);
  assert.deepEqual(await rig.rows(), []);
});

void test("a change TeamClaude refuses the key of reads refused", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First"), person("b", "Second")]);
  rig.changes.refused = true;
  assert.deepEqual(await rig.remove(await rig.handle("First")), { status: "unavailable", reason: "write-refused" });
  assert.deepEqual(rig.read().map((entry) => entry.name), ["First", "Second"]);
});

void test("a rename keeps the account and its sign-in, and refuses a hidden or taken name", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First"), person("b", "Second")]);
  const first = await rig.handle("First");
  const before = rig.read();
  assert.deepEqual(await rig.rename(first, "uuid-b"), { status: "unavailable", reason: "name-hidden" });
  assert.deepEqual(await rig.rename(first, "token-a-000000"), { status: "unavailable", reason: "name-hidden" });
  assert.deepEqual(await rig.rename(first, "Second"), { status: "unavailable", reason: "write-refused" });
  assert.deepEqual(rig.changes.sent, []);
  assert.deepEqual(await rig.rename(first, "Spare"), { status: "done" });
  assert.deepEqual(rig.read(), [{ ...before[0], name: "Spare" }, before[1]]);
  assert.equal(await rig.handle("Spare"), first);
  const unknown = await signInRig(context, [person("a", "First", { orgUuid: "" })]);
  assert.deepEqual(await unknown.rename(await unknown.handle("First"), "Spare"), { status: "unavailable", reason: "write-refused" });
  assert.deepEqual(unknown.changes.sent, []);
});

void test("an open sign-in ends with the change of its account and survives the change of another", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First", { revoked: true }), person("b", "Second")]);
  const link = await rig.start("First");
  assert.deepEqual(await rig.remove(await rig.handle("Second")), { status: "done" });
  assert.deepEqual(await rig.paste(link, "a"), { status: "done" });
  rig.write([person("a", "First", { revoked: true })]);
  rig.changes.sent.length = 0;
  const open = await rig.start("First");
  assert.deepEqual(await rig.rename(await rig.handle("First"), "Spare"), { status: "done" });
  assert.deepEqual(await rig.paste(open, "a"), { status: "unconfirmed" });
  assert.deepEqual(rig.codes, ["a"]);
});

void test("a change while another step runs sends nothing", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First"), person("b", "Second")]);
  const first = await rig.handle("First");
  const both = await Promise.all([rig.remove(first), rig.remove(first)]);
  assert.deepEqual(both.map((result) => result.status === "unavailable" ? result.reason : result.status), ["done", "busy"]);
  assert.deepEqual(rig.changes.sent, ["remove First"]);
});

void test("a removal that would leave no row in the file is refused", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First")]);
  assert.deepEqual(await rig.remove(await rig.handle("First")), { status: "unavailable", reason: "last-account" });
  assert.deepEqual(rig.changes.sent, []);
  rig.write([person("a", "First"), person("k", "Company", { type: "apikey" })]);
  assert.deepEqual(await rig.remove(await rig.handle("First")), { status: "done" });
});

void test("a rename whose reload is refused is judged by the read, not the refusal", options, async (context) => {
  for (const [stale, status] of [[false, "done"], [true, "unconfirmed"]] as const) {
    const rig = await signInRig(context, [person("a", "First"), person("b", "Second")]);
    const first = await rig.handle("First");
    rig.changes.refused = true;
    rig.changes.stale = stale;
    assert.deepEqual(await rig.rename(first, "Spare"), { status }, String(stale));
  }
});

void test("a rename to a name the running server still holds is refused", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First"), person("b", "Second")]);
  const first = await rig.handle("First");
  rig.changes.stale = true;
  rig.write([person("a", "First"), person("c", "Third")]);
  assert.deepEqual(await rig.rename(first, "Second"), { status: "unavailable", reason: "write-refused" });
  assert.deepEqual(rig.changes.sent, []);
});

void test("a removal names the account's organisation", options, async (context) => {
  const rig = await signInRig(context, [person("a", "Team"), person("b", "Team (Other)")]);
  assert.deepEqual(await rig.remove(await rig.handle("Team")), { status: "done" });
  assert.deepEqual(rig.changes.orgs, ["org-a"]);
});

void test("a removal that took another stored row too is not confirmed", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First"), person("b", "Second"), person("k", "Company", { type: "apikey" })]);
  rig.changes.also = "Company";
  assert.deepEqual(await rig.remove(await rig.handle("First")), { status: "unconfirmed" });
});

void test("a removal the running server holds under another name is refused, and a lookalike name is not", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First"), person("b", "Second")]);
  rig.changes.stale = true;
  rig.write([person("a", "Renamed"), person("b", "Second")]);
  assert.deepEqual(await rig.remove(await rig.handle("Renamed")), { status: "unavailable", reason: "write-refused" });
  assert.deepEqual(rig.changes.sent, []);
  const pair = await signInRig(context, [person("a", "company", { orgUuid: "" }), person("b", "company (spare)")]);
  assert.deepEqual(await pair.remove(await pair.handle("company")), { status: "done" });
});

void test("a row the server leaves out is removed only where no other name reads as its email", options, async (context) => {
  const idle = { accessToken: "" };
  const rows = () => [person("a", "Team", { ...idle, orgUuid: "" }), person("b", "Team (Other)")];
  const rig = await signInRig(context, rows());
  rig.changes.stale = true;
  rig.leaveOut("Team");
  assert.deepEqual(await rig.remove(await rig.handle("Team")), { status: "unavailable", reason: "write-refused" });
  const alone = await signInRig(context, [person("a", "Idle", idle), person("b", "Second")]);
  alone.leaveOut("Idle");
  assert.deepEqual(await alone.remove(await alone.handle("Idle")), { status: "done" });
});

void test("a rename to another row's name in other capitals is refused", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First"), person("b", "Second")]);
  const first = await rig.handle("First");
  assert.deepEqual(await rig.rename(first, "SECOND"), { status: "unavailable", reason: "write-refused" });
  rig.changes.stale = true;
  rig.write([person("a", "First"), person("c", "Third")]);
  assert.deepEqual(await rig.rename(first, "SECOND"), { status: "unavailable", reason: "write-refused" });
  assert.deepEqual(rig.changes.sent, []);
  rig.changes.stale = false;
  assert.deepEqual(await rig.rename(first, "FIRST"), { status: "done" });
});

// Put together from parts, so that the secret scan has nothing to match.
const PAID_VALUE = ["sk", "ant", "made", "up", "Zq9vKxWm4tRcJd2wXeHs8"].join("-");
type Rig = Awaited<ReturnType<typeof signInRig>>;
const addPaid = async (rig: Rig, name: string, key = PAID_VALUE) =>
  await rig.port.keys.add(key, AbortSignal.timeout(CONNECTOR_TEST_HANG_CEILING_MS), name);
const reasonOf = (result: { status: string; reason?: string }) => result.reason ?? result.status;

void test("a paid key is stored switched off in one write, listed as paid, and printed nowhere", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First")]);
  const added = await addPaid(rig, "work");
  assert.equal(added.status, "added");
  const stored: Record<string, unknown> = { ...rig.read()[1]! };
  assert.deepEqual({ ...stored, id: typeof stored.id }, { id: "string", name: "paid-work", type: "apikey", apiKey: PAID_VALUE, disabled: true, priority: 100 });
  const listed = await rig.rows();
  assert.deepEqual(listed.map((row) => [row.displayLabel, row.paidKey]), [["First", undefined], ["paid-work", { switchedOn: false }]]);
  assert.equal([JSON.stringify([added, listed]), rig.logged.join(), rig.stdout.join()].join().includes("Zq9vKx"), false);
});

void test("a paid key is refused for a name TeamClaude would take for another row, or a key already held", options, async (context) => {
  const rig = await signInRig(context, [person("a", "PAID-Team (Org)"), person("b", "Other", { id: "paid-ident" })]);
  const before = rig.read();
  assert.equal(reasonOf(await addPaid(rig, "team")), "name-taken");
  // A name equal to another row's ID is one the list would hide.
  assert.equal(reasonOf(await addPaid(rig, "ident")), "name-hidden");
  assert.equal(reasonOf(await addPaid(rig, "fresh", "token-a-000000")), "already-added");
  assert.deepEqual(rig.read(), before);
  assert.deepEqual(rig.changes.sent, []);
});

void test("a paid key whose reload is not acknowledged reads not confirmed", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First")]);
  // The reload is refused while the server already shows the row, so only the acknowledgement can tell.
  rig.changes.refused = true;
  assert.deepEqual(await addPaid(rig, "work"), { status: "unconfirmed" });
});

void test("removing a paid key that is the last row leaves the placeholder in its place", options, async (context) => {
  const rig = await signInRig(context, [PLACEHOLDER]);
  rig.write([]);
  assert.equal((await addPaid(rig, "work")).status, "added");
  assert.deepEqual(await rig.remove(await rig.handle("paid-work")), { status: "done" });
  const [left, ...rest] = rig.read() as unknown as Record<string, unknown>[];
  assert.deepEqual(rest, []);
  assert.ok(left !== undefined && isPlaceholderAccount(left));
  assert.ok(typeof left.apiKey === "string" && left.apiKey.length > 32);
});

void test("the last subscription goes when a paid key is left, and neither can be renamed into or out of a paid key", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First")]);
  assert.equal((await addPaid(rig, "work")).status, "added");
  assert.equal(reasonOf(await rig.rename(await rig.handle("First"), "paid-first")), "write-refused");
  assert.equal(reasonOf(await rig.rename(await rig.handle("paid-work"), "Plain")), "write-refused");
  assert.deepEqual(await rig.remove(await rig.handle("First")), { status: "done" });
  assert.deepEqual(rig.read().map((entry) => entry.name), ["paid-work"]);
});

void test("a sign-in leaves a paid key's row as it was", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First", { revoked: true })]);
  assert.equal((await addPaid(rig, "work")).status, "added");
  const paid = rig.read()[1];
  assert.equal((await rig.paste(await rig.start(), "new")).status, "done");
  assert.deepEqual(rig.read().find((entry) => entry.name === "paid-work"), paid);
});

void test("the usage reading leaves out a paid key, switched on or off, and keeps a switched-off account", () => {
  const rows = [["Company", "apikey", true], ["paid-off", "apikey", true], ["paid-on", "apikey", false], ["paid-person", "oauth", false]]
    .map(([name, type, disabled]) => ({ name, type, disabled, provider: "anthropic", status: "active" }));
  const usage = normalizeTeamClaudeUsage({ accounts: rows }, Date.now());
  assert.ok(usage.status === "available");
  assert.deepEqual(usage.accounts.map((entry) => entry.displayLabel), ["Company", "paid-person"]);
});

void test("a paid key the running server still holds stays listed until a removal is acknowledged", options, async (context) => {
  const rig = await signInRig(context, [person("a", "First")]);
  // A refused reload reads not confirmed even when the list no longer shows the row.
  assert.equal((await addPaid(rig, "other", [PAID_VALUE, "2"].join(""))).status, "added");
  rig.changes.refused = true;
  assert.deepEqual(await rig.remove(await rig.handle("paid-other")), { status: "unconfirmed" });
  rig.changes.refused = false;
  assert.equal((await addPaid(rig, "work")).status, "added");
  rig.changes.running = rig.read();
  rig.changes.refused = true;
  assert.deepEqual(await rig.remove(await rig.handle("paid-work")), { status: "unconfirmed" });
  assert.deepEqual(rig.read().map((entry) => entry.name), ["First"]);
  assert.deepEqual((await rig.rows()).map((row) => [row.displayLabel, row.paidKey]), [["First", undefined], ["paid-work", { switchedOn: false }]]);
  assert.deepEqual(await rig.remove(await rig.handle("paid-work")), { status: "unconfirmed" });
  rig.changes.refused = false;
  assert.deepEqual(await rig.remove(await rig.handle("paid-work")), { status: "done" });
  assert.deepEqual((await rig.rows()).map((row) => row.displayLabel), ["First"]);
});

void test("a company account whose name begins paid- is listed and removed as an account", options, async (context) => {
  const company: Stored = { id: "row-7", name: "paid-company", type: "apikey", upstream: "http://127.0.0.1:4141" };
  const rig = await signInRig(context, [person("a", "First"), company]);
  assert.deepEqual((await rig.rows()).map((row) => [row.displayLabel, row.paidKey]), [["First", undefined], ["paid-company", undefined]]);
  assert.deepEqual(await rig.remove(await rig.handle("paid-company")), { status: "done" });
  assert.deepEqual(rig.changes.sent, ["remove paid-company"]);
});

void test("a stopped TeamClaude reads as stopped to the paid key section", async () => {
  const port = createClaudeAccounts({ onDiagnostic: () => undefined, docker: () => Promise.resolve({ exitCode: 0, stdout: `${"a".repeat(64)} false image` }) });
  const signal = AbortSignal.timeout(CONNECTOR_TEST_HANG_CEILING_MS);
  assert.deepEqual(await port.keys.list(signal), { status: "unavailable", reason: "container-stopped" });
  assert.deepEqual(await port.list(signal), { status: "unavailable", reason: "not-teamclaude" });
});

void test("TeamClaude plans script reads only plan fields and prints no tokens", options, async (context) => {
  const root = mkdtempSync(join(tmpdir(), "cairn-plans-script-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "teamclaude.json");
  const tokens = ["tok-access-secret", "tok-refresh-secret", "tok-api-secret"];
  writeFileSync(configPath, JSON.stringify({ accounts: [
    { name: "Main", accessToken: tokens[0], refreshToken: tokens[1], organizationType: "claude_max", rateLimitTier: "default_claude_max_20x" },
    { name: `leak-${tokens[2]}`, apiKey: tokens[2], organizationType: "claude_enterprise", rateLimitTier: "default_claude_zero", seatTier: "enterprise_usage_based" },
    { name: "Other", provider: "codex", organizationType: "ignored" },
  ] }));
  const result = await run(process.execPath, ["--input-type=module", "-"], `const INPUT = ${JSON.stringify({ configPath })};\n${TEAMCLAUDE_PLANS_SCRIPT}`, root);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(noKeyIn(result, ...tokens));
  assert.deepEqual(JSON.parse(result.stdout), { rows: [
    { name: "Main", organizationType: "claude_max", rateLimitTier: "default_claude_max_20x" },
    { name: "", organizationType: "claude_enterprise", rateLimitTier: "default_claude_zero", seatTier: "enterprise_usage_based" },
  ] });
});
