import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createReplacingCommit, nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { readReceipt, receiptPath, recordReceipt } from "@cairn/contract/install-receipt";
import { headlessHerdrServiceSpec } from "@cairn/host-service";
import type { ServicePlan } from "../src/host-install-record.ts";
import { receiptSite } from "../src/install-receipt-writes.ts";
import { HERDR_CONFIG_VARIABLE, HERDR_SOCKET_VARIABLE, plannedHerdrUserVariables, reconcileUserVariables, type PlannedUserVariable } from "../src/windows-user-environment.ts";
import { fakeUserEnvironment } from "./support/fake-user-environment.mts";

const SOCKET = "D:\\Profiles\\Jane Doe\\.config\\herdr\\herdr.sock";
const OTHER = "D:\\herdr\\herdr.sock";
const socket = (planned?: string): PlannedUserVariable[] => [{ name: HERDR_SOCKET_VARIABLE, planned }];
const TASK = { kind: "windows-task", taskName: "cairn.herdr" } as const;
/** The state feed URL a Windows config holds for a socket path, as `windowsHostConfig` builds it. */
const pipeUrl = (path: string) => `unix:///${encodeURIComponent(`/./pipe/${path.replaceAll("\\", "/")}`)}`;

function herdrPlan(session?: string): ServicePlan {
  const spec = headlessHerdrServiceSpec({ target: TASK, daemon: { stateFeedUrl: pipeUrl(SOCKET), ...session === undefined ? {} : { session } },
    nodeDirectory: "C:\\node", herdrProgram: "C:\\tools\\herdr.exe", homeDirectory: "D:\\Profiles\\Jane Doe", configHome: "D:\\Profiles\\Jane Doe\\.config", logPath: "C:\\logs\\herdr.log" });
  return { spec, definitions: [], operation: "skip", digest: "d", adopted: false };
}

async function withReceipt(body: (environment: { LOCALAPPDATA: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cairn-user-env-"));
  try { await body({ LOCALAPPDATA: root }); } finally { await rm(root, { recursive: true, force: true }); }
}

void test("CAI-5773, CAI-5775: the planned values are the Herdr task's own HERDR_SOCKET_PATH and the config file its server reads, and none off Windows or without a Herdr task", () => {
  const values = (plans: readonly ServicePlan[], platform: NodeJS.Platform = "win32") => plannedHerdrUserVariables(plans, platform).map((variable) => variable.planned);
  const config = "D:\\Profiles\\Jane Doe\\.config\\herdr\\config.toml";
  assert.deepEqual(plannedHerdrUserVariables([herdrPlan()], "win32"), [{ name: HERDR_SOCKET_VARIABLE, planned: SOCKET }, { name: HERDR_CONFIG_VARIABLE, planned: config }]);
  assert.deepEqual(values([herdrPlan("secondary")]), [undefined, config], "a named session has its own socket but the same config file");
  assert.deepEqual(values([]), [undefined, undefined], "an external Herdr has no Herdr task");
  for (const platform of ["darwin", "linux"] as const) assert.deepEqual(values([herdrPlan()], platform), [undefined, undefined]);
});

const CASES = [
  { name: "absent is written", planned: SOCKET, calls: ["read", `set ${SOCKET}`], after: SOCKET, entries: [SOCKET], line: /^Set HERDR_SOCKET_PATH to D:\\Profiles\\Jane Doe/u },
  { name: "equal to a recorded value is not written again", live: SOCKET, recorded: SOCKET, planned: SOCKET, calls: ["read"], after: SOCKET, entries: [SOCKET] },
  { name: "a recorded value the plan changed is replaced", live: OTHER, recorded: OTHER, planned: SOCKET, calls: ["read", `set ${SOCKET}`], after: SOCKET, entries: [SOCKET], line: /^Set /u },
  { name: "a recorded value with no planned socket is removed", live: SOCKET, recorded: SOCKET, calls: ["read", "delete"], entries: [], line: /^Removed HERDR_SOCKET_PATH\.$/u },
  { name: "an unrecorded equal value is kept and named", live: SOCKET, planned: SOCKET, calls: ["read"], after: SOCKET, entries: [], line: /^HERDR_SOCKET_PATH kept: Cairn did not set it/u },
  { name: "an unrecorded different value is kept and named", live: OTHER, planned: SOCKET, calls: ["read"], after: OTHER, entries: [], line: /^HERDR_SOCKET_PATH kept: Cairn did not set it \(D:/u },
  { name: "absent with no planned socket stays absent", calls: ["read"], entries: [] },
] as const satisfies readonly { name: string; live?: string; recorded?: string; planned?: string; calls: readonly string[]; after?: string; entries: readonly string[]; line?: RegExp }[];

for (const row of CASES) void test(`CAI-5773 reconcile: ${row.name}, and a rerun only reads and leaves the receipt byte for byte`, () => withReceipt(async (environment) => {
  const site = receiptSite(environment, "win32", "install-host");
  if ("recorded" in row) await recordReceipt(environment, "win32", "install-host", { kind: "windows-user-env", name: HERDR_SOCKET_VARIABLE, value: row.recorded }, "created");
  const registry = fakeUserEnvironment("live" in row ? { [HERDR_SOCKET_VARIABLE]: row.live } : {});
  const lines: string[] = [];
  const reconcile = () => reconcileUserVariables({ site, variables: socket("planned" in row ? row.planned : undefined), registry: registry.change, print: (line) => lines.push(line) });
  await reconcile();
  assert.deepEqual(registry.calls, row.calls);
  assert.equal(registry.values.get(HERDR_SOCKET_VARIABLE), "after" in row ? row.after : undefined);
  const path = receiptPath(environment, "win32")!;
  const entries = (await readReceipt(path))?.entries.flatMap((entry) => entry.kind === "windows-user-env" && entry.ownership === "created" ? [entry.value] : []) ?? [];
  assert.deepEqual(entries, row.entries);
  assert.equal(lines.length, "line" in row ? 1 : 0, lines.join("\n"));
  if ("line" in row) assert.match(lines[0]!, row.line);
  const bytes = await readFile(path, "utf8").catch(() => "");
  registry.calls.splice(0);
  await reconcile();
  assert.deepEqual(registry.calls, ["read"]);
  assert.equal(await readFile(path, "utf8").catch(() => ""), bytes);
}));

void test("CAI-5773: a failed read or write prints one named line and never throws, and nothing is read off Windows", () => withReceipt(async (environment) => {
  for (const [fails, expected] of [["set", "HERDR_SOCKET_PATH not set: write: verify: registry refused"], ["read", "HERDR_SOCKET_PATH not set: read: read: registry refused"]] as const) {
    const lines: string[] = [];
    await reconcileUserVariables({ site: receiptSite(environment, "win32", "install-member"), variables: socket(SOCKET), registry: fakeUserEnvironment({}, fails).change, print: (line) => lines.push(line) });
    assert.deepEqual(lines, [expected]);
    assert.deepEqual((await readReceipt(receiptPath(environment, "win32")!))?.entries.filter((entry) => entry.kind === "windows-user-env") ?? [], [], "nothing is recorded for a failed write");
  }
  const lines: string[] = [];
  await reconcileUserVariables({ site: receiptSite(environment, "win32", "install-host"), variables: socket(SOCKET), registry: undefined, print: (line) => lines.push(line) });
  assert.deepEqual(lines, ["HERDR_SOCKET_PATH not set: this run has no registry access"]);
  for (const platform of ["darwin", "linux"] as const) {
    const registry = fakeUserEnvironment();
    await reconcileUserVariables({ site: receiptSite({ HOME: environment.LOCALAPPDATA }, platform, "install-host"), variables: socket(SOCKET), registry: registry.change, print: (line) => lines.push(line) });
    assert.deepEqual(registry.calls, []);
  }
}));

void test("CAI-5773: a receipt rewrite refused once with EBUSY is retried, and the removed value leaves no entry", () => withReceipt(async (environment) => {
  const site = receiptSite(environment, "win32", "install-host");
  await recordReceipt(environment, "win32", "install-host", { kind: "windows-user-env", name: HERDR_SOCKET_VARIABLE, value: SOCKET }, "created");
  const renames: string[] = [];
  const renameFile = async (from: string, to: string) => {
    renames.push(to);
    if (renames.length === 1) throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${to}'`), { code: "EBUSY" });
    await rename(from, to);
  };
  const receiptWrites = { ...nodeConfigWriteOperations, commitReplacing: createReplacingCommit({ platform: "win32", renameFile, wait: async () => {} }) };
  const registry = fakeUserEnvironment({ [HERDR_SOCKET_VARIABLE]: SOCKET });
  const lines: string[] = [];
  await reconcileUserVariables({ site, variables: socket(), registry: registry.change, print: (line) => lines.push(line), receiptWrites });
  assert.deepEqual(lines, ["Removed HERDR_SOCKET_PATH."]);
  assert.equal(renames.length, 2, "the busy rename is tried again");
  assert.deepEqual((await readReceipt(receiptPath(environment, "win32")!))?.entries.filter((entry) => entry.kind === "windows-user-env"), []);
}));
