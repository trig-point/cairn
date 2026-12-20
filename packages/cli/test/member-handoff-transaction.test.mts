import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { applyMemberHandoff, readMemberHandoffJournal, type HandoffPlan } from "../src/member-handoff-transaction.ts";
import { assertGatewayClientPorts } from "../src/gateway-client-preflight.ts";

const ROLES = ["copy", "config", "mode", "credential", "plist", "record", "answers"] as const;
const present = (path: string) => lstat(path).then(() => true, () => false);

async function fixture(context?: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cairn-handoff-"));
  context?.after(() => rm(root, { recursive: true, force: true }));
  const files = Object.fromEntries([...ROLES, "ca"].map(name => [name, join(root, name)])) as Record<string, string>;
  const journal = join(root, "journal");
  for (const name of ["config", "mode", "ca"]) await writeFile(files[name]!, "original " + name, { mode: 0o600 });
  const service = { legacy: true, disabled: false, oldPidLive: true, managed: false, herdr: 42 };
  const calls = { stops: [] as boolean[], confirms: [] as boolean[], herdr: [] as (boolean | undefined)[] };
  let failAt = "";
  const fail = (step: string) => { if (failAt === step) { failAt = ""; throw Error("injected " + step); } };
  const plan: HandoffPlan = {
    files: ROLES.map(role => ({
      role, path: files[role]!, text: role === "copy" ? "original config" : "new " + role,
      ...(role === "config" || role === "mode" ? { before: "original " + role } : {}),
    })),
    stopLegacy() { service.disabled = true; service.legacy = false; if (failAt !== "legacy exit") service.oldPidLive = false; return Promise.resolve(); },
    legacyGone() { return Promise.resolve(service.disabled && !service.legacy && !service.oldPidLive); },
    startManaged() { assert.equal(service.oldPidLive, false, "qualified PID still alive"); service.managed = true; return Promise.resolve(); },
    stopManaged(ownsDefinition) { calls.stops.push(ownsDefinition); service.managed = false; return Promise.resolve(); },
    async restoreLegacy(checkFiles) { assert.equal(service.managed, false); await checkFiles(); service.disabled = false; service.legacy = true; service.oldPidLive = true; },
    async ready() { await writeFile(files.ca!, "runtime update"); fail("readiness"); },
    async confirmManaged() { calls.confirms.push(await present(files.record!)); },
    verifyHerdr(recovery) { calls.herdr.push(recovery); assert.equal(service.herdr, 42); return Promise.resolve(); },
  };
  return { root, files, journal, plan, service, calls, fail, inject: (step: string) => { failAt = step; } };
}

void test("handoff failures recover one connector and the original config and gateway state", { skip: process.platform === "win32" }, async () => {
  for (const phase of ["copy", "legacy exit", "config swap", "readiness", "answers commit"]) {
    const state = await fixture();
    try {
      state.inject(phase);
      await assert.rejects(applyMemberHandoff(state.journal, state.plan, step => state.fail(step)), /injected|legacy connector/u, phase);
      assert.deepEqual(state.service, { legacy: true, disabled: false, oldPidLive: true, managed: false, herdr: 42 }, phase);
      assert.deepEqual(state.calls.stops, ["readiness", "answers commit"].includes(phase) ? [true] : [], phase);
      for (const name of ["config", "mode"]) assert.equal(await readFile(state.files[name]!, "utf8"), "original " + name, phase);
      for (const name of ["record", "answers", "credential", "plist", "copy"]) await assert.rejects(readFile(state.files[name]!), { code: "ENOENT" });
      assert.equal(await readFile(state.files.ca!, "utf8"), ["readiness", "answers commit"].includes(phase) ? "runtime update" : "original ca", phase);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  }
});

void test("a foreign listener blocks handoff before it writes or stops the legacy connector", { skip: process.platform === "win32" }, async (context) => {
  const state = await fixture(context);
  const listener = await openListener("0.0.0.0");
  context.after(() => closeListener(listener));
  const { port } = listener.address() as AddressInfo;
  const inspection = process.platform === "darwin" ? {} : { inspect: () => Promise.resolve([{ pid: process.pid, name: "node" }]) };
  if (process.platform === "darwin") await closeListener(await openListener("127.0.0.1", port));
  const stopLegacy = context.mock.fn(() => state.plan.stopLegacy());
  const filesBefore = await readdir(state.root);
  const plan = { ...state.plan, stopLegacy, gatewayPorts: { ports: { claude: port }, ...inspection, owned: () => Promise.resolve([]) } };
  await assert.rejects(applyMemberHandoff(state.journal, plan, checkpoint => assert.fail(`Unexpected checkpoint: ${checkpoint}`)),
    new RegExp(`gateway-client-port-in-use: claude port ${port} is held by .* \\(PID ${process.pid}\\)`, "u"));
  assert.equal(stopLegacy.mock.callCount(), 0);
  assert.deepEqual(await readdir(state.root), filesBefore);
  assert.equal(await readFile(state.files.config!, "utf8"), "original config");
  assert.equal(await applyMemberHandoff(state.journal, { ...plan, gatewayPorts: { ...plan.gatewayPorts, owned: () => Promise.resolve([process.pid]) } }), "committed");
});

async function openListener(host: string, port = 0) {
  const listener = createServer().listen(port, host);
  await once(listener, "listening");
  return listener;
}
function closeListener(listener: Awaited<ReturnType<typeof openListener>>) {
  return new Promise<void>((resolve, reject) => listener.close(error => error === undefined ? resolve() : reject(error)));
}
function preflightWithoutInspection(port: number, platform: NodeJS.Platform) {
  return assertGatewayClientPorts({ ports: { codex: port }, platform, owned: () => Promise.resolve([]),
    inspect: () => Promise.reject(new Error("Cannot run listener probe")) });
}

void test("Linux binds the port when listener inspection fails", async () => {
  const listener = await openListener("127.0.0.1");
  const { port } = listener.address() as AddressInfo;
  try { await assert.rejects(preflightWithoutInspection(port, "linux"), /gateway-client-port-in-use/u); }
  finally { await closeListener(listener); }
  await preflightWithoutInspection(port, "linux");
});

for (const platform of ["darwin", "win32"] as const) {
  void test(`${platform} refuses a free port when listener inspection fails`, async () => {
    const listener = await openListener("127.0.0.1");
    const { port } = listener.address() as AddressInfo;
    await closeListener(listener);
    await assert.rejects(preflightWithoutInspection(port, platform), /gateway-client-port-unavailable/u);
  });
}

void test("handoff commits both records only after managed readiness", { skip: process.platform === "win32" }, async context => {
  const state = await fixture(context);
  const plan = { ...state.plan, async ready() {
    for (const name of ["record", "answers"]) await assert.rejects(readFile(state.files[name]!), { code: "ENOENT" });
    await state.plan.ready();
  } };
  assert.equal(await applyMemberHandoff(state.journal, plan), "committed");
  assert.deepEqual(state.service, { legacy: false, disabled: true, oldPidLive: false, managed: true, herdr: 42 });
  assert.deepEqual(state.calls.confirms, [false, true]);
  for (const name of ["record", "answers"]) assert.equal(await readFile(state.files[name]!, "utf8"), "new " + name);
  await assert.rejects(readFile(state.journal), { code: "ENOENT" });
});

void test("a newly published file keeps a single link", { skip: process.platform === "win32" }, async context => {
  const state = await fixture(context);
  await assert.rejects(applyMemberHandoff(state.journal, state.plan, async step => {
    if (step === "copy") throw Error("links " + (await lstat(state.files.copy!)).nlink);
  }), /links 1/u);
});

void test("recovery keeps identical replacements and reports different ones", { skip: process.platform === "win32" }, async () => {
  for (const [name, text] of [["record", "new record"], ["answers", "new answers"], ["record", "foreign record"], ["plist", "foreign plist"]] as const) {
    const state = await fixture();
    try {
      const path = state.files[name]!;
      const replacement = join(state.root, "replacement");
      await writeFile(replacement, text, { mode: 0o600 });
      const interrupted = { ...state.plan, stopManaged: () => Promise.reject(Error("interrupted rollback")) };
      await assert.rejects(applyMemberHandoff(state.journal, interrupted, async step => {
        if (step === "answers commit") {
          await rename(replacement, path);
          throw Error("interrupted commit");
        }
      }), /interrupted rollback/u);
      assert.equal(await readFile(state.files.config!, "utf8"), "new config");
      if (text.startsWith("new")) assert.equal(await applyMemberHandoff(state.journal, state.plan), "recovered");
      else {
        await assert.rejects(applyMemberHandoff(state.journal, state.plan), new RegExp(`${path} was replaced`, "u"));
        assert.ok(await readMemberHandoffJournal(state.journal));
      }
      assert.equal(await readFile(path, "utf8"), text);
      assert.equal(await readFile(state.files.config!, "utf8"), "original config");
      assert.equal(state.service.legacy, true);
      assert.equal(state.service.managed, false);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  }
});

void test("handoff refuses publication after managed readiness is lost", { skip: process.platform === "win32" }, async context => {
  const state = await fixture(context);
  let ready = true;
  const plan = { ...state.plan, verifyHerdr() { if (state.service.managed) ready = false; return Promise.resolve(); },
    async confirmManaged() { await state.plan.confirmManaged(); if (!ready) throw Error("lost managed readiness"); } };
  await assert.rejects(applyMemberHandoff(state.journal, plan), /lost managed readiness/u);
  assert.deepEqual(state.calls.confirms, [false]);
  assert.equal(state.service.legacy, true);
  assert.equal(state.service.managed, false);
  await assert.rejects(readFile(state.files.record!), { code: "ENOENT" });
});

void test("resumed rollback reports both failures and refuses to start legacy against a replaced config", { skip: process.platform === "win32" }, async context => {
  const state = await fixture(context);
  state.inject("readiness");
  const failRestart = { ...state.plan, restoreLegacy: () => Promise.reject(Error("restart interrupted")) };
  await assert.rejects(applyMemberHandoff(state.journal, failRestart), (error: unknown) => error instanceof AggregateError
    && (error.errors as Error[]).map(item => item.message).join() === "injected readiness,restart interrupted");
  await writeFile(state.files.config!, "foreign config");
  await assert.rejects(applyMemberHandoff(state.journal, state.plan), /config was replaced/u);
  assert.equal(state.service.legacy, false);
  assert.ok(await readFile(state.journal));
});

void test("legacy does not start when config changes inside the restart", { skip: process.platform === "win32" }, async context => {
  const state = await fixture(context);
  state.inject("readiness");
  const swap = { ...state.plan, async restoreLegacy(checkFiles: () => Promise<void>) {
    await writeFile(state.files.config!, "foreign config");
    await state.plan.restoreLegacy(checkFiles);
  } };
  await assert.rejects(applyMemberHandoff(state.journal, swap), /config was replaced/u);
  assert.equal(state.service.legacy, false);
  assert.ok(await readMemberHandoffJournal(state.journal));
});

void test("rollback restores the connector while keeping foreign setup answers", { skip: process.platform === "win32" }, async context => {
  const state = await fixture(context);
  await writeFile(state.files.answers!, "prior answers", { mode: 0o600 });
  const plan = { ...state.plan, files: state.plan.files.map(file => file.path === state.files.answers ? { ...file, before: "prior answers" } : file) };
  await assert.rejects(applyMemberHandoff(state.journal, plan, async step => {
    if (step !== "answers commit") return;
    const foreign = join(state.root, "foreign-answers");
    await writeFile(foreign, "foreign answers", { mode: 0o600 });
    await rename(foreign, state.files.answers!);
    throw Error("interrupted commit");
  }), /answers was replaced/u);
  assert.equal(state.service.legacy, true);
  assert.equal(state.service.managed, false);
  assert.equal(await readFile(state.files.config!, "utf8"), "original config");
  assert.equal(await readFile(state.files.answers!, "utf8"), "foreign answers");
  assert.ok(await readFile(state.journal));
});

void test("unsafe foreign answers do not block restoring the connector", { skip: process.platform === "win32" }, async () => {
  for (const unsafe of ["symlink", "group-writable"]) {
    const state = await fixture();
    try {
      const answers = state.files.answers!;
      await assert.rejects(applyMemberHandoff(state.journal, state.plan, async step => {
        if (step !== "answers commit") return;
        await rm(answers);
        if (unsafe === "symlink") await symlink(state.files.ca!, answers);
        else { await writeFile(answers, "foreign answers"); await chmod(answers, 0o620); }
        throw Error("interrupted commit");
      }), new RegExp(`${answers} is unsafe or unreadable`, "u"), unsafe);
      assert.equal(state.service.legacy, true, unsafe);
      assert.equal(state.service.managed, false, unsafe);
      assert.ok(state.calls.herdr.includes(true), unsafe);
      assert.equal(await readFile(state.files.config!, "utf8"), "original config", unsafe);
      if (unsafe === "symlink") assert.equal(await readlink(answers), state.files.ca);
      else assert.equal(await readFile(answers, "utf8"), "foreign answers");
      assert.ok(await readMemberHandoffJournal(state.journal), unsafe);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  }
});

void test("staging recovery keeps a backup that no longer matches the original", { skip: process.platform === "win32" }, async () => {
  const state = await fixture();
  try {
    let intents = 0;
    await assert.rejects(applyMemberHandoff(state.journal, state.plan, async step => {
      if (step !== "stage intent" || ++intents !== 2) return;
      await writeFile(join(state.root, "foreign"), "foreign config", { mode: 0o600 });
      await rename(join(state.root, "foreign"), state.files.config!);
    }), /does not match the original/u);
    const journal = await readMemberHandoffJournal(state.journal);
    assert.ok(journal);
    assert.equal(await readFile(`${state.files.config}.${journal.id}.handoff-original`, "utf8"), "foreign config");
  } finally { await rm(state.root, { recursive: true, force: true }); }
});

void test("staging recovery does not forget an unidentified staged credential", { skip: process.platform === "win32" }, async () => {
  const state = await fixture();
  try {
    const id = "3f00fedd-fded-4287-969a-284cdf8cf773";
    const staged = state.files.credential! + "." + id + ".handoff-next";
    await writeFile(staged, "new credential", { mode: 0o600 });
    await writeFile(state.journal, JSON.stringify({ id, phase: "staging", files: state.plan.files.map(({ path }) => ({ path })) }), { mode: 0o600 });
    await assert.rejects(applyMemberHandoff(state.journal, state.plan), /is not the staged file/u);
    assert.ok((await readdir(state.root)).includes("journal"));
    assert.equal(await readFile(staged, "utf8"), "new credential");
  } finally { await rm(state.root, { recursive: true, force: true }); }
});

void test("staging recovery removes an empty stage file created before its intent was saved", { skip: process.platform === "win32" }, async () => {
  const state = await fixture();
  try {
    const id = "3f00fedd-fded-4287-969a-284cdf8cf773";
    const staged = state.files.credential! + "." + id + ".handoff-next";
    await writeFile(staged, "", { mode: 0o600 });
    await writeFile(state.journal, JSON.stringify({ id, phase: "staging", files: state.plan.files.map(({ path }) => ({ path })) }), { mode: 0o600 });
    assert.equal(await applyMemberHandoff(state.journal, state.plan), "recovered");
    assert.deepEqual((await readdir(state.root)).sort(), ["ca", "config", "mode"]);
  } finally { await rm(state.root, { recursive: true, force: true }); }
});

void test("recovery removes a partially written credential with a journaled inode", { skip: process.platform === "win32" }, async () => {
  const state = await fixture();
  try {
    const id = "3f00fedd-fded-4287-969a-284cdf8cf773";
    const staged = state.files.credential! + "." + id + ".handoff-next";
    await writeFile(staged, "partial credential", { mode: 0o600 });
    const { dev, ino } = await lstat(staged, { bigint: true });
    const files = state.plan.files.map(({ path }) => path === state.files.credential
      ? { path, staged: { device: String(dev), inode: String(ino), digest: "0".repeat(64) } } : { path });
    await writeFile(state.journal, JSON.stringify({ id, phase: "staging", files }), { mode: 0o600 });
    assert.equal(await applyMemberHandoff(state.journal, state.plan), "recovered");
    await assert.rejects(readFile(staged), { code: "ENOENT" });
    await assert.rejects(readFile(state.journal), { code: "ENOENT" });
  } finally { await rm(state.root, { recursive: true, force: true }); }
});

void test("a committed journal clears after later edits and reports the drift", { skip: process.platform === "win32" }, async () => {
  const state = await fixture();
  try {
    const files = [];
    for (const { path, role } of state.plan.files) {
      await writeFile(path, "new " + role, { mode: 0o600 });
      const { dev, ino } = await lstat(path, { bigint: true });
      files.push({ path, staged: { device: String(dev), inode: String(ino), digest: createHash("sha256").update("new " + role).digest("hex") } });
    }
    await writeFile(state.journal, JSON.stringify({ id: "3f00fedd-fded-4287-969a-284cdf8cf773", phase: "committed", files }), { mode: 0o600 });
    await writeFile(state.files.record!, "edited record");
    assert.equal(await applyMemberHandoff(state.journal, state.plan), "committed with drift");
    assert.equal(await readFile(state.files.record!, "utf8"), "edited record");
    await assert.rejects(readFile(state.journal), { code: "ENOENT" });
  } finally { await rm(state.root, { recursive: true, force: true }); }
});

void test("a Herdr check after commit does not strand the committed journal", { skip: process.platform === "win32" }, async () => {
  const state = await fixture();
  try {
    const plan = { ...state.plan, verifyHerdr: (recovery?: boolean) => recovery === false ? Promise.reject(Error("Herdr restarted")) : Promise.resolve() };
    assert.equal(await applyMemberHandoff(state.journal, plan), "committed");
    await assert.rejects(readFile(state.journal), { code: "ENOENT" });
  } finally { await rm(state.root, { recursive: true, force: true }); }
});

void test("handoff refuses a malformed plan before writing a journal", { skip: process.platform === "win32" }, async () => {
  for (const [label, change] of [
    ["relative path", (file: HandoffPlan["files"][number]) => file.role === "record" ? { ...file, path: "record" } : file],
    ["roles out of order", (file: HandoffPlan["files"][number]) => file.role === "record" ? { ...file, role: "answers" as const }
      : file.role === "answers" ? { ...file, role: "record" as const } : file],
  ] as const) {
    const state = await fixture();
    try {
      await assert.rejects(applyMemberHandoff(state.journal, { ...state.plan, files: state.plan.files.map(change) }), /Invalid handoff plan/u, label);
      assert.deepEqual((await readdir(state.root)).sort(), ["ca", "config", "mode"], label);
    } finally { await rm(state.root, { recursive: true, force: true }); }
  }
});

void test("handoff rechecks readiness between the install record and setup answers", { skip: process.platform === "win32" }, async () => {
  const state = await fixture();
  try {
    const plan = { ...state.plan, async confirmManaged() {
      await state.plan.confirmManaged();
      if (state.calls.confirms.at(-1)) throw Error("lost readiness after install record");
    } };
    await assert.rejects(applyMemberHandoff(state.journal, plan), /lost readiness after install record/u);
    assert.deepEqual(state.calls.confirms, [false, true]);
    for (const name of ["record", "answers"]) await assert.rejects(readFile(state.files[name]!), { code: "ENOENT" });
    assert.equal(state.service.legacy, true);
    assert.equal(state.service.managed, false);
  } finally { await rm(state.root, { recursive: true, force: true }); }
});

void test("handoff journals the staged inode before writing sensitive bytes", { skip: process.platform === "win32" }, async () => {
  const state = await fixture();
  try {
    await assert.rejects(applyMemberHandoff(state.journal, state.plan, async phase => {
      if (phase !== "stage intent") return;
      const journal = await readMemberHandoffJournal(state.journal);
      assert.ok(journal !== undefined);
      const staged = state.files.copy! + "." + journal.id + ".handoff-next";
      const { dev, ino, size } = await lstat(staged, { bigint: true });
      assert.equal(journal.files[0]?.staged?.device, String(dev));
      assert.equal(journal.files[0]?.staged?.inode, String(ino));
      assert.equal(size, 0n);
      throw Error("interrupted before stage write");
    }), /interrupted before stage write/u);
    assert.deepEqual((await readdir(state.root)).sort(), ["ca", "config", "mode"]);
  } finally { await rm(state.root, { recursive: true, force: true }); }
});
