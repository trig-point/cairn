import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CorpusPublicationResult } from "@cairn/contract";
import { parsePublicationReport, PUBLICATION_REPORT_FILENAME } from "@cairn/corpus-core/publication";
import type { Collection, CollectorTimers } from "../src/corpus/publication-collector.ts";
import { CorpusPublicationReporter, type ReportFileSystem } from "../src/corpus/publication-reporter.ts";

const WALL = Date.parse("2026-09-28T12:00:00.000Z");
const CLEAN: CorpusPublicationResult = { kind: "clean", commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0 };

function collection(result: CorpusPublicationResult, monotonic = 100): Collection {
  return {
    result,
    identity: { host: "canonical-host", workTreeRoot: "/srv/authoring", remoteUrl: "/srv/git/corpus.git" },
    sampledAtMilliseconds: WALL,
    sampledAtMonotonicMilliseconds: monotonic,
    committedPaths: [],
    uncommittedPaths: [],
  };
}

class QueuedTimers implements CollectorTimers {
  public readonly queued: Array<{ callback: () => void; delayMilliseconds: number }> = [];

  public setTimeout(callback: () => void, delayMilliseconds: number): unknown {
    this.queued.push({ callback, delayMilliseconds });
    return this.queued.length;
  }

  public clearTimeout(): void {
    return undefined;
  }

  public runAll(): void {
    for (const entry of this.queued.splice(0)) entry.callback();
  }
}

async function stateRoot(context: test.TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cairn-publication-reporter-"));
  context.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function reporter(root: string, collect: () => Promise<Collection>, overrides: Partial<ConstructorParameters<typeof CorpusPublicationReporter>[0]> = {}) {
  const clock = { monotonic: 0 };
  const diagnostics: string[] = [];
  const instance = new CorpusPublicationReporter({
    nodeId: "canonical",
    stateRoot: root,
    collect,
    timers: new QueuedTimers(),
    monotonicNowMilliseconds: () => clock.monotonic,
    wallNowMilliseconds: () => WALL + 400,
    onDiagnostic: (message) => diagnostics.push(message),
    ...overrides,
  });
  return { instance, clock, diagnostics };
}

async function readReport(root: string) {
  return parsePublicationReport(await readFile(join(root, PUBLICATION_REPORT_FILENAME), "utf8"));
}

void test("the heartbeat carries none-yet until the first collection, then numbered samples with their age", async (context) => {
  const root = await stateRoot(context);
  const { instance, clock } = reporter(root, () => Promise.resolve(collection(CLEAN, 100)));
  clock.monotonic = 30;
  assert.deepEqual(instance.current(), { sampleId: 1, sampleAgeMilliseconds: 30, result: { kind: "none-yet" } });
  assert.equal(await instance.runOnce(), "collected");
  clock.monotonic = 1_600;
  assert.deepEqual(instance.current(), { sampleId: 2, sampleAgeMilliseconds: 1_500, result: CLEAN });
  const report = await readReport(root);
  assert.deepEqual(report, {
    schemaVersion: 1,
    identity: { nodeId: "canonical", host: "canonical-host", workTreeRoot: "/srv/authoring", remoteUrl: "/srv/git/corpus.git" },
    sampleId: 2,
    sampledAt: new Date(WALL).toISOString(),
    collectedAt: new Date(WALL + 400).toISOString(),
    result: CLEAN,
  });
});

void test("a failed collection after a clean one replaces the result in memory and on disk", async (context) => {
  const root = await stateRoot(context);
  const results: CorpusPublicationResult[] = [CLEAN, { kind: "failed", reason: "remote-unreachable" }];
  const { instance } = reporter(root, () => Promise.resolve(collection(results.shift() ?? CLEAN)));
  await instance.runOnce();
  await instance.runOnce();
  assert.deepEqual(instance.current().result, { kind: "failed", reason: "remote-unreachable" });
  assert.deepEqual((await readReport(root))?.result, { kind: "failed", reason: "remote-unreachable" });
  assert.equal((await readReport(root))?.sampleId, 3);
});

void test("a write interrupted before the rename leaves the previous file whole and no temporary behind", async (context) => {
  const root = await stateRoot(context);
  const failing: ReportFileSystem = {
    writeFile,
    rename: () => Promise.reject(Object.assign(new Error("crash before rename"), { code: "EIO" })),
    rm,
    readdir,
  };
  const first = reporter(root, () => Promise.resolve(collection(CLEAN)));
  await first.instance.runOnce();
  const before = await readFile(join(root, PUBLICATION_REPORT_FILENAME), "utf8");
  const second = reporter(root, () => Promise.resolve(collection({ kind: "failed", reason: "status-failed" })), { fileSystem: failing });
  await second.instance.runOnce();
  assert.equal(await readFile(join(root, PUBLICATION_REPORT_FILENAME), "utf8"), before);
  assert.deepEqual(await readdir(root), [PUBLICATION_REPORT_FILENAME]);
  assert.equal(second.diagnostics.some((line) => line.includes("could not write")), true);
  assert.deepEqual(second.instance.current().result, { kind: "failed", reason: "status-failed" }, "the heartbeat keeps the in-memory result");
});

void test("on Windows a refused rename is retried three times 50 ms apart, then the write fails", async (context) => {
  const root = await stateRoot(context);
  for (const [refusals, expectWritten] of [[3, true], [4, false]] as const) {
    await rm(join(root, PUBLICATION_REPORT_FILENAME), { force: true });
    let attempts = 0;
    const timers = new QueuedTimers();
    const busy: ReportFileSystem = {
      writeFile,
      rename: async (from, to) => {
        attempts += 1;
        if (attempts <= refusals) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        await (await import("node:fs/promises")).rename(from, to);
      },
      rm,
      readdir,
    };
    const { instance } = reporter(root, () => Promise.resolve(collection(CLEAN)), { fileSystem: busy, platform: "win32", timers });
    const running = instance.runOnce();
    while (attempts < Math.min(refusals, 3) + 1 || timers.queued.length > 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(timers.queued.every((entry) => entry.delayMilliseconds === 50));
      timers.runAll();
      if (attempts >= 4) break;
    }
    await running;
    assert.equal(attempts, 4, `refusals ${String(refusals)}`);
    assert.equal((await readdir(root)).includes(PUBLICATION_REPORT_FILENAME), expectWritten, `refusals ${String(refusals)}`);
    assert.equal((await readdir(root)).some((name) => name.endsWith(".tmp")), false);
  }
});
