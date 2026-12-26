import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { bootstrapRoot, itemIdentity, markReceipt, ownershipBefore, readReceipt, receiptPath, receiptRun, recordReceipt, type Ownership, type ReceiptItem } from "../src/install-receipt.ts";

/** A home whose bootstrap root is already there, as the bootstrap leaves it before anything records. */
async function scratch(body: (home: string) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-receipt-")));
  await mkdir(join(root, "home", ".local", "share", "cairn"), { recursive: true });
  try { await body(join(root, "home")); } finally { await rm(root, { recursive: true, force: true }); }
}

const AT = new Date("2026-10-25T05:00:00.000Z");

void test("CAI-3269: the receipt sits in the bootstrap root, Cairn under LOCALAPPDATA on Windows and .local/share/cairn under HOME elsewhere", () => {
  assert.equal(bootstrapRoot({ HOME: "/fixture/home" }, "darwin"), join("/fixture/home", ".local", "share", "cairn"));
  assert.equal(bootstrapRoot({ HOME: "/fixture/home", LOCALAPPDATA: "/fixture/local" }, "win32"), join("/fixture/local", "Cairn"));
  assert.equal(receiptPath({ HOME: "/fixture/home" }, "darwin"), join("/fixture/home", ".local", "share", "cairn", "install-receipt.jsonl"));
  assert.equal(bootstrapRoot({ HOME: "/fixture/home", USERPROFILE: "/fixture/profile" }, "win32"), join("/fixture/profile", "AppData", "Local", "Cairn"));
  assert.equal(bootstrapRoot({ HOME: "/fixture/home", LOCALAPPDATA: "" }, "win32"), join("/fixture/home", "AppData", "Local", "Cairn"));
  for (const [environment, platform] of [[{}, "darwin"], [{ HOME: "relative" }, "darwin"], [{ LOCALAPPDATA: "relative", USERPROFILE: "relative" }, "win32"], [{ LOCALAPPDATA: "" }, "win32"]] as const) {
    assert.equal(bootstrapRoot(environment, platform), undefined, JSON.stringify(environment));
  }
});

void test("CAI-3269: entries read back in order with run and ownership, and the first entry for a thing wins on a rerun", async () => scratch(async (home) => {
  const environment = { HOME: home };
  const folder = join(home, "tools");
  assert.equal(await ownershipBefore(folder), "created");
  assert.equal(await ownershipBefore(join(home, "bin"), "shared"), "shared");
  await markReceipt(environment, "darwin", "bootstrap", "begin", AT);
  await recordReceipt(environment, "darwin", "bootstrap", { kind: "folder", path: folder }, "created", AT);
  await recordReceipt(environment, "darwin", "bootstrap", { kind: "line", path: join(home, ".zprofile"), text: "export PATH=x:\"$PATH\"" }, "shared", AT);
  await mkdir(folder, { recursive: true });
  assert.equal(await ownershipBefore(folder), "pre-existing");
  await recordReceipt(environment, "darwin", "bootstrap", { kind: "folder", path: folder }, "pre-existing", AT);
  await markReceipt(environment, "darwin", "bootstrap", "end", AT);
  const receipt = await readReceipt(receiptPath(environment, "darwin")!);
  assert.deepEqual(receipt?.entries.map(({ kind, ownership }) => [kind, ownership]), [["folder", "created"], ["line", "shared"]]);
  assert.deepEqual(receipt?.runs, [{ run: receiptRun(), writer: "bootstrap", at: AT.toISOString(), ended: true }]);
  assert.equal(receipt?.torn, false);
  assert.deepEqual(receipt?.unreadable, []);
}));

void test("CAI-3269: a run that records nothing new writes nothing, not even its markers, and leaves the receipt byte for byte", async () => scratch(async (home) => {
  const environment = { HOME: home };
  const path = receiptPath(environment, "darwin")!;
  await markReceipt(environment, "darwin", "install-host", "begin", AT);
  await markReceipt(environment, "darwin", "install-host", "end", AT);
  assert.equal(await readReceipt(path), undefined, "a run that recorded nothing leaves no receipt");
  await markReceipt(environment, "darwin", "install-host", "begin", AT);
  await recordReceipt(environment, "darwin", "install-host", { kind: "folder", path: join(home, "state") }, "created", AT);
  await markReceipt(environment, "darwin", "install-host", "end", AT);
  const first = await readFile(path, "utf8");
  assert.deepEqual(first.trim().split("\n").map((line) => (JSON.parse(line) as { kind: string }).kind), ["begin", "folder", "end"]);
  await markReceipt(environment, "darwin", "install-host", "begin", AT);
  await recordReceipt(environment, "darwin", "install-host", { kind: "folder", path: join(home, "state") }, "pre-existing", AT);
  await markReceipt(environment, "darwin", "install-host", "end", AT);
  assert.equal(await readFile(path, "utf8"), first);
}));

const FIXTURE_HOME = "/fixture/home";
const ITEMS: readonly ReceiptItem[] = [
  { kind: "folder", path: join(FIXTURE_HOME, "tools") }, { kind: "file", path: join(FIXTURE_HOME, "bin", "cairn") }, { kind: "line", path: join(FIXTURE_HOME, ".zprofile"), text: "export PATH=x" },
  { kind: "docker", object: "volume", name: "teamclaude-data" }, { kind: "git-config", key: "credential.helper", value: "!gh auth git-credential" },
  { kind: "launchd", label: "cairn.sidecar", plist: join(FIXTURE_HOME, "Library", "LaunchAgents", "cairn.sidecar.plist") },
  { kind: "remote", resource: "tunnel", name: "cairn-node", id: "tunnel-id", where: "Zero Trust > Networks > Tunnels" },
  { kind: "docker", object: "image", name: "cairn-balancer:1", id: `sha256:${"e".repeat(64)}` }, { kind: "mcp", cli: "claude", name: "cairn-corpus" },
  { kind: "agent-cli", cli: "codex", paths: [join(FIXTURE_HOME, ".local", "bin", "codex")], kept: [join(FIXTURE_HOME, ".local", "share", "codex")] },
  { kind: "path-segment", segment: join(FIXTURE_HOME, ".local", "bin") }, { kind: "windows-user-env", name: "HERDR_SOCKET_PATH", value: "D:\\Profiles\\Jane Doe\\herdr.sock" },
];
const OWNERSHIPS: readonly Ownership[] = ["created", "pre-existing", "shared"];

void test("CAI-3269 property: the receipt reads back the first entry for each thing in order, and a rerun leaves it byte for byte", async () => {
  const writes = fc.array(fc.record({ item: fc.constantFrom(...ITEMS), ownership: fc.constantFrom(...OWNERSHIPS) }), { minLength: 1, maxLength: 12 });
  await fc.assert(fc.asyncProperty(writes, async (sequence) => scratch(async (home) => {
    const environment = { HOME: home };
    for (const { item, ownership } of sequence) await recordReceipt(environment, "darwin", "install-host", item, ownership, AT);
    await markReceipt(environment, "darwin", "install-host", "end", AT);
    const path = receiptPath(environment, "darwin")!;
    const first = new Map<string, { item: ReceiptItem; ownership: Ownership }>();
    for (const write of sequence) if (!first.has(itemIdentity(write.item))) first.set(itemIdentity(write.item), write);
    const receipt = await readReceipt(path);
    assert.deepEqual(receipt?.entries, [...first.values()].map(({ item, ownership }) => ({ at: AT.toISOString(), run: receiptRun(), writer: "install-host", ownership, ...item })));
    const bytes = await readFile(path, "utf8");
    await markReceipt(environment, "darwin", "install-host", "begin", AT);
    for (const { item, ownership } of sequence) await recordReceipt(environment, "darwin", "install-host", item, ownership, AT);
    await markReceipt(environment, "darwin", "install-host", "end", AT);
    assert.equal(await readFile(path, "utf8"), bytes);
  })), { numRuns: 20 });
});

void test("CAI-3269: a complete last line without a newline is read, not torn, and two writers in one process are two runs", async () => scratch(async (home) => {
  const environment = { HOME: home };
  await recordReceipt(environment, "darwin", "install-host", { kind: "folder", path: join(home, "state") }, "created", AT);
  await markReceipt(environment, "darwin", "install-host", "end", AT);
  await recordReceipt(environment, "darwin", "model-gateway", { kind: "docker", object: "volume", name: "teamclaude-data" }, "created", AT);
  const path = receiptPath(environment, "darwin")!;
  await appendFile(path, JSON.stringify({ at: AT.toISOString(), run: "r", writer: "w", kind: "file", path: join(home, "x"), ownership: "created" }));
  const receipt = await readReceipt(path);
  assert.equal(receipt?.torn, false);
  assert.equal(receipt?.entries.length, 3);
  assert.deepEqual(receipt?.runs.map(({ writer, ended }) => [writer, ended]), [["install-host", true], ["model-gateway", false]]);
}));

void test("a legacy tunnel receipt remains readable without the cloudflared path", async () => scratch(async (home) => {
  const path = receiptPath({ HOME: home }, "darwin")!;
  const entry = { at: AT.toISOString(), run: "legacy", writer: "setup", kind: "remote", resource: "tunnel",
    name: "cairn-node", id: "tunnel-id", where: "Zero Trust > Networks > Tunnels", ownership: "created" };
  await writeFile(path, JSON.stringify({ ...entry, cloudflared: join(home, "tools", "cloudflared") }) + "\n");
  const receipt = await readReceipt(path);
  assert.deepEqual(receipt?.unreadable, []);
  assert.deepEqual(receipt?.entries, [entry]);
}));

void test("CAI-3269: a run with no end marker shows as unfinished, and a cut-off last line is torn", async () => scratch(async (home) => {
  const environment = { HOME: home };
  await markReceipt(environment, "darwin", "install-host", "begin", AT);
  await recordReceipt(environment, "darwin", "install-host", { kind: "docker", object: "volume", name: "teamclaude-data" }, "created", AT);
  const path = receiptPath(environment, "darwin")!;
  await appendFile(path, "{\"at\":\"x\",\"run\":\"r\",\"writer\":\"w\",\"kind\":\"folder\"}\n{\"at\":\"2026");
  const receipt = await readReceipt(path);
  assert.equal(receipt?.runs[0]?.ended, false);
  assert.equal(receipt?.torn, true);
  assert.deepEqual(receipt?.unreadable, [3, 4]);
  assert.equal(receipt?.entries.length, 1);
}));

void test("CAI-3269: no receipt reads as none, and a write that cannot be recorded throws and leaves the receipt as it was", async () => scratch(async (home) => {
  const environment = { HOME: home };
  const path = receiptPath(environment, "darwin")!;
  assert.equal(await readReceipt(path), undefined);
  await recordReceipt(environment, "darwin", "setup", { kind: "file", path: join(home, "kept") }, "created", AT);
  const before = await readFile(path, "utf8");
  const invalid = [{ kind: "file", path: "relative" }, { kind: "line", path: join(home, ".profile"), text: "two\nlines" }, { kind: "agent-cli", cli: "claude", paths: [] },
    { kind: "remote", resource: "tunnel", name: "cairn-node" }, { kind: "service", path: join(home, "x") }];
  for (const item of invalid) await assert.rejects(recordReceipt(environment, "darwin", "setup", item as never, "created", AT), /invalid entry/u);
  await assert.rejects(recordReceipt(environment, "darwin", "setup", { kind: "file", path: join(home, "x") }, "owned" as never, AT), /invalid entry/u);
  await assert.rejects(recordReceipt({}, "darwin", "setup", { kind: "file", path: join(home, "x") }, "created", AT), /HOME is not an absolute folder/u);
  assert.equal(await readFile(path, "utf8"), before);
  await writeFile(path, "");
  assert.deepEqual((await readReceipt(path))?.entries, []);
  assert.equal((await readReceipt(path))?.torn, false);
}));

void test("CAI-3286: the first record in an empty home names the receipt folder it creates as created, the folders above it as shared, and never home", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-receipt-")));
  try {
    const home = join(root, "home");
    const environment = { HOME: home };
    await recordReceipt(environment, "darwin", "setup", { kind: "folder", path: join(home, "tools") }, "created", AT);
    const receipt = await readReceipt(receiptPath(environment, "darwin")!);
    assert.deepEqual(receipt?.entries.map(({ kind, ownership, ...item }) => [kind, ownership, "path" in item ? item.path : ""]), [
      ["folder", "shared", join(home, ".local")], ["folder", "shared", join(home, ".local", "share")],
      ["folder", "created", join(home, ".local", "share", "cairn")], ["folder", "created", join(home, "tools")],
    ]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("CAI-3361: receipt merges replace kept folders, add CLI paths and image IDs, and preserve first-entry metadata", async () => scratch(async (home) => {
  const environment = { HOME: home };
  const path = receiptPath(environment, "darwin")!;
  const [bin, data, theirs] = [join(home, ".local", "bin", "claude"), join(home, ".local", "share", "claude"), join(home, ".local", "share", "claude-old")];
  const id = `sha256:${"c".repeat(64)}`;
  await recordReceipt(environment, "darwin", "setup", { kind: "agent-cli", cli: "claude", paths: [data] }, "created", AT);
  await recordReceipt(environment, "darwin", "setup", { kind: "agent-cli", cli: "claude", paths: [bin], kept: [theirs] }, "pre-existing", AT);
  await recordReceipt(environment, "darwin", "model-gateway", { kind: "docker", object: "image", name: "balancer:1" }, "created", AT);
  await recordReceipt(environment, "darwin", "model-gateway", { kind: "docker", object: "image", name: "balancer:1", id }, "pre-existing", AT);
  await recordReceipt(environment, "darwin", "model-gateway", { kind: "docker", object: "image", name: "balancer:1", id: `sha256:${"d".repeat(64)}` }, "created", AT);
  const bytes = await readFile(path, "utf8");
  await recordReceipt(environment, "darwin", "setup", { kind: "agent-cli", cli: "claude", paths: [bin, data] }, "created", AT);
  assert.equal(await readFile(path, "utf8"), bytes, "a line that adds nothing is not written");
  const entries = (await readReceipt(path))?.entries.map((entry) => entry.kind === "agent-cli" ? [entry.ownership, entry.paths, entry.kept] : entry.kind === "docker" ? [entry.ownership, entry.id] : []);
  assert.deepEqual(entries, [["created", [data, bin], [theirs]], ["created", id]]);
  const first = { at: AT.toISOString(), run: "earlier-run", writer: "setup", ownership: "shared", kind: "agent-cli", cli: "claude" } as const;
  for (const keptFirst of [false, true]) {
    await writeFile(path, JSON.stringify({ ...first, paths: keptFirst ? [] : [data], ...keptFirst ? { kept: [data] } : {} }) + "\n");
    await recordReceipt(environment, "darwin", "install-member", { kind: "agent-cli", cli: "claude", paths: keptFirst ? [data, bin] : [bin], ...keptFirst ? {} : { kept: [data] } }, "pre-existing", new Date("2026-10-26T05:00:00.000Z"));
    assert.equal((JSON.parse((await readFile(path, "utf8")).trim().split("\n").at(-1)!) as { writer: string }).writer, "install-member");
    assert.deepEqual((await readReceipt(path))?.entries, [{ ...first, paths: [data, bin] }]);
  }
}));

void test("CAI-3250: an agent-trust entry reads back with its prior, a re-seed keeps the first prior, and a malformed one is not an entry", async () => scratch(async (home) => {
  const environment = { HOME: home };
  const path = receiptPath(environment, "darwin")!;
  const config = join(home, ".claude.json");
  const trust = { kind: "agent-trust", cli: "claude", path: config, key: join(home, "work"), field: "hasTrustDialogAccepted", written: true } as const;
  await recordReceipt(environment, "darwin", "connector", { ...trust, prior: { state: "value", value: false } }, "shared", AT);
  await recordReceipt(environment, "darwin", "connector", { ...trust, prior: { state: "absent" }, entryAdded: true }, "shared", AT);
  await recordReceipt(environment, "darwin", "connector", { kind: "agent-trust", cli: "codex", path: config, key: home, field: "trust_level", written: "trusted", prior: { state: "absent" } }, "shared", AT);
  const malformed = [{ ...trust, cli: "codex" }, { ...trust, written: "trusted" }, { ...trust, field: "hasCompletedOnboarding" }, { ...trust, key: "" }, { ...trust, path: "relative" },
    { ...trust, prior: { state: "maybe" } }, { ...trust, prior: { state: "absent", value: 1 } }, { ...trust, entryAdded: false }, { ...trust, prior: { state: "absent" }, field: "trust_level", cli: "codex", written: "trusted", entryAdded: true }];
  const lines = malformed.map((item) => JSON.stringify({ at: AT.toISOString(), run: "r", writer: "connector", ownership: "shared", prior: { state: "absent" }, ...item }));
  await appendFile(path, `${lines.join("\n")}\n`);
  const receipt = await readReceipt(path);
  assert.deepEqual(receipt?.entries.filter((entry) => entry.kind === "agent-trust").map(({ cli, prior }) => [cli, prior]), [["claude", { state: "value", value: false }], ["codex", { state: "absent" }]]);
  assert.equal(receipt?.unreadable.length, malformed.length);
}));

void test("CAI-5773: a User environment entry is one per name and value without case, a new value is a second entry, and one with no value is not an entry", async () => scratch(async (home) => {
  const environment = { HOME: home };
  const path = receiptPath(environment, "darwin")!;
  const entry = (value: string) => ({ kind: "windows-user-env", name: "HERDR_SOCKET_PATH", value }) as const;
  await recordReceipt(environment, "darwin", "install-host", entry("D:\\Profiles\\a\\herdr.sock"), "created", AT);
  await recordReceipt(environment, "darwin", "install-member", { ...entry("d:\\profiles\\A\\HERDR.SOCK"), name: "herdr_socket_path" }, "created", AT);
  await recordReceipt(environment, "darwin", "install-host", entry("D:\\herdr.sock"), "created", AT);
  await appendFile(path, `${JSON.stringify({ at: AT.toISOString(), run: "r", writer: "install-host", ownership: "created", kind: "windows-user-env", name: "HERDR_SOCKET_PATH", value: "" })}\n`);
  const receipt = await readReceipt(path);
  assert.deepEqual(receipt?.entries.filter((item) => item.kind === "windows-user-env").map((item) => item.kind === "windows-user-env" && item.value), ["D:\\Profiles\\a\\herdr.sock", "D:\\herdr.sock"]);
  assert.equal(receipt?.unreadable.length, 1);
}));
