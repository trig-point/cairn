import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

import fc from "fast-check";

import {
  clearDispatchRosterParent,
  DispatchRosterLockedError,
  dispatchRosterLockPath,
  forgetDispatchRosterAgent,
  readWritableDispatchRoster,
  setDispatchRosterParent,
  unlockDispatchRoster,
} from "../src/roster-mutation.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const scheduleRealTimeout = globalThis.setTimeout.bind(globalThis);
const cancelRealTimeout = globalThis.clearTimeout.bind(globalThis);

async function withTestHangCeiling<TValue>(operation: Promise<TValue>, testName: string): Promise<TValue> {
  let timeoutHandle: ReturnType<typeof scheduleRealTimeout> | undefined;
  const hangCeiling = new Promise<never>((resolveHangCeiling, rejectHangCeiling) => {
    void resolveHangCeiling;
    timeoutHandle = scheduleRealTimeout(
      () => rejectHangCeiling(new Error(`${testName} exceeded the shared hang ceiling`)),
      CONNECTOR_TEST_HANG_CEILING_MS,
    );
  });
  try {
    return await Promise.race([operation, hangCeiling]);
  } finally {
    if (timeoutHandle !== undefined) {
      cancelRealTimeout(timeoutHandle);
    }
  }
}

void test("a standalone restart in the same pane clears its parent link", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-roster-standalone-"));
  const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
  try {
    await setDispatchRosterParent({ rosterPath }, {
      agentName: "lane",
      parentName: "fable-cairn-orch",
      pane: "w1:p2",
    });
    await clearDispatchRosterParent({ rosterPath }, {
      agentName: "lane",
      pane: "w1:p2",
    });

    assert.deepEqual(Object.keys((await readWritableDispatchRoster(rosterPath)).agents), []);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

void test("a live same-name agent in another pane cannot be reparented", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-roster-live-pane-"));
  const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
  const diagnostics: string[] = [];
  try {
    await setDispatchRosterParent({ rosterPath }, {
      agentName: "lane",
      parentName: "first-orch",
      pane: "w1:p1",
    });
    await assert.rejects(
      setDispatchRosterParent({
        rosterPath,
        isAgentLive: () => Promise.resolve(true),
        onDiagnostic: (message) => diagnostics.push(message),
      }, {
        agentName: "lane",
        parentName: "second-orch",
        pane: "w1:p2",
      }),
      /lane.*w1:p1.*still live/u,
    );
    assert.match(diagnostics[0] ?? "", /refused/u);
    assert.equal((await readWritableDispatchRoster(rosterPath)).agents.lane?.parentName, "first-orch");
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

void test("a dead same-name agent in another pane is replaced", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-roster-dead-pane-"));
  const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
  try {
    await setDispatchRosterParent({ rosterPath }, {
      agentName: "lane",
      parentName: "first-orch",
      pane: "w1:p1",
    });
    await setDispatchRosterParent({
      rosterPath,
      isAgentLive: () => Promise.resolve(false),
    }, {
      agentName: "lane",
      parentName: "second-orch",
      pane: "w1:p2",
    });
    assert.deepEqual((await readWritableDispatchRoster(rosterPath)).agents.lane, {
      parentName: "second-orch",
      pane: "w1:p2",
    });
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

void test("a child process lock rejects mutations and releases after SIGKILL", async () => {
  const testName = "a child process lock rejects mutations and releases after SIGKILL";
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-roster-kernel-crash-"));
  const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
  const lockPath = dispatchRosterLockPath(rosterPath);
  const childSource = [
    'import { DatabaseSync } from "node:sqlite";',
    'const database = new DatabaseSync(process.argv.at(-1));',
    'database.exec("PRAGMA busy_timeout = 0");',
    'database.exec("BEGIN IMMEDIATE");',
    'process.stdout.write("held\\n");',
    'setInterval(() => undefined, 60_000);',
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", childSource, lockPath], {
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  const childOutput = createInterface({ input: child.stdout });
  let resolveChildExit: (result: Readonly<{
    kind: "exit";
    code: number | null;
    signal: NodeJS.Signals | null;
  }> | Readonly<{ kind: "error"; error: Error }>) => void = () => undefined;
  const childExit = new Promise<Readonly<{
    kind: "exit";
    code: number | null;
    signal: NodeJS.Signals | null;
  }> | Readonly<{ kind: "error"; error: Error }>>((resolveExit) => {
    resolveChildExit = resolveExit;
  });
  child.once("exit", (code, signal) => resolveChildExit({ kind: "exit", code, signal }));
  child.once("error", (error: Error) => resolveChildExit({ kind: "error", error }));
  let resolveHeldLine: (line: string) => void = () => undefined;
  const heldLine = new Promise<string>((resolveLine) => {
    resolveHeldLine = resolveLine;
  });
  childOutput.once("line", resolveHeldLine);
  try {
    assert.equal(await withTestHangCeiling(heldLine, testName), "held");
    await withTestHangCeiling(assert.rejects(
      setDispatchRosterParent({ rosterPath }, {
        agentName: "contender-lane",
        parentName: "contender-orch",
      }),
      DispatchRosterLockedError,
    ), testName);
    await withTestHangCeiling(assert.rejects(
      unlockDispatchRoster(rosterPath),
      DispatchRosterLockedError,
    ), testName);

    child.kill("SIGKILL");
    const childResult = await withTestHangCeiling(childExit, testName);
    assert.equal(childResult.kind, "exit");
    if (childResult.kind === "exit") {
      assert.equal(childResult.signal, "SIGKILL");
    }

    await withTestHangCeiling(setDispatchRosterParent({ rosterPath }, {
      agentName: "after-crash-lane",
      parentName: "after-crash-orch",
    }), testName);
    const roster = await withTestHangCeiling(readWritableDispatchRoster(rosterPath), testName);
    assert.deepEqual(Object.keys(roster.agents), ["after-crash-lane"]);
    assert.equal((await stat(lockPath)).isFile(), true);
  } finally {
    childOutput.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await withTestHangCeiling(childExit, testName);
    }
    await withTestHangCeiling(rm(temporaryDirectory, { recursive: true, force: true }), testName);
  }
});

void test("every acknowledged concurrent roster update survives", async () => {
  const testName = "every acknowledged concurrent roster update survives";
  await withTestHangCeiling(fc.assert(fc.asyncProperty(
    fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/u), {
      minLength: 1,
      maxLength: 8,
    }),
    fc.scheduler(),
    async (agentNames, scheduler) => {
      const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-roster-property-"));
      const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
      const scheduledWrites = agentNames.map((agentName) => scheduler.schedule(
        setDispatchRosterParent({ rosterPath }, {
          agentName,
          parentName: "model-orch",
        }),
        agentName,
      ));
      try {
        const allScheduledWrites = Promise.all(scheduledWrites);
        const schedulerCompletion = scheduler.waitAll();
        await withTestHangCeiling(Promise.all([allScheduledWrites, schedulerCompletion]), testName);
        const roster = await withTestHangCeiling(readWritableDispatchRoster(rosterPath), testName);
        assert.deepEqual(Object.keys(roster.agents).sort(), [...agentNames].sort());
      } finally {
        await withTestHangCeiling(Promise.allSettled(scheduledWrites), testName);
        await withTestHangCeiling(rm(temporaryDirectory, { recursive: true, force: true }), testName);
      }
    },
  ), { numRuns: 25 }), testName);
});

void test("forget by pane removes exactly one unique roster entry", async () => {
  const testName = "forget by pane removes exactly one unique roster entry";
  await withTestHangCeiling(fc.assert(fc.asyncProperty(
    fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/u), {
      minLength: 1,
      maxLength: 8,
    }),
    fc.integer({ min: 0, max: 8 }),
    async (agentNames, targetPaneIndex) => {
      const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-roster-forget-property-"));
      const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
      const initialAgents = Object.fromEntries(agentNames.map((agentName, paneIndex) => [
        agentName,
        { parentName: "parent-orch", pane: `pane-${paneIndex}` },
      ]));
      const targetPane = targetPaneIndex < agentNames.length
        ? `pane-${targetPaneIndex}`
        : "pane-unmatched";
      try {
        await withTestHangCeiling(
          writeFile(rosterPath, JSON.stringify({ version: 2, agents: initialAgents })),
          testName,
        );

        const removed = await withTestHangCeiling(
          forgetDispatchRosterAgent({ rosterPath }, { pane: targetPane }),
          testName,
        );
        const roster = await withTestHangCeiling(readWritableDispatchRoster(rosterPath), testName);
        const expectedAgents = Object.fromEntries(
          Object.entries(initialAgents).filter(([, rosterEntry]) => rosterEntry.pane !== targetPane),
        );

        assert.equal(removed, targetPaneIndex < agentNames.length);
        assert.deepEqual({ ...roster.agents }, expectedAgents);
      } finally {
        await withTestHangCeiling(rm(temporaryDirectory, { recursive: true, force: true }), testName);
      }
    },
  ), { numRuns: 25 }), testName);
});

void test("forget by pane preserves every roster entry when the pane is ambiguous", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-roster-forget-ambiguous-"));
  const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
  const originalAgents = {
    "first-agent": { parentName: "parent-orch", pane: "shared-pane" },
    "second-agent": { parentName: "parent-orch", pane: "shared-pane" },
  };
  try {
    await withTestHangCeiling(
      writeFile(rosterPath, JSON.stringify({ version: 2, agents: originalAgents })),
      "forget by pane preserves every roster entry when the pane is ambiguous",
    );

    assert.equal(await withTestHangCeiling(
      forgetDispatchRosterAgent({ rosterPath }, { pane: "shared-pane" }),
      "forget by pane preserves every roster entry when the pane is ambiguous",
    ), false);
    const roster = await withTestHangCeiling(
      readWritableDispatchRoster(rosterPath),
      "forget by pane preserves every roster entry when the pane is ambiguous",
    );
    assert.deepEqual({ ...roster.agents }, originalAgents);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

void test("B.2 row 6: a read, modify, write cycle preserves another entry's parent node", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-roster-qualified-"));
  const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
  try {
    await writeFile(rosterPath, JSON.stringify({
      version: 2,
      agents: {
        "cairn-web-lane": {
          parentName: "fable-cairn-orch",
          parentNode: "mac",
          pane: "w1:p2",
          parentLabel: "fable-cairn-orch",
        },
      },
    }));

    await setDispatchRosterParent({ rosterPath }, {
      agentName: "another-lane",
      parentName: "host-a-orch",
      pane: "w1:p3",
      parentLabel: "host-a-orch",
    });

    const roster = await readWritableDispatchRoster(rosterPath);
    assert.equal(roster.agents["cairn-web-lane"]?.parentNode, "mac");
    assert.equal(roster.agents["another-lane"]?.parentNode, undefined);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

void test("a parent on another machine is written with the node that qualifies it", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-roster-qualified-write-"));
  const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
  try {
    await setDispatchRosterParent({ rosterPath }, {
      agentName: "cairn-web-lane",
      parentName: "fable-cairn-orch",
      parentNode: "mac",
      pane: "w1:p2",
      parentLabel: "fable-cairn-orch",
    });

    const roster = JSON.parse(await readFile(rosterPath, "utf8")) as {
      agents: Record<string, { parentNode?: string }>;
    };
    assert.equal(roster.agents["cairn-web-lane"]?.parentNode, "mac");
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

void test("ticket metadata survives unrelated writes and same-pane regrouping, while old entries stay valid", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-roster-ticket-"));
  const rosterPath = join(directory, "roster.json");
  try {
    await writeFile(rosterPath, JSON.stringify({ version: 2, agents: {
      legacy: { parentName: "parent-orch" },
    } }));
    await setDispatchRosterParent({ rosterPath }, {
      agentName: "lane", parentName: "parent-orch", pane: "w1:p2", ticket: "CAI-3327",
    });
    await setDispatchRosterParent({ rosterPath }, {
      agentName: "other", parentName: "parent-orch", pane: "w1:p3",
    });
    await setDispatchRosterParent({ rosterPath }, {
      agentName: "lane", parentName: "new-orch", pane: "w1:p2",
    });
    const roster = await readWritableDispatchRoster(rosterPath);
    assert.deepEqual(roster.agents.legacy, { parentName: "parent-orch" });
    assert.deepEqual(roster.agents.lane, { parentName: "new-orch", pane: "w1:p2", ticket: "CAI-3327" });
    await setDispatchRosterParent({ rosterPath, isAgentLive: () => Promise.resolve(false) }, {
      agentName: "lane", parentName: "new-orch", pane: "w1:p4",
    });
    assert.deepEqual((await readWritableDispatchRoster(rosterPath)).agents.lane,
      { parentName: "new-orch", pane: "w1:p4" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("the writable roster reader rejects version 1", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-roster-v1-"));
  try {
    const rosterPath = join(temporaryDirectory, "dispatch-roster.json");
    await writeFile(rosterPath, '{"version":1,"agents":{"lane":{"parent":"old-terminal","parentLabel":"orch"}}}');
    await assert.rejects(readWritableDispatchRoster(rosterPath), /dispatch roster must contain version 2/u);
  } finally { await rm(temporaryDirectory, { recursive: true, force: true }); }
});

void test("a legacy roster lock refusal names the standalone unlock command", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-roster-old-lock-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const rosterPath = join(directory, "roster.json");
  const lockPath = dispatchRosterLockPath(rosterPath);
  await mkdir(lockPath);
  await assert.rejects(
    setDispatchRosterParent({ rosterPath }, { agentName: "worker", parentName: "parent-orch" }),
    { name: "DispatchRosterLockedError", message: /then run node run\.mts roster-unlock\.mts from agent-config\/codex\/cairn-tooling$/u },
  );
  assert.equal((await stat(lockPath)).isDirectory(), true);
});
