import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, open as openFile, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { resolveFleetStateLockPaths } from "@cairn/contract/config";
import { machineSecretHash, type RegistrySnapshot } from "../src/connector-uplink/registry.ts";
import {
  DurableRevocationStore,
  INDETERMINATE_COMMIT_MARKER,
  RevocationStateError,
  RevocationStateIndeterminateError,
  RevocationStateLockedError,
  UNNAMED_STATE_HOLDER,
  createNodeRevocationStateFilesystem,
  nodeRevocationStateFilesystem,
  parseRevocationDocument,
  type RevocationStateFileHandleFactory,
  type RevocationStateFilesystem,
} from "../src/connector-uplink/revocation-store.ts";

const A_SECRET = "node-a-secret-value-here";
const B_SECRET = "node-b-secret-value-here";
const POSIX_MODE_BITS_SKIP_REASON =
  "POSIX mode bits are not observable on win32; the store sets no Windows ACL and its access-control equivalence is UNPROVED here";

type StateWorld = Readonly<{
  statePath: string;
  lockPath: string;
  directoryPath: string;
  temporaryPath: string;
  storeWith: (filesystem?: RevocationStateFilesystem) => DurableRevocationStore;
}>;


async function stateWorld(register: (release: () => Promise<void>) => void): Promise<StateWorld> {
  const root = await mkdtemp(join(tmpdir(), "cairn-revocation-state-"));
  register(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const directoryPath = join(root, "state");
  const statePath = join(directoryPath, "fleet-revocation.json");
  const lockPath = resolveFleetStateLockPaths(statePath).runLockPath;
  return {
    statePath,
    lockPath,
    directoryPath,
    temporaryPath: `${statePath}.next`,
    storeWith: (filesystem) =>
      new DurableRevocationStore({ statePath, filesystem }),
  };
}

/** One method replaced by a throw, every other step real, which is what makes a crash point exact. */
function filesystemFailing(
  method: keyof RevocationStateFilesystem,
  failure: Error,
): RevocationStateFilesystem {
  // A renamed seam method would otherwise add a dead key and leave the commit fully working, so the
  // crash test would pass while injecting nothing at all.
  assert.ok(method in nodeRevocationStateFilesystem, `no such filesystem seam method: ${method}`);
  return { ...nodeRevocationStateFilesystem, [method]: () => Promise.reject(failure) };
}

function filesystemWithDirectorySyncEperm(
  world: StateWorld,
  platform: NodeJS.Platform,
): Readonly<{
  filesystem: RevocationStateFilesystem;
  directoryOpenCalls: () => number;
  directorySyncCalls: () => number;
}> {
  let directoryOpenCallCount = 0;
  let directorySyncCallCount = 0;
  const openFailingDirectory: RevocationStateFileHandleFactory = async (filePath, flags, mode) => {
    if (filePath === world.directoryPath) {
      directoryOpenCallCount += 1;
      return {
        chmod: async () => {},
        writeFile: async () => {},
        sync: () => {
          directorySyncCallCount += 1;
          return Promise.reject(
            Object.assign(new Error("operation not permitted, fsync"), { code: "EPERM" }),
          );
        },
        close: async () => {},
      };
    }
    const handle = await openFile(filePath, flags, mode);
    return {
      chmod: (fileMode) => handle.chmod(fileMode),
      writeFile: (contents, encoding) => handle.writeFile(contents, encoding),
      sync: () => handle.sync(),
      close: () => handle.close(),
    };
  };
  const adapter = createNodeRevocationStateFilesystem({
    platform,
    openFileHandle: openFailingDirectory,
  });
  return {
    filesystem: {
      ...adapter,
      readDocument: async (filePath) => {
        if (filePath === world.statePath) {
          return undefined;
        }
        return adapter.readDocument(filePath);
      },
    },
    directoryOpenCalls: () => directoryOpenCallCount,
    directorySyncCalls: () => directorySyncCallCount,
  };
}


function snapshotOf(generation: number, admittedSecrets: readonly string[], revokedSecrets: readonly string[]): RegistrySnapshot {
  return {
    generation,
    admitted: admittedSecrets.map((secret, offset) => ({
      nodeId: `node-${offset}`,
      secretHash: machineSecretHash(secret),
      credentialGeneration: generation,
    })),
    revokedHashes: revokedSecrets.map((secret) => machineSecretHash(secret)),
  };
}

async function withWorld(body: (world: StateWorld) => Promise<void>): Promise<void> {
  const releases: (() => Promise<void>)[] = [];
  const world = await stateWorld((release) => releases.push(release));
  try {
    await body(world);
  } finally {
    for (const release of releases.reverse()) {
      await release();
    }
  }
}


void test("a committed document is read back by a later store, which is the restart case", async () => {
  await withWorld(async (world) => {
    const committed = snapshotOf(3, [A_SECRET], [B_SECRET]);
    const writer = world.storeWith();
    await writer.open();
    await writer.commit(committed);
    await writer.close();

    const reader = world.storeWith();
    await reader.open();
    try {
      assert.deepEqual(await reader.read(), committed);
    } finally {
      await reader.close();
    }
  });
});

void test("a state directory with no document yet reads as nothing revoked", async () => {
  await withWorld(async (world) => {
    const store = world.storeWith();
    await store.open();
    try {
      assert.deepEqual(await store.read(), { generation: 0, admitted: [], revokedHashes: [] });
    } finally {
      await store.close();
    }
  });
});

void test("the real adapter skips directory fsync on win32 and refuses it elsewhere", async () => {
  await withWorld(async (world) => {
    const failingFilesystem = filesystemWithDirectorySyncEperm(world, "win32");
    const store = world.storeWith(failingFilesystem.filesystem);
    await store.open();
    try {
      await store.commit(snapshotOf(1, [A_SECRET], []));
      assert.equal(failingFilesystem.directoryOpenCalls(), 0);
      assert.equal(failingFilesystem.directorySyncCalls(), 0);
    } finally {
      await store.close();
    }
  });

  await withWorld(async (world) => {
    const failingFilesystem = filesystemWithDirectorySyncEperm(world, "linux");
    const store = world.storeWith(failingFilesystem.filesystem);
    await store.open();
    try {
      await assert.rejects(
        store.commit(snapshotOf(1, [A_SECRET], [])),
        (error: unknown) => {
          assert.ok(error instanceof RevocationStateIndeterminateError);
          assert.ok(error.message.includes("operation not permitted, fsync"));
          return true;
        },
      );
      assert.equal(failingFilesystem.directoryOpenCalls(), 1);
      assert.equal(failingFilesystem.directorySyncCalls(), 1);
    } finally {
      await store.close();
    }
  });
});

void test("a crash after the temporary write and before the rename leaves the committed document standing", async () => {
  await withWorld(async (world) => {
    const settled = snapshotOf(1, [A_SECRET], []);
    const store = world.storeWith();
    await store.open();
    await store.commit(settled);
    await store.close();

    const crashing = world.storeWith(
      filesystemFailing("renameTemporaryDocument", new Error("the rename could not complete")),
    );
    await assert.rejects(
      crashing.commit(snapshotOf(2, [], [A_SECRET, B_SECRET])),
      /the rename could not complete/u,
    );

    const reader = world.storeWith();
    assert.deepEqual(await reader.read(), settled);
    // The half-written temporary is scratch and must not be left where a later read could find it.
    await assert.rejects(readFile(world.temporaryPath, "utf8"), /ENOENT/u);
  });
});

void test("a crash after the rename and before the directory flush reports the commit as landed", async () => {
  await withWorld(async (world) => {
    const settled = snapshotOf(1, [A_SECRET], []);
    const store = world.storeWith();
    await store.open();
    await store.commit(settled);
    await store.close();

    // The rename succeeds, so the new document is already what the next process will read. Only the
    // directory flush fails. Calling that a refusal would leave admission less revoked than disk.
    const revoking = snapshotOf(2, [], [A_SECRET, B_SECRET]);
    const crashing = world.storeWith(
      filesystemFailing("syncDirectory", new Error("the directory could not be flushed")),
    );
    await crashing.commit(revoking);

    const reader = world.storeWith();
    assert.deepEqual(await reader.read(), revoking);
  });
});

const DIRECTOR_SNAPSHOT: RegistrySnapshot = {
  generation: 1,
  admitted: [{ nodeId: "node-a", secretHash: machineSecretHash(A_SECRET), credentialGeneration: 1, role: "director", crew: "ops" }],
  revokedHashes: [],
};

for (const [label, registryV2Ready] of [
  ["no relay capability is wired", undefined],
  ["the relay does not report reading v2", () => Promise.resolve(false)],
  ["the relay check fails", () => Promise.reject(new Error("relay unreachable"))],
] as const) {
  void test(`a commit writes v1 without role or crew when ${label}`, async () => {
    await withWorld(async (world) => {
      const store = new DurableRevocationStore({
        statePath: world.statePath, ...(registryV2Ready === undefined ? {} : { registryV2Ready }),
      });
      await store.commit(DIRECTOR_SNAPSHOT);
      assert.deepEqual(JSON.parse(await readFile(world.statePath, "utf8")), {
        version: 1, generation: 1, revokedHashes: [],
        admitted: [{ nodeId: "node-a", secretHash: machineSecretHash(A_SECRET), credentialGeneration: 1 }],
      });
    });
  });
}

void test("a commit writes v2 once the relay reads it, and a v2 store never asks again or steps back", async () => {
  await withWorld(async (world) => {
    let asked = 0;
    const store = new DurableRevocationStore({
      statePath: world.statePath, registryV2Ready: () => { asked += 1; return Promise.resolve(true); },
    });
    await store.commit(DIRECTOR_SNAPSHOT);
    await store.commit({ ...DIRECTOR_SNAPSHOT, generation: 2 });
    assert.equal(asked, 1);
    let reopenedAsked = 0;
    const reopened = new DurableRevocationStore({
      statePath: world.statePath, registryV2Ready: () => { reopenedAsked += 1; return Promise.resolve(false); },
    });
    assert.deepEqual(await reopened.read(), { ...DIRECTOR_SNAPSHOT, generation: 2 });
    await reopened.commit({ ...DIRECTOR_SNAPSHOT, generation: 3 });
    assert.equal(reopenedAsked, 0);
    assert.deepEqual(JSON.parse(await readFile(world.statePath, "utf8")), { ...DIRECTOR_SNAPSHOT, generation: 3, version: 2 });
  });
});

void test("a post-rename failure whose valid document differs refuses as indeterminate", async () => {
  await withWorld(async (world) => {
    const target = snapshotOf(2, [], [A_SECRET]);
    const different = snapshotOf(2, [B_SECRET], []);
    const crashing = world.storeWith({
      ...nodeRevocationStateFilesystem,
      syncDirectory: () => Promise.reject(new Error("the directory could not be flushed")),
      readDocument: () => Promise.resolve(JSON.stringify({
        version: 1,
        ...different,
      })),
    });

    await assert.rejects(
      crashing.commit(target),
      (error: unknown) => {
        assert.ok(error instanceof RevocationStateIndeterminateError);
        assert.ok(error.message.includes(INDETERMINATE_COMMIT_MARKER));
        return true;
      },
    );
  });
});


void test("a truncated document fails closed rather than reading as nothing revoked", async () => {
  await withWorld(async (world) => {
    const store = world.storeWith();
    await store.open();
    await store.commit(snapshotOf(4, [A_SECRET], [B_SECRET]));
    await store.close();
    const whole = await readFile(world.statePath, "utf8");
    await writeFile(world.statePath, whole.slice(0, Math.floor(whole.length / 2)), "utf8");

    const reader = world.storeWith();
    await assert.rejects(reader.read(), RevocationStateError);
  });
});

void test("no refusal message carries a secret, a hash or a line of the document", () => {
  const admittedCredential = {
    nodeId: "node-a",
    secretHash: machineSecretHash(A_SECRET),
    credentialGeneration: 1,
  };
  const wholeDocument = JSON.stringify({
    version: 1,
    generation: 1,
    admitted: [admittedCredential],
    revokedHashes: [machineSecretHash(B_SECRET)],
  });
  const disclosing = [
    // Wrong version.
    JSON.stringify({ ...JSON.parse(wholeDocument) as object, version: 99 }),
    // Malformed JSON that still carries the secrets in its text.
    `${wholeDocument.slice(0, -1)},`,
    // Truncated halfway, which is what a torn write looks like.
    wholeDocument.slice(0, Math.floor(wholeDocument.length / 2)),
    // Incoherent, so the coherence branch is covered by the same rule.
    JSON.stringify({
      version: 1,
      generation: 1,
      admitted: [{ ...admittedCredential, credentialGeneration: 9 }],
      revokedHashes: [machineSecretHash(B_SECRET)],
    }),
  ];
  for (const documentText of disclosing) {
    assert.throws(
      () => parseRevocationDocument(documentText),
      (error: unknown) => {
        assert.ok(error instanceof RevocationStateError);
        for (const forbidden of [
          A_SECRET,
          B_SECRET,
          machineSecretHash(A_SECRET),
          machineSecretHash(B_SECRET),
          "node-a",
        ]) {
          assert.ok(!error.message.includes(forbidden), `message disclosed ${forbidden.slice(0, 8)}`);
        }
        return true;
      },
    );
  }
});


void test("a second store on one state directory is refused and names the holder's command and process ID", async () => {
  await withWorld(async (world) => {
    const first = new DurableRevocationStore({ statePath: world.statePath, command: "cairn sidecar" });
    await first.open();
    try {
      const second = new DurableRevocationStore({ statePath: world.statePath, command: "cairn tracked-work" });
      await assert.rejects(second.open(), (error: unknown) => {
        assert.ok(error instanceof RevocationStateLockedError);
        assert.equal(error.holder, `cairn sidecar (pid ${process.pid})`);
        assert.equal(error.message, `the fleet state lock at ${world.lockPath} is held by ${error.holder}`);
        return true;
      });
    } finally {
      await first.close();
    }
  });
});

void test("a refusal whose holder left no name says who it may be", async () => {
  await withWorld(async (world) => {
    const first = world.storeWith();
    await first.open();
    try {
      await assert.rejects(new DurableRevocationStore({ statePath: world.statePath, command: "cairn sidecar" }).open(), (error: unknown) => {
        assert.ok(error instanceof RevocationStateLockedError);
        assert.equal(error.holder, UNNAMED_STATE_HOLDER);
        return true;
      });
    } finally {
      await first.close();
    }
  });
});

void test("closing a store twice releases the lock once and leaves the next holder alone", async () => {
  await withWorld(async (world) => {
    const first = world.storeWith();
    await first.open();
    await first.close();
    const second = world.storeWith();
    await second.open();
    try {
      await first.close();
      await assert.rejects(world.storeWith().open(), RevocationStateLockedError);
    } finally {
      await second.close();
    }
  });
});

void test("a lock that cannot be opened is its own error and not a busy lock", async () => {
  await withWorld(async (world) => {
    await mkdir(world.lockPath, { recursive: true });
    await assert.rejects(world.storeWith().open(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!(error instanceof RevocationStateLockedError));
      assert.ok(error.message.includes(`run lock ${world.lockPath}`));
      return true;
    });
  });
});

/** Opens a store in a second process, which holds it until it is killed. */
const HOLDER_PROCESS = `
  const { DurableRevocationStore } = await import(process.argv[1]);
  const store = new DurableRevocationStore({ statePath: process.argv[2], command: "cairn sidecar" });
  await store.open();
  process.stdin.on("end", () => void store.close());
  process.stdout.write("held");
  process.stdin.resume();
`;

void test("another process's lock is refused while it lives and is free once it is killed", async () => {
  await withWorld(async (world) => {
    const storeModule = new URL("../src/connector-uplink/revocation-store.ts", import.meta.url).href;
    const holder = spawn(process.execPath, ["--input-type=module", "-e", HOLDER_PROCESS, storeModule, world.statePath], {
      stdio: ["pipe", "pipe", "inherit"], windowsHide: true,
    });
    const exited = once(holder, "exit");
    try {
      await Promise.race([once(holder.stdout, "data"), exited.then(() => assert.fail("the holder exited before it held the lock"))]);
      await assert.rejects(world.storeWith().open(), RevocationStateLockedError);
      const next = new DurableRevocationStore({ statePath: world.statePath, command: "cairn sidecar" });
      await assert.rejects(next.open(), new RegExp(`held by cairn sidecar \\(pid ${holder.pid}\\)`, "u"));
      holder.kill("SIGKILL");
      await exited;
      // Windows may free a dead process's locks a moment after it reports the exit.
      for (;;) {
        try {
          await next.open();
          break;
        } catch (error: unknown) {
          if (!(error instanceof RevocationStateLockedError)) throw error;
          await nextTurn();
        }
      }
      await next.close();
    } finally {
      holder.kill("SIGKILL");
      await exited;
    }
  });
});

void test("a rewrite narrows a wide directory and a leftover temporary file", async (testContext) => {
  await withWorld(async (world) => {
    const store = world.storeWith();
    await store.open();
    try {
      await store.commit(snapshotOf(1, [A_SECRET], []));
    } finally {
      await store.close();
    }

    if (process.platform === "win32") {
      await writeFile(world.temporaryPath, "leftover", { encoding: "utf8", mode: 0o644 });
    } else {
      // Left behind by an earlier run, a different umask, or an operator.
      await chmod(world.directoryPath, 0o755);
      await writeFile(world.temporaryPath, "leftover", { encoding: "utf8", mode: 0o644 });
      await chmod(world.temporaryPath, 0o644);
      assert.equal((await stat(world.directoryPath)).mode & 0o777, 0o755, "the red input is in place");
      assert.equal((await stat(world.temporaryPath)).mode & 0o777, 0o644, "the red input is in place");
    }

    const rewriting = world.storeWith();
    await rewriting.open();
    try {
      await rewriting.commit(snapshotOf(2, [], [A_SECRET]));
      await testContext.test(
        "posix mode bits",
        { skip: process.platform === "win32" ? POSIX_MODE_BITS_SKIP_REASON : false },
        async () => {
          assert.equal((await stat(world.directoryPath)).mode & 0o777, 0o700);
          assert.equal((await stat(world.statePath)).mode & 0o777, 0o600);
        },
      );
      assert.equal((await stat(world.directoryPath)).isDirectory(), true);
      assert.equal((await stat(world.statePath)).isFile(), true);
      await assert.rejects(readFile(world.temporaryPath, "utf8"), /ENOENT/u);
    } finally {
      await rewriting.close();
    }
  });
});
