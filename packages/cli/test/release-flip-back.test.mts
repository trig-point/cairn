import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ServiceDefinition } from "@cairn/host-service";
import { readInstallRecord, writeInstallRecord, type ServicePlan } from "../src/host-install-record.ts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { FLIP_BACK_FAILED, releaseFlipBack, restoreGuardsWithFlipBack } from "../src/release-flip-back.ts";
import type { flipReleaseLink, readReleaseLink } from "../src/release-link.ts";

const RELEASES = "C:\\Profiles\\Ada\\AppData\\Local\\Cairn\\tools\\releases";
const release = (digit: string) => `${RELEASES}\\cairn-${digit.repeat(40)}`;
const AT = "2026-12-12T17:00:00.000Z";
const base = (): InstallRecord => ({ version: 1, services: {}, pendingRestarts: [], tunnelDigest: null });
const owned = (...names: string[]): InstallRecord["services"] => Object.fromEntries(names.map((taskName) =>
  [taskName, { target: { kind: "windows-task" as const, taskName }, recorded: null, pending: null, adopted: false, appliedDigest: null }]));
const link = (overrides: Partial<NonNullable<InstallRecord["releaseLink"]>> = {}): NonNullable<InstallRecord["releaseLink"]> =>
  ({ lastGood: release("a"), intended: release("b"), launcherPin: release("a"), flips: [{ from: null, to: release("a"), at: AT }, { from: release("a"), to: release("b"), at: "2026-12-12T18:00:00.000Z" }], ...overrides });

async function reread(context: test.TestContext, raw: unknown): Promise<Readonly<{ record: InstallRecord; problems: string[] }>> {
  const root = await mkdtemp(join(tmpdir(), "cairn-release-link-record-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "install-record.json");
  await writeFile(path, JSON.stringify(raw));
  const problems: string[] = [];
  return { record: await readInstallRecord(path, problems), problems };
}

void test("the release link record round-trips through the install record", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-release-link-record-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "install-record.json");
  for (const releaseLink of [link(), link({ lastGood: null, intended: null, launcherPin: null, flips: [] })]) {
    await writeInstallRecord(path, { ...base(), releaseLink });
    const problems: string[] = [];
    assert.deepEqual((await readInstallRecord(path, problems)).releaseLink, releaseLink);
    assert.deepEqual(problems, []);
  }
  await writeInstallRecord(path, base());
  assert.equal("releaseLink" in JSON.parse(await readFile(path, "utf8")), false, "a record from before the link has no field");
});

void test("a malformed release link record refuses the whole install record", async (context) => {
  const malformed: readonly [string, unknown][] = [
    ["null", null], ["an array", []], ["no flips", { lastGood: null, intended: null, launcherPin: null }],
    ["missing lastGood", { intended: null, launcherPin: null, flips: [] }],
    ["the link itself", link({ lastGood: `${RELEASES}\\current` })],
    ["a POSIX release", link({ intended: `/opt/cairn/releases/cairn-${"b".repeat(40)}` })],
    ["an uppercase sha", link({ launcherPin: `${RELEASES}\\cairn-${"A".repeat(40)}` })],
    ["a relative release", link({ lastGood: `cairn-${"a".repeat(40)}` })],
    ["a flip with no target", link({ flips: [{ from: null, at: AT } as never] })],
    ["a flip from the link", link({ flips: [{ from: `${RELEASES}\\current`, to: release("a"), at: AT }] })],
    ["a flip time that is not exact ISO 8601", link({ flips: [{ from: null, to: release("a"), at: "December 12, 2026" }] })],
    ["an empty flip time", link({ flips: [{ from: null, to: release("a"), at: "" }] })],
  ];
  for (const [what, releaseLink] of malformed) {
    const { record, problems } = await reread(context, { ...base(), releaseLink });
    assert.equal(problems.length, 1, what);
    assert.equal(record.releaseLink, undefined, what);
  }
});

void test("flip times out of order still read, so a clock stepped back never refuses the record", async (context) => {
  // Retention treats out-of-order history as uncertain and keeps every release, so reading it is safe.
  const backwards = link({ flips: [{ from: null, to: release("a"), at: "2026-12-12T18:00:00.000Z" }, { from: release("a"), to: release("b"), at: AT }] });
  const sameMillisecond = link({ flips: [{ from: null, to: release("a"), at: AT }, { from: release("a"), to: release("b"), at: AT }] });
  for (const releaseLink of [backwards, sameMillisecond]) {
    const { record, problems } = await reread(context, { ...base(), releaseLink });
    assert.deepEqual(problems, []);
    assert.deepEqual(record.releaseLink, releaseLink);
  }
});

type FlipCall = readonly [string, string];
function fakeLink(target: string | undefined, failure?: Error) {
  const calls: FlipCall[] = [];
  let current = target;
  const flip: typeof flipReleaseLink = (releases, to) => {
    calls.push([releases, to]);
    if (failure !== undefined) return Promise.reject(failure);
    const previous = current; current = to;
    return Promise.resolve({ previous, warnings: [] });
  };
  const read: typeof readReleaseLink = () => current === undefined ? { kind: "missing" } : { kind: "link", target: current, canonical: true };
  return { calls, flip, read, set: (value: string) => { current = value; } };
}

function flipBackFor(record: InstallRecord, previous: string | undefined, fake: ReturnType<typeof fakeLink>, applied: readonly string[] = ["cairn.sidecar"],
  persist: () => Promise<void> = () => Promise.resolve()) {
  let persisted = 0;
  const run = releaseFlipBack({ releases: RELEASES, previous, record, applied: () => applied, persist: () => { persisted += 1; return persist(); },
    now: () => new Date("2026-12-12T19:00:00.000Z"), flip: fake.flip, read: fake.read });
  return { run, persisted: () => persisted };
}

void test("a flip-back points the link at the previous release, records the flip and marks applied services pending", async () => {
  const record: InstallRecord = { ...base(), services: owned("cairn.sidecar", "cairn.relay"), pendingRestarts: ["cairn.relay"], releaseLink: link() };
  const fake = fakeLink(release("b"));
  const { run, persisted } = flipBackFor(record, release("a"), fake, ["cairn.sidecar", "cairn.relay"]);
  assert.equal(await run(), undefined);
  assert.deepEqual(fake.calls, [[RELEASES, release("a")]]);
  assert.deepEqual(record.releaseLink?.flips.at(-1), { from: release("b"), to: release("a"), at: "2026-12-12T19:00:00.000Z" });
  assert.equal(record.releaseLink?.intended, release("b"), "the failed release stays named for the next install");
  assert.equal(record.releaseLink?.lastGood, release("a"), "the last good release is not changed by a failure");
  assert.deepEqual(record.pendingRestarts, ["cairn.relay", "cairn.sidecar"]);
  assert.equal(persisted(), 1);
});

void test("a flip-back runs once per install, however many restores ask for it", async () => {
  const record: InstallRecord = { ...base(), releaseLink: link() };
  const fake = fakeLink(release("b"));
  const { run, persisted } = flipBackFor(record, release("a"), fake);
  assert.deepEqual(await Promise.all([run(), run()]), [undefined, undefined]);
  assert.equal(await run(), undefined);
  assert.equal(fake.calls.length, 1);
  assert.equal(record.releaseLink?.flips.length, 3);
  assert.equal(persisted(), 1);
});

void test("with no previous link target a flip-back changes nothing", async () => {
  const record = base();
  const fake = fakeLink(release("b"));
  const { run, persisted } = flipBackFor(record, undefined, fake);
  assert.equal(await run(), undefined);
  assert.deepEqual(fake.calls, []);
  assert.equal(record.releaseLink, undefined);
  assert.deepEqual(record.pendingRestarts, []);
  assert.equal(persisted(), 0);
});

void test("a failed or unconfirmed flip-back refuses and records nothing", async () => {
  const failing = fakeLink(release("b"), new Error("disk said no"));
  const record: InstallRecord = { ...base(), releaseLink: link() };
  const first = flipBackFor(record, release("a"), failing);
  assert.equal(await first.run(), `${FLIP_BACK_FAILED}: disk said no`);
  const wrong = fakeLink(release("b"));
  const second = flipBackFor(record, release("a"), { ...wrong, flip: (releases, to) => { wrong.calls.push([releases, to]); return Promise.resolve({ previous: release("b"), warnings: [] }); } });
  assert.equal(await second.run(), `${FLIP_BACK_FAILED}: it does not read back as ${release("a")}`);
  assert.deepEqual(record.releaseLink, link());
  assert.deepEqual(record.pendingRestarts, []);
  assert.equal(first.persisted() + second.persisted(), 0);
});

void test("a flip-back marks only services the record owns, so the saved record still reads", async (context) => {
  const record: InstallRecord = { ...base(), services: owned("cairn.sidecar"), releaseLink: link() };
  const path = join(await mkdtemp(join(tmpdir(), "cairn-flip-back-owned-")), "install-record.json");
  context.after(() => rm(join(path, ".."), { recursive: true, force: true }));
  const { run } = flipBackFor(record, release("a"), fakeLink(release("b")), ["cairn.sidecar", "cairn.gone"], () => writeInstallRecord(path, record));
  assert.equal(await run(), undefined);
  assert.deepEqual(record.pendingRestarts, ["cairn.sidecar"]);
  const problems: string[] = [];
  assert.deepEqual((await readInstallRecord(path, problems)).pendingRestarts, ["cairn.sidecar"]);
  assert.deepEqual(problems, []);
});

void test("a read-back or save that throws becomes a refusal, never a rejection", async () => {
  const unreadable = fakeLink(release("b"));
  const reading = flipBackFor({ ...base(), releaseLink: link() }, release("a"), { ...unreadable, read: () => { throw new Error("handle refused"); } });
  assert.equal(await reading.run(), `${FLIP_BACK_FAILED}: handle refused`);
  assert.equal(reading.persisted(), 0);
  const saving = flipBackFor({ ...base(), releaseLink: link() }, release("a"), fakeLink(release("b")), [], () => Promise.reject(new Error("disk full")));
  assert.equal(await saving.run(), `${FLIP_BACK_FAILED}: disk full`);
  assert.equal(await saving.run(), `${FLIP_BACK_FAILED}: disk full`, "the refusal is remembered, not a rejection");
  assert.equal(saving.persisted(), 1);
});

void test("a flip-back with no record field starts the flip history at the flip it makes", async () => {
  const record = base();
  const { run } = flipBackFor(record, release("a"), fakeLink(undefined));
  assert.equal(await run(), undefined);
  assert.deepEqual(record.releaseLink, { lastGood: null, intended: null, launcherPin: null, flips: [{ from: null, to: release("a"), at: "2026-12-12T19:00:00.000Z" }] });
});

const PREVIOUS: readonly ServiceDefinition[] = [{ path: "windows-task:cairn.sidecar", text: "previous" }];
const plan = (operation: ServicePlan["operation"]) => ({ operation, spec: {}, definitions: [], digest: "" }) as unknown as ServicePlan;

void test("every non-skip plan gets a restore hook that checks first and then flips back", async () => {
  const order: string[] = [];
  const flipBack = () => { order.push("flip"); return Promise.resolve(undefined); };
  const checks = (planned: ServicePlan) => planned.operation === "replace" ? (previous: readonly ServiceDefinition[]) => { order.push(`check ${previous[0]!.text}`); return Promise.resolve(undefined); } : undefined;
  const guards = restoreGuardsWithFlipBack(checks, flipBack);
  for (const operation of ["register", "replace", "start"] as const) {
    order.length = 0;
    const guard = guards(plan(operation));
    assert.ok(guard !== undefined, operation);
    assert.equal(await guard(PREVIOUS), undefined, operation);
    assert.deepEqual(order, operation === "replace" ? ["check previous", "flip"] : ["flip"], operation);
  }
  assert.equal(guards(plan("skip")), undefined, "a skipped service is never restored");
});

void test("a failed rollback check stops the flip-back, and a failed flip-back stops the restore", async () => {
  let flips = 0;
  const checks = () => () => Promise.resolve("Could not verify rollback inputs");
  assert.equal(await restoreGuardsWithFlipBack(checks, () => { flips += 1; return Promise.resolve(undefined); })(plan("replace"))!(PREVIOUS), "Could not verify rollback inputs");
  assert.equal(flips, 0);
  assert.equal(await restoreGuardsWithFlipBack(() => undefined, () => Promise.resolve(FLIP_BACK_FAILED))(plan("replace"))!(PREVIOUS), FLIP_BACK_FAILED);
});

void test("with no link in use each plan keeps only its own rollback check", () => {
  const check = () => Promise.resolve(undefined);
  const guards = restoreGuardsWithFlipBack((planned) => planned.operation === "replace" ? check : undefined, undefined);
  assert.equal(guards(plan("replace")), check);
  assert.equal(guards(plan("register")), undefined);
});
