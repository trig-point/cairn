import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { CliproxyEndpointRefusal, ENDPOINT_INVALID, createCliproxyEndpoints, readCliproxyEndpointNames,
  type CliproxyEndpointChange } from "@cairn/host-service/cliproxy-endpoints";
import { createCliproxyPaidKeys } from "@cairn/host-service/cliproxy-paid-keys";
import { CLIPROXY_HELPER_FAILURE, type CliproxyManagement } from "@cairn/host-service/cliproxy-management";

const secret = () => randomBytes(24).toString("base64url");
type Entry = Record<string, unknown>;

/** Behaves like the balancer: the ETag is a hash of the whole config, and reads add auth-index. */
function balancer() {
  const config = { gemini: [{ name: "cairn-pool", keys: [{ "api-key": secret() }] }], openai: undefined as Entry[] | undefined,
    codex: undefined as Entry[] | undefined, oauth: { "model-alias": { antigravity: [{ name: "upstream", alias: "made-up" }] } }, forced: false };
  const writes: Array<{ path: string; ifMatch: string }> = [];
  const faults = { beforeWrite: undefined as (() => void) | undefined, lose: undefined as "applied" | "dropped" | undefined,
    loseFlag: undefined as "applied" | "dropped" | undefined,
    loseKey: undefined as "applied" | "dropped" | undefined, status: {} as Record<string, number>, reads: Infinity };
  const etag = () => `"${createHash("sha256").update(JSON.stringify(config)).digest("hex")}"`;
  const answer = (request: Parameters<CliproxyManagement>[0]) => {
    const forced = faults.status[`${request.method} ${request.path}`];
    if (forced !== undefined) return { status: forced, body: "" };
    if (request.method === "GET") return get(request.path);
    if (request.method !== "PUT") throw new Error("unexpected method");
    faults.beforeWrite?.();
    writes.push({ path: request.path, ifMatch: request.ifMatch });
    if (request.ifMatch !== etag()) return { status: 412, body: "" };
    return put(request.path, request.body);
  };
  const get = (path: string) => {
    if (path === "/config/api-keys" && faults.reads-- <= 0) throw new Error(CLIPROXY_HELPER_FAILURE);
    if (path === "/config/routing/force-model-prefix") return { status: 200, etag: etag(), body: JSON.stringify(config.forced) };
    const openai = config.openai?.map(entry => ({ ...entry, "auth-index": "7",
      keys: (entry.keys as Entry[]).map(key => ({ ...key, auth_index: "8" })) }));
    const codex = config.codex?.map(entry => ({ ...entry, "auth-index": "9" }));
    return { status: 200, etag: etag(), body: JSON.stringify({ gemini: config.gemini, "openai-compatibility": openai, codex }) };
  };
  const put = (path: string, body: unknown) => {
    const list = path === "/config/api-keys/openai-compatibility";
    const codex = path === "/config/api-keys/codex";
    const lost = codex ? faults.loseKey : list ? faults.lose : faults.loseFlag;
    if (lost !== "dropped") {
      if (codex) config.codex = structuredClone(body) as Entry[];
      else if (list) config.openai = structuredClone(body) as Entry[];
      else config.forced = body as boolean;
    }
    if (lost !== undefined) throw new Error(CLIPROXY_HELPER_FAILURE);
    return { status: 200, etag: etag(), body: '{"status":"ok"}' };
  };
  const manage: CliproxyManagement = request => new Promise(resolve => { resolve(answer(request)); });
  return { config, writes, faults, manage, endpoints: createCliproxyEndpoints(manage) };
}

const add = (name: string, key = secret()): CliproxyEndpointChange =>
  ({ action: "add", name, baseUrl: "http://127.0.0.1:1234/v1", models: ["vendor/model-a"], key });

const GUARD = "cairn-auto-guard";
const stored = (config: { openai: Entry[] | undefined }) => config.openai?.filter(entry => entry.name !== GUARD);

const refusal = (problem: keyof typeof ENDPOINT_INVALID) => (error: unknown) =>
  error instanceof CliproxyEndpointRefusal && error.message === ENDPOINT_INVALID[problem];

void test("an endpoint is added, changed, turned off, turned on and removed", async () => {
  const { config, endpoints } = balancer();
  await endpoints.change(add("local"));
  await endpoints.change({ action: "change", name: "local", models: ["model-b"] });
  await endpoints.change({ action: "off", name: "local" });
  assert.deepEqual(await endpoints.list(), [{ name: "local", baseUrl: "http://127.0.0.1:1234/v1", models: ["model-b"], enabled: false }]);
  await endpoints.change({ action: "on", name: "local" });
  assert.equal((await endpoints.list())[0]?.enabled, true);
  await endpoints.change({ action: "remove", name: "local" });
  assert.deepEqual(config.openai?.map(entry => entry.name), [GUARD]);
});

void test("an edit that changes nothing writes nothing", async () => {
  const { writes, endpoints } = balancer();
  await endpoints.change(add("local"));
  const count = writes.length;
  await endpoints.change({ action: "on", name: "local" });
  await endpoints.change({ action: "change", name: "local", models: ["vendor/model-a"] });
  assert.equal(writes.length, count);
});

void test("an incomplete, reserved, duplicate or unsafe endpoint is refused without a write", async () => {
  const { writes, endpoints } = balancer();
  await endpoints.change(add("taken"));
  const count = writes.length;
  const good = { action: "add", name: "other", baseUrl: "https://localhost/v1", models: ["m"], key: secret() } as const;
  const rows: ReadonlyArray<readonly [Partial<typeof good> | Record<string, unknown>, keyof typeof ENDPOINT_INVALID]> = [
    [{ name: "Upper" }, "name"], [{ name: "a/b" }, "name"],
    [{ name: "gemini" }, "reserved"], [{ name: "claude" }, "reserved"], [{ name: "codex" }, "reserved"],
    [{ name: "models" }, "reserved"], [{ name: "gemini-helium" }, "reserved"],
    [{ name: "taken" }, "exists"], [{ baseUrl: "" }, "url"], [{ baseUrl: "ftp://localhost" }, "url"],
    [{ baseUrl: "https://user:pass@localhost" }, "url"], [{ baseUrl: "https://localhost/v1?key=x" }, "url"],
    [{ baseUrl: "https://localhost/#x" }, "url"], [{ models: [] }, "models"], [{ models: ["m", "m"] }, "models"],
    [{ models: ["other"] }, "models"], [{ key: "" }, "key"],
  ];
  for (const [fields, problem] of rows) {
    await assert.rejects(endpoints.change({ ...good, ...fields }), refusal(problem), JSON.stringify(fields));
  }
  await assert.rejects(endpoints.change({ action: "off", name: "absent" }), refusal("missing"));
  assert.equal(writes.length, count);
});

void test("an endpoint is written under its own prefix, without cooldown, after forced prefixes are on", async () => {
  const { config, writes, endpoints } = balancer();
  await endpoints.change(add("local"));
  await endpoints.change(add("second"));
  assert.deepEqual(writes.map(write => write.path), ["/config/routing/force-model-prefix",
    "/config/api-keys/openai-compatibility", "/config/api-keys/openai-compatibility"]);
  assert.equal(config.forced, true);
  for (const entry of stored(config)!) {
    assert.equal(entry.prefix, entry.name);
    assert.equal(entry["disable-cooling"], true);
    assert.equal(entry["request-retry"], 0);
    assert.equal("auth-index" in entry, false);
  }
});

void test("a conflicting endpoint write keeps the other writer's list", async () => {
  const { config, faults, endpoints } = balancer();
  await endpoints.change(add("local"));
  faults.beforeWrite = () => { config.openai = [{ name: "theirs", keys: [], models: [] }]; };
  await assert.rejects(endpoints.change({ action: "off", name: "local" }), refusal("changed"));
  assert.deepEqual(config.openai?.map(entry => entry.name), ["theirs"]);
});

void test("a rename keeps every other field, and a taken or reserved name is refused", async () => {
  const { config, writes, endpoints } = balancer();
  await endpoints.change(add("local"));
  await endpoints.change(add("other"));
  Object.assign(config.openai![0]!, { headers: { "x-team": "a" }, models: [{ name: "m", alias: "short" }] });
  config.openai![1]!.prefix = "handmade";
  const stored = structuredClone(config.openai![0]!);
  const count = writes.length;
  const rename = (newName: string) => endpoints.change({ action: "rename", name: "local", newName });
  for (const [newName, problem] of [["other", "exists"], ["handmade", "exists"], ["codex", "reserved"], ["Upper", "name"],
    ["short", "models"], ["m", "models"]] as const) {
    await assert.rejects(rename(newName), refusal(problem), newName);
  }
  await rename("local");
  assert.equal(writes.length, count);
  await rename("moved");
  assert.deepEqual(config.openai![0], { ...stored, name: "moved", prefix: "moved" });
});

void test("a rename with a lost reply is confirmed only by the whole entry", async () => {
  const { config, faults, manage, endpoints } = balancer();
  await endpoints.change(add("local"));
  const rename = { action: "rename", name: "local", newName: "moved" } as const;
  faults.lose = "dropped";
  await assert.rejects(endpoints.change(rename), refusal("notSaved"));
  // Another writer took the new name while the reply was lost, and the old entry is still there.
  const raced = createCliproxyEndpoints(async request => {
    if (request.method === "PUT") {
      config.openai!.push({ name: "moved", keys: [], models: [] });
      throw new Error(CLIPROXY_HELPER_FAILURE);
    }
    return await manage(request);
  });
  await assert.rejects(raced.change(rename), refusal("unknown"));
  config.openai!.pop();
  faults.lose = "applied";
  await endpoints.change(rename);
});

void test("a change to an entry the caller was not shown writes nothing", async () => {
  const { config, writes, endpoints } = balancer();
  const digest = (stored: string) => createHash("sha256").update(stored).digest("hex");
  await endpoints.change(add("local"));
  const revision = (await endpoints.listRevised(digest))[0]!.revision;
  const count = writes.length;
  const refused = (name: string) => assert.rejects(endpoints.change({ action: "on", name }, undefined, { digest, revision }), refusal("changed"));
  // A new key leaves every listed field as it was.
  (config.openai![0]!.keys as Entry[])[0]!["api-key"] = secret();
  await refused("local");
  await refused("gone");
  assert.equal(writes.length, count);
});

void test("an endpoint change keeps the other endpoints, their keys and the Gemini pool", async () => {
  const { config, endpoints } = balancer();
  const pool = structuredClone(config.gemini);
  const keptKey = secret();
  await endpoints.change(add("kept", keptKey));
  await endpoints.change(add("local"));
  await endpoints.change({ action: "remove", name: "local" });
  assert.deepEqual(config.gemini, pool);
  assert.equal((config.openai?.[0]?.keys as Entry[])[0]?.["api-key"], keptKey);
});

void test("a new base URL needs the key again, and other changes keep the stored key", async () => {
  const { config, endpoints } = balancer();
  const key = secret();
  const next = secret();
  const stored = () => (config.openai?.[0]?.keys as Entry[])[0]?.["api-key"];
  await endpoints.change(add("local", key));
  await assert.rejects(endpoints.change({ action: "change", name: "local", baseUrl: "https://otherhost/v1" }), refusal("keyRequired"));
  await endpoints.change({ action: "change", name: "local", models: ["model-b"] });
  assert.equal(stored(), key);
  await endpoints.change({ action: "change", name: "local", baseUrl: "https://otherhost/v1", key: next });
  assert.equal(stored(), next);
});

void test("the endpoint list carries no key, header or URL secret", async () => {
  const { config, endpoints } = balancer();
  const hidden = secret();
  config.openai = [{ name: "hand", "base-url": `https://u:${hidden}@localhost/v1?k=${hidden}`,
    headers: { authorization: hidden }, keys: [{ "api-key": hidden }], models: [{ name: "m" }] }];
  assert.equal(JSON.stringify(await endpoints.list()).includes(hidden), false);
});

void test("a lost endpoint write reply is read back, and an unchanged list says it was not saved", async () => {
  const { faults, endpoints } = balancer();
  faults.lose = "applied";
  await endpoints.change(add("local"));
  faults.lose = "dropped";
  await assert.rejects(endpoints.change({ action: "off", name: "local" }), refusal("notSaved"));
  await assert.rejects(endpoints.change({ action: "remove", name: "local" }), refusal("notSaved"));
  faults.reads = 1;
  await assert.rejects(endpoints.change({ action: "off", name: "local" }), refusal("unknown"));
});

void test("an unclear key change says to run it again, and the second run writes nothing", async () => {
  const { faults, writes, endpoints } = balancer();
  await endpoints.change(add("local"));
  const change = { action: "change", name: "local", key: secret() } as const;
  faults.lose = "applied";
  faults.reads = 1;
  await assert.rejects(endpoints.change(change), refusal("keyUnknown"));
  faults.lose = undefined;
  faults.reads = Infinity;
  const count = writes.length;
  await endpoints.change(change);
  assert.equal(writes.length, count);
});

void test("a lost reply on the prefix flag is read back, and the write goes on", async () => {
  const applied = balancer();
  applied.faults.loseFlag = "applied";
  await applied.endpoints.change(add("local"));
  assert.deepEqual(stored(applied.config)?.map(entry => entry.name), ["local"]);
  const dropped = balancer();
  dropped.faults.loseFlag = "dropped";
  await assert.rejects(dropped.endpoints.change(add("local")), refusal("prefixes"));
  assert.equal(dropped.config.openai, undefined);
});

void test("a refused read, a refused write and an unconfirmed flag each have their own text", async () => {
  const rows = [["GET /config/api-keys", 500, "readRefused"], ["PUT /config/api-keys/openai-compatibility", 400, "writeRefused"],
    // A server error may come after the write, so the list decides.
    ["PUT /config/api-keys/openai-compatibility", 500, "notSaved"], ["PUT /config/routing/force-model-prefix", 500, "prefixes"]] as const;
  for (const [request, status, problem] of rows) {
    const { faults, endpoints } = balancer();
    faults.status[request] = status;
    await assert.rejects(endpoints.change(add("local")), refusal(problem), request);
  }
});

void test("the refusal table holds exactly these texts", () => {
  assert.deepEqual(ENDPOINT_INVALID, {
    name: "Name: lowercase letters, digits and hyphens.",
    reserved: "That name is reserved.",
    url: "Base URL: http or https, without user, query or fragment.",
    models: "Give each model once, and none named like the endpoint.",
    key: "Invalid endpoint API key.",
    exists: "That endpoint already exists.",
    missing: "No endpoint has that name.",
    keyRequired: "A new base URL needs the key again.",
    changed: "Endpoints changed. Run again.",
    conflict: "Endpoints changed. Run again.",
    unknown: "Result unknown. Check with: cairn model-gateway endpoint list",
    keyUnknown: "Result unknown. Run endpoint key again.",
    notSaved: "Not saved. Run it again.",
    invalidList: "Invalid CLIProxyAPI endpoint list.",
    readRefused: "CLIProxyAPI refused the endpoint read.",
    writeRefused: "CLIProxyAPI refused the endpoint update.",
    prefixes: "Forced model prefixes not confirmed.",
    prefixesNotSaved: "Forced model prefixes not confirmed.",
    prefixesUnknown: "Forced model prefixes not confirmed.",
  });
});

void test("endpoint names come from the volume, and an unreadable config gives an error", async () => {
  const reading = (config: string, exitCode = 0) => readCliproxyEndpointNames({
    run: () => Promise.resolve({ exitCode: 0, stdout: "" }),
    runWithInput: (_args, _input, _signal, output) => {
      output?.(`\0${config}`, "stdout");
      return Promise.resolve({ exitCode });
    },
  }, { name: "cliproxyapi", volume: "cliproxyapi-data", image: "image" });
  assert.deepEqual(await reading(JSON.stringify({ "api-keys": { "openai-compatibility": [{ name: "local" }, { name: GUARD }],
    codex: [{ prefix: "paid-work" }, { prefix: "handmade" }] } })), { endpoints: ["local"], paidKeys: ["work"] });
  assert.deepEqual(await reading(JSON.stringify({ "api-keys": { gemini: [] } })), { endpoints: [], paidKeys: [] });
  const half = await reading(JSON.stringify({ "api-keys": { "openai-compatibility": [{ name: "a\nb" }], codex: [{ prefix: "paid-work" }] } }));
  assert.ok(!(half instanceof Error) && half.endpoints instanceof Error);
  assert.deepEqual(half.paidKeys, ["work"]);
  assert.ok(await reading("x", 1) instanceof Error);
});

void test("every endpoint write stores the entry that catches auto, and no list shows it", async () => {
  const { config, endpoints } = balancer();
  await endpoints.change(add("local"));
  const guard = () => config.openai!.filter(entry => entry.name === GUARD);
  assert.equal(guard().length, 1);
  assert.equal(guard()[0]!.prefix, undefined);
  assert.deepEqual(guard()[0]!.models, [{ name: "auto" }]);
  assert.equal(guard()[0]!.disabled, false);
  assert.equal(guard()[0]!["disable-cooling"], true);
  guard()[0]!.disabled = true;
  await endpoints.change({ action: "off", name: "local" });
  assert.equal(guard()[0]!.disabled, false, "a guard that was switched off is switched on again");
  assert.deepEqual((await endpoints.list()).map(entry => entry.name), ["local"]);
  assert.deepEqual((await endpoints.listRevised(() => "r")).map(entry => entry.name), ["local"]);
  await assert.rejects(endpoints.change({ action: "remove", name: GUARD }), refusal("missing"));
});

void test("new and renamed endpoints may not take the reserved names, and an older one can leave them", async () => {
  const { config, endpoints } = balancer();
  for (const name of ["auto", GUARD, "paid-work", "grok"]) {
    await assert.rejects(endpoints.change(add(name)), refusal("reserved"), name);
  }
  await endpoints.change(add("local"));
  await assert.rejects(endpoints.change({ action: "rename", name: "local", newName: "paid-x" }), refusal("reserved"));
  config.openai = ["paid-old", "auto"].map(name => ({ name, prefix: name, keys: [], models: [] }));
  await endpoints.change({ action: "rename", name: "paid-old", newName: "old" });
  await endpoints.change({ action: "remove", name: "auto" });
  assert.deepEqual(stored(config)!.map(entry => entry.name), ["old"]);
});

const paidSecret = () => ["sk", "made", "up", randomBytes(12).toString("hex")].join("-");

void test("a paid key is written after the flag and the guard, under its own prefix, and removed by name", async () => {
  const { config, writes, manage } = balancer();
  const keys = createCliproxyPaidKeys(manage);
  const mapping = structuredClone(config.oauth);
  const key = paidSecret();
  assert.equal(await keys.add("work", key, undefined), "added");
  assert.deepEqual(writes.map(write => write.path),
    ["/config/routing/force-model-prefix", "/config/api-keys/openai-compatibility", "/config/api-keys/codex"]);
  assert.deepEqual(config.codex, [{ name: "paid-work", prefix: "paid-work", "base-url": "https://api.openai.com/v1", "disable-cooling": true,
    "request-retry": 0, "disable-image-generation": "passthrough", keys: [{ "api-key": key, "proxy-url": "direct" }] }]);
  assert.deepEqual(await keys.list(), ["work"]);
  assert.equal(await keys.remove("work", undefined, () => undefined), "removed");
  assert.deepEqual(config.codex, []);
  assert.deepEqual(config.oauth, mapping);
  assert.deepEqual(config.openai?.map(entry => entry.name), [GUARD]);
});

void test("a paid key name or key that is already held writes nothing", async () => {
  const { config, writes, manage } = balancer();
  const keys = createCliproxyPaidKeys(manage);
  const key = paidSecret();
  Object.assign(config.gemini[0]!, { keys: [{ "api-key": secret(), prefix: "Paid-Taken" }] });
  assert.equal(await keys.add("taken", key, undefined), "name-taken");
  assert.equal(writes.length, 0);
  await keys.add("work", key, undefined);
  const count = writes.length;
  assert.equal(await keys.add("work", paidSecret(), undefined), "name-taken");
  assert.equal(await keys.add("grok", paidSecret(), undefined), "name-taken");
  assert.equal(await keys.add("other", key, undefined), "already-added");
  assert.equal(writes.length, count);
});

void test("after a paid key is sent the exact entry is compared, and nothing says it was not added", async () => {
  const applied = balancer();
  applied.faults.loseKey = "applied";
  assert.equal(await createCliproxyPaidKeys(applied.manage).add("work", paidSecret(), undefined), "added");
  const dropped = balancer();
  dropped.faults.loseKey = "dropped";
  assert.equal(await createCliproxyPaidKeys(dropped.manage).add("work", paidSecret(), undefined), "unconfirmed");
  const refused = balancer();
  refused.faults.status["PUT /config/api-keys/codex"] = 412;
  assert.equal(await createCliproxyPaidKeys(refused.manage).add("work", paidSecret(), undefined), "unconfirmed");
  // The same name stored with another entry is not the key that was sent.
  const other = balancer();
  other.faults.loseKey = "dropped";
  const overtaken: CliproxyManagement = async (request, signal) => {
    if (request.method === "PUT" && request.path === "/config/api-keys/codex") other.config.codex = [{ prefix: "paid-work", keys: [{ "api-key": paidSecret() }] }];
    return await other.manage(request, signal);
  };
  assert.equal(await createCliproxyPaidKeys(overtaken).add("work", paidSecret(), undefined), "unconfirmed");
});

void test("a removal is confirmed by the list, and a change under the key write stops it", async () => {
  const { config, faults, manage } = balancer();
  const keys = createCliproxyPaidKeys(manage);
  await keys.add("work", paidSecret(), undefined);
  faults.loseKey = "dropped";
  assert.equal(await keys.remove("work", undefined, () => undefined), "unconfirmed");
  assert.equal(config.codex?.length, 1);
  const flagged = balancer();
  let turnedOff = false;
  const manageOff: CliproxyManagement = async (request, signal) => {
    const result = await flagged.manage(request, signal);
    if (request.method === "PUT" && request.path === "/config/api-keys/openai-compatibility") { flagged.config.forced = false; turnedOff = true; }
    return result;
  };
  assert.equal(await createCliproxyPaidKeys(manageOff).add("work", paidSecret(), undefined), "conflict");
  assert.equal(turnedOff, true);
  assert.equal(flagged.config.codex, undefined);
});
