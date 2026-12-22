import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { CorpusWriteActionPayload } from "@cairn/contract/fleet";
import { killPublisher } from "../src/corpus/mcp-stdio.ts";
import { McpStdioCorpusPublisher, PUBLISHER_SPAWN_RESERVE_MS } from "../src/corpus/publisher.ts";
import { awaitWithDeadline } from "./support/await-with-deadline.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const FAKE = fileURLToPath(new URL("./corpus-lingering-publisher.mts", import.meta.url));
const WRITE = (JSON.parse(readFileSync(new URL("./fixtures/corpus-publisher-replies.json", import.meta.url), "utf8")) as Readonly<{
  cases: ReadonlyArray<Readonly<{ name: string; payload: CorpusWriteActionPayload }>>;
}>).cases.find((entry) => entry.name === "write")?.payload;

/** Far more than any test call needs, so the spawn reserve never refuses one. */
const ROOMY_MS = 60_000;

function publisherFor(mode: string, environment: NodeJS.ProcessEnv = process.env) {
  const kills: Array<() => Promise<void>> = [];
  const publisher = new McpStdioCorpusPublisher({ nodePath: process.execPath, serverPath: FAKE }, { ...environment, FAKE_PUBLISHER_MODE: mode }, (kill) => { kills.push(kill); });
  return { publisher, kills };
}

void test("the publisher child gets the action's remaining time less the spawn reserve, over any inherited budget", async (context) => {
  assert.ok(WRITE);
  const { publisher, kills } = publisherFor("budget", { ...process.env, CAIRN_PUBLISHER_BUDGET_MS: "999999" });
  const cleanup = new AbortController();
  const spawnedAfterMs = performance.timeOrigin + performance.now();
  try {
    const result = await awaitWithDeadline(publisher.publish(WRITE, cleanup.signal, PUBLISHER_SPAWN_RESERVE_MS + 4_321.9), "a budget echo", CONNECTOR_TEST_HANG_CEILING_MS);
    assert.equal(result.outcome, "publisher-rejected");
    const [budget, childOrigin] = result.outcome === "publisher-rejected" ? result.message.split(" ") : [];
    assert.equal(budget, "4321");
    const spawnMs = Number(childOrigin) - spawnedAfterMs;
    context.diagnostic(`publisher spawn on ${process.platform}: ${spawnMs.toFixed(1)} ms`);
    console.info(`Publisher spawn on ${process.platform}: ${spawnMs.toFixed(1)} ms (reserve ${PUBLISHER_SPAWN_RESERVE_MS} ms)`);
  } finally {
    cleanup.abort();
  }
  for (const kill of kills) await kill();
});

void test("a remaining time that leaves no budget past the spawn reserve is refused without starting a child", async () => {
  assert.ok(WRITE);
  const { publisher, kills } = publisherFor("budget");
  assert.deepEqual(await publisher.publish(WRITE, new AbortController().signal, PUBLISHER_SPAWN_RESERVE_MS + 0.9), {
    outcome: "publisher-rejected",
    code: "DEADLINE_EXCEEDED",
    message: "Too little time was left to start the publisher. Nothing was published.",
  });
  for (const remainingMs of [Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(publisher.publish(WRITE, new AbortController().signal, remainingMs), RangeError);
  }
  assert.equal(kills.length, 0);
});

void test("the default corpus write timeout leaves the publisher a budget", () => {
  // DEFAULT_CORPUS_WRITE_TIMEOUT_MILLISECONDS in contract's config-schema.ts, which the package does not export.
  const defaultWriteTimeoutMs = 30_000;
  assert.ok(defaultWriteTimeoutMs - PUBLISHER_SPAWN_RESERVE_MS >= 25_000);
});

void test("a publisher that replies and audits, then stays alive, settles written without waiting for it to exit", async () => {
  assert.ok(WRITE);
  const { publisher, kills } = publisherFor("written");
  // Aborted when done, so a red run kills the lingering child and the process can exit.
  const cleanup = new AbortController();
  try {
    const result = await awaitWithDeadline(publisher.publish(WRITE, cleanup.signal, ROOMY_MS), "a written settlement", CONNECTOR_TEST_HANG_CEILING_MS);
    assert.equal(result.outcome, "written");
  } finally {
    cleanup.abort();
  }
  assert.equal(kills.length, 1, "the lingering child is scheduled to be ended");
  for (const kill of kills) await kill();
});

void test("a naming receipt ends the wait for a publisher that stays alive", async () => {
  const { publisher, kills } = publisherFor("named");
  const cleanup = new AbortController();
  try {
    const result = await awaitWithDeadline(publisher.publish({ kind: "knowledge-record", source: "node", operationId: "knowledge:name",
      statement: { name: "Raft", operator_confirmed: true, new_topic_confirmed: true } }, cleanup.signal, ROOMY_MS),
    "a naming settlement", CONNECTOR_TEST_HANG_CEILING_MS);
    assert.equal(result.outcome, "knowledge-topic-named");
  } finally {
    cleanup.abort();
  }
  assert.equal(kills.length, 1);
  for (const kill of kills) await kill();
});

void test("a refusal from a publisher that stays alive settles as the refusal without waiting for it to exit", async () => {
  assert.ok(WRITE);
  const { publisher, kills } = publisherFor("refusal");
  const cleanup = new AbortController();
  try {
    const result = await awaitWithDeadline(publisher.publish(WRITE, cleanup.signal, ROOMY_MS), "a refusal settlement", CONNECTOR_TEST_HANG_CEILING_MS);
    assert.deepEqual(result, { outcome: "publisher-rejected", code: "ALREADY_EXISTS", message: "a document already exists at that path" });
  } finally {
    cleanup.abort();
  }
  assert.equal(kills.length, 1);
  for (const kill of kills) await kill();
});

void test("a publisher that never answers the tool call is abandoned at the deadline and killed", async () => {
  assert.ok(WRITE);
  const { publisher, kills } = publisherFor("silent");
  const deadline = new AbortController();
  const pending = publisher.publish(WRITE, deadline.signal, ROOMY_MS);
  deadline.abort();
  await assert.rejects(awaitWithDeadline(pending, "the abandoned call", CONNECTOR_TEST_HANG_CEILING_MS), /abandoned at its deadline/u);
  assert.equal(kills.length, 0, "an abandoned child is killed at once, not after a grace");
});

for (const [mode, how] of [
  ["reply-then-audit", "an audit line that arrives a tick after the reply"],
  ["split-audit", "an audit line split across two stderr writes"],
] as const) {
  void test(`a lingering publisher with ${how} settles written`, async () => {
    assert.ok(WRITE);
    const { publisher, kills } = publisherFor(mode);
    const cleanup = new AbortController();
    try {
      const result = await awaitWithDeadline(publisher.publish(WRITE, cleanup.signal, ROOMY_MS), "a written settlement", CONNECTOR_TEST_HANG_CEILING_MS);
      assert.equal(result.outcome, "written");
    } finally {
      cleanup.abort();
    }
    assert.equal(kills.length, 1);
    for (const kill of kills) await kill();
  });
}

function recordingChild(pid: number | undefined) {
  const signals: string[] = [];
  return { signals, child: { pid, kill: (signal?: NodeJS.Signals | number) => signals.push(String(signal)) === 0 } };
}

void test("on Windows a publisher is ended as a process tree, with a plain kill only if taskkill fails", async () => {
  for (const [outcome, expectedSignals] of [["killed", []], ["not-found", []], ["failed", ["SIGKILL"]]] as const) {
    const { signals, child } = recordingChild(4242);
    const trees: number[] = [];
    const taskkill = Promise.resolve(outcome);
    killPublisher(child, "win32", (pid) => {
      trees.push(pid);
      return taskkill;
    });
    assert.deepEqual(trees, [4242]);
    await taskkill;
    await Promise.resolve();
    assert.deepEqual(signals, expectedSignals, `taskkill ${outcome}`);
  }
});

void test("a caller can await publisher teardown before removing its cache", async (context) => {
  assert.ok(WRITE);
  const cache = mkdtempSync(join(tmpdir(), "cairn-publisher-late-cache-"));
  let cleanupFinished = false;
  let cleanup: Promise<void> | undefined;
  let teardown: (() => Promise<void>) | undefined;
  let stopPolling: (() => void) | undefined;
  let childPid: number | undefined;
  let childClosed = false;
  const spawn = childProcess.spawn;
  const observeSpawn = context.mock.method(childProcess, "spawn", (...argumentsList: Parameters<typeof spawn>) => {
    assert.equal(argumentsList[2]?.windowsHide, true);
    const child = spawn(...argumentsList);
    child.once("close", () => { childClosed = true; });
    return child;
  });
  syncBuiltinESMExports();
  const publisher = new McpStdioCorpusPublisher(
    { nodePath: process.execPath, serverPath: FAKE },
    { ...process.env, FAKE_PUBLISHER_MODE: "late-cache-write", FAKE_PUBLISHER_CACHE_PATH: cache },
    (kill) => {
      teardown = kill;
      cleanup = (async () => {
        writeFileSync(join(cache, "release-write"), "release");
        await new Promise<void>((resolve) => {
          let scheduledPoll: ReturnType<typeof setImmediate> | undefined;
          stopPolling = () => {
            if (scheduledPoll !== undefined) clearImmediate(scheduledPoll);
            resolve();
          };
          const observeWrite = (): void => {
            const modelFile = join(cache, "late-model-file");
            if (existsSync(modelFile)) {
              writeFileSync(join(cache, "release-pid-write"), "release");
              const contents = readFileSync(modelFile, "utf8");
              if (contents.length > 0) {
                childPid = Number(contents);
                resolve();
                return;
              }
            }
            scheduledPoll = setImmediate(observeWrite);
          };
          observeWrite();
        });
        // File creation precedes the PID write; killing on existence alone can leave an empty file.
        assert.ok(Number.isSafeInteger(childPid) && childPid !== undefined && childPid > 0);
        await kill();
        cleanupFinished = true;
      })();
      return cleanup;
    },
  );
  try {
    const result = await awaitWithDeadline(
      publisher.publish(WRITE, new AbortController().signal, ROOMY_MS),
      "publisher teardown",
      CONNECTOR_TEST_HANG_CEILING_MS,
    );
    assert.equal(result.outcome, "written");
    assert.equal(cleanupFinished, true, "publish returned while cache cleanup was still pending");
    assert.equal(childClosed, true, "teardown returned before the child's close event");
    assert.ok(childPid !== undefined);
    const publisherPid = childPid;
    await awaitWithDeadline(new Promise<void>((resolve, reject) => {
      let scheduledPoll: ReturnType<typeof setImmediate> | undefined;
      stopPolling = () => {
        if (scheduledPoll !== undefined) clearImmediate(scheduledPoll);
        resolve();
      };
      const observeAbsence = (): void => {
        try {
          process.kill(publisherPid, 0);
          scheduledPoll = setImmediate(observeAbsence);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") resolve();
          else reject(error instanceof Error ? error : new Error(String(error)));
        }
      };
      observeAbsence();
    }), "publisher absence after observed close", CONNECTOR_TEST_HANG_CEILING_MS);
  } finally {
    observeSpawn.mock.restore();
    syncBuiltinESMExports();
    stopPolling?.();
    await awaitWithDeadline(
      (async () => {
        await teardown?.();
        await cleanup;
      })(),
      "publisher cleanup",
      CONNECTOR_TEST_HANG_CEILING_MS,
    );
    rmSync(cache, { recursive: true, force: true });
  }
});
