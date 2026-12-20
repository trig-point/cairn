import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PUBLISH_POLICY_FILENAME, readDirectPublishAdmission } from "@cairn/corpus-core";
import { shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { CanonicalCorpusApproval } from "../src/corpus/publish-approval.ts";
import { SYSTEM_DURABLE_WRITE_OPERATIONS, writeFileDurablyExclusive } from "../src/durable-write.ts";

const unsupported = process.platform === "win32";
const caller = { accessIdentity: "operator@cairn.invalid" };
const admitted = () => undefined;

async function fixture(context: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "cairn-approval-")));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "corpus");
  await mkdir(root);
  const config = join(directory, "publisher.json");
  await writeFile(config, JSON.stringify({
    corpusHome: join(directory, "home"), canonical: { host: shortHostname(), authoringRoot: root },
    fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
  }));
  const options = { root: () => Promise.resolve(root), environment: { AIDB_CORPUS_CONFIG: config } };
  const service = new CanonicalCorpusApproval(options);
  const state = await service.read(caller, admitted);
  assert.equal(state.outcome, "state");
  const request = { ...caller, saveId: randomUUID(), rootId: state.rootId, approvalRequired: false };
  return { directory, root, options, service, request, path: join(directory, PUBLISH_POLICY_FILENAME) };
}

void test("refuses a save bound to a different root", { skip: unsupported }, async (context) => {
  const { service, request, path, directory, root, options } = await fixture(context);
  assert.deepEqual(await service.save({ ...request, rootId: "other" }, admitted, admitted), { outcome: "wrong-root" });
  const newRoot = join(directory, "new-corpus");
  await mkdir(newRoot);
  const config = options.environment.AIDB_CORPUS_CONFIG;
  const original = await readFile(config, "utf8");
  const switched = new CanonicalCorpusApproval({ ...options, audit: (target, data, mode) => {
    const result = writeFileDurablyExclusive(target, data, mode);
    if (target.endsWith(".intent.json")) writeFileSync(config, original.replace(root, newRoot));
    return result;
  } });
  assert.deepEqual(await switched.save({ ...request, saveId: randomUUID() }, admitted, admitted), { outcome: "refused" });
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

void test("preserves unsafe and unsupported policy files", { skip: unsupported }, async (context) => {
  const { service, request, path, root } = await fixture(context);
  const data = JSON.stringify({ version: 2, authoringRoot: root, approvalRequired: true });
  const target = join(root, "target.json");
  await writeFile(target, data);
  for (const setup of [() => writeFile(path, data), () => symlink(target, path)]) {
    await setup();
    assert.deepEqual(await service.save({ ...request, saveId: randomUUID() }, admitted, admitted), { outcome: "invalid-policy" });
    assert.equal(await readFile(path, "utf8"), data);
    await rm(path);
  }
});

void test("an audit intent write failure leaves the policy untouched", { skip: unsupported }, async (context) => {
  const { options, request, path, service: healthy } = await fixture(context);
  const service = new CanonicalCorpusApproval({ ...options, audit: () => ({ written: false, error: "no space" }) });
  assert.deepEqual(await service.save(request, admitted, admitted), { outcome: "audit-failed" });
  await assert.rejects(readFile(path), { code: "ENOENT" });
  const replay = new CanonicalCorpusApproval({ ...options, writes: {
    ...SYSTEM_DURABLE_WRITE_OPERATIONS,
    syncDirectory: () => { throw new Error("cannot confirm audit durability"); },
  } });
  const interrupted = { ...request, saveId: randomUUID() };
  assert.deepEqual(await replay.save(interrupted, admitted, admitted), { outcome: "unknown" });
  await assert.rejects(readFile(path), { code: "ENOENT" });
  assert.deepEqual(await healthy.save(interrupted, admitted, admitted), { outcome: "unknown" });
  assert.equal((await healthy.save(request, admitted, admitted)).outcome, "state");
  assert.deepEqual(await replay.save(request, admitted, admitted), { outcome: "unknown" });
});

void test("a save interrupted before or after commit stays unknown on replay", { skip: unsupported }, async (context) => {
  for (const commit of [false, true]) {
    const { directory, options, request, path, root, service: restarted } = await fixture(context);
    await writeFile(path, JSON.stringify({ version: 1, authoringRoot: root, approvalRequired: true }));
    const service = new CanonicalCorpusApproval({
      ...options,
      audit: (target, data, mode) => target.endsWith(".intent.json")
        ? writeFileDurablyExclusive(target, data, mode) : { written: false, error: "interrupted" },
      writes: {
        rename(from, to) {
          if (!commit) throw new Error("interrupted");
          SYSTEM_DURABLE_WRITE_OPERATIONS.rename(from, to);
        },
        syncDirectory: SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory,
      },
    });
    assert.deepEqual(await service.save(request, admitted, admitted), { outcome: "unknown" });
    if (commit) {
      const intentName = `approval-${request.saveId}.intent.json`;
      for (const name of [PUBLISH_POLICY_FILENAME, intentName]) {
        await link(join(directory, name), join(directory, `.${name}.${randomUUID()}.tmp`));
      }
    }
    assert.deepEqual(await restarted.save(request, admitted, admitted), { outcome: "unknown" });
    assert.deepEqual(await restarted.read(caller, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: !commit });
    const rollback = { ...request, saveId: randomUUID(), approvalRequired: true };
    assert.equal((await restarted.save(rollback, admitted, admitted)).outcome, "state");
    assert.deepEqual(await restarted.read(caller, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: true });
  }
});

void test("restoring approval changes fresh admission and preserves the admitted create mode", { skip: unsupported }, async (context) => {
  const { directory, root, service, request, options } = await fixture(context);
  const prior = process.env.AIDB_CORPUS_CONFIG;
  process.env.AIDB_CORPUS_CONFIG = options.environment.AIDB_CORPUS_CONFIG;
  context.after(() => {
    if (prior === undefined) delete process.env.AIDB_CORPUS_CONFIG;
    else process.env.AIDB_CORPUS_CONFIG = prior;
  });
  assert.equal((await service.save(request, admitted, admitted)).outcome, "state");
  const inFlight = await readDirectPublishAdmission(root);
  const restore = { ...request, saveId: randomUUID(), approvalRequired: true };
  assert.deepEqual(await service.save(restore, admitted, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: true });
  assert.equal(inFlight?.root, root);
  assert.equal(await readDirectPublishAdmission(root), undefined);
  assert.deepEqual(await service.save(request, admitted, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: false });
  assert.equal(await readDirectPublishAdmission(root), undefined);
  const audit = JSON.parse(await readFile(join(directory, `approval-${restore.saveId}.outcome.json`), "utf8")) as Record<string, unknown>;
  assert.deepEqual([audit.accessIdentity, audit.root, audit.old, audit.requested, audit.outcome], [caller.accessIdentity, root, false, true, "state"]);
  assert.equal((await readdir(directory)).filter((entry) => entry.endsWith(".outcome.json")).length, 2);
});
