import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { codexConfigurationPath, recordedTrustLevel, seedCodexTrust } from "../src/index.ts";

const fixturePath = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "codex-config-projects.toml",
);

type Sandbox = Readonly<{
  home: string;
  spawnRoot: string;
  cleanup: () => Promise<void>;
}>;

async function makeSandbox(): Promise<Sandbox> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "cairn-codex-trust-")));
  const home = join(base, "home");
  const spawnRoot = join(home, "spawn");
  await mkdir(spawnRoot, { recursive: true });
  return {
    home,
    spawnRoot,
    cleanup: async () => {
      await rm(base, { recursive: true, force: true });
    },
  };
}

/** Plants the real file's shape with its spawn-root placeholders bound to this sandbox. */
async function plantRealConfiguration(sandbox: Sandbox): Promise<string> {
  const template = await readFile(fixturePath, "utf8");
  const tomlPath = (path: string): string => path.replaceAll("\\", "\\\\");
  const contents = template
    .replaceAll("__SPAWN_ROOT__", tomlPath(sandbox.spawnRoot))
    .replaceAll("__OUTSIDE_ROOT__", tomlPath(join(sandbox.home, "elsewhere")));
  const configurationPath = codexConfigurationPath(sandbox.home);
  await mkdir(dirname(configurationPath), { recursive: true });
  await writeFile(configurationPath, contents, "utf8");
  return configurationPath;
}

async function readConfiguration(sandbox: Sandbox): Promise<string> {
  return await readFile(codexConfigurationPath(sandbox.home), "utf8");
}

void test("a codex spawn into a never-seen directory is trusted before the pane opens", async () => {
  const sandbox = await makeSandbox();
  try {
    const configurationPath = await plantRealConfiguration(sandbox);
    const before = await readFile(configurationPath, "utf8");
    const workingDirectory = join(sandbox.spawnRoot, "fresh-project");
    await mkdir(workingDirectory, { recursive: true });
    assert.equal(recordedTrustLevel(before, workingDirectory), undefined);

    const outcome = await seedCodexTrust({
      kind: "codex",
      workingDirectory,
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "seeded");
    const after = await readConfiguration(sandbox);
    assert.equal(recordedTrustLevel(after, workingDirectory), "trusted");
    // Every byte the file already held survives, credential-bearing tail included.
    assert.ok(after.startsWith(before));
    assert.ok(after.includes('[otel.exporter.otlp-http.headers]'));
  } finally {
    await sandbox.cleanup();
  }
});

void test("a directory the operator marked untrusted is never overruled", async () => {
  const sandbox = await makeSandbox();
  try {
    const configurationPath = await plantRealConfiguration(sandbox);
    const before = await readFile(configurationPath, "utf8");
    const workingDirectory = join(sandbox.spawnRoot, "refused-project");
    await mkdir(workingDirectory, { recursive: true });

    const outcome = await seedCodexTrust({
      kind: "codex",
      workingDirectory,
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "failed");
    assert.equal(await readConfiguration(sandbox), before);
  } finally {
    await sandbox.cleanup();
  }
});

void test("a directory already trusted is reported without a second entry", async () => {
  const sandbox = await makeSandbox();
  try {
    const configurationPath = await plantRealConfiguration(sandbox);
    const before = await readFile(configurationPath, "utf8");
    const workingDirectory = join(sandbox.spawnRoot, "already-trusted-project");
    await mkdir(workingDirectory, { recursive: true });

    const outcome = await seedCodexTrust({
      kind: "codex",
      workingDirectory,
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "already-trusted");
    assert.equal(await readConfiguration(sandbox), before);
  } finally {
    await sandbox.cleanup();
  }
});

void test("a directory outside the spawn root, and the root itself, are never written", async () => {
  const sandbox = await makeSandbox();
  try {
    const configurationPath = await plantRealConfiguration(sandbox);
    const before = await readFile(configurationPath, "utf8");
    const outside = join(sandbox.home, "outside-project");
    await mkdir(outside, { recursive: true });

    for (const workingDirectory of [outside, sandbox.spawnRoot]) {
      assert.equal(
        await seedCodexTrust({
          kind: "codex",
          workingDirectory,
          spawnRoot: sandbox.spawnRoot,
          homeDirectory: sandbox.home,
        }),
        "outside-spawn-root",
      );
    }
    assert.equal(await readConfiguration(sandbox), before);
  } finally {
    await sandbox.cleanup();
  }
});

void test("a missing config file is created with only the seeded entry", async () => {
  const sandbox = await makeSandbox();
  try {
    const workingDirectory = join(sandbox.spawnRoot, "first-ever-project");
    await mkdir(workingDirectory, { recursive: true });

    const outcome = await seedCodexTrust({
      kind: "codex",
      workingDirectory,
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "seeded");
    assert.equal(recordedTrustLevel(await readConfiguration(sandbox), workingDirectory), "trusted");
  } finally {
    await sandbox.cleanup();
  }
});

void test("an existing config that cannot be read is never replaced by an empty one", {
  skip: process.platform === "win32" ? "Windows does not enforce POSIX chmod permissions" : false,
}, async () => {
  const sandbox = await makeSandbox();
  try {
    const configurationPath = await plantRealConfiguration(sandbox);
    const before = await readFile(configurationPath, "utf8");
    const workingDirectory = join(sandbox.spawnRoot, "unreadable-case");
    await mkdir(workingDirectory, { recursive: true });
    // Write-only, so readFile fails with EACCES while the file and its credential still exist.
    await chmod(configurationPath, 0o200);

    const outcome = await seedCodexTrust({
      kind: "codex",
      workingDirectory,
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    await chmod(configurationPath, 0o600);
    assert.equal(outcome, "failed");
    assert.equal(await readFile(configurationPath, "utf8"), before);
  } finally {
    await sandbox.cleanup();
  }
});

void test("CAI-3250 case 13 and 14: codex records the exact working directory before it appends, and nothing it refuses or fails to record", async () => {
  const sandbox = await makeSandbox();
  try {
    const configurationPath = await plantRealConfiguration(sandbox);
    const before = await readFile(configurationPath, "utf8");
    const recorded: unknown[] = [];
    const seed = (workingDirectory: string, fail = false) => seedCodexTrust({ kind: "codex", workingDirectory, spawnRoot: sandbox.spawnRoot, homeDirectory: sandbox.home,
      record: async (item) => { recorded.push(item); assert.equal(await readConfiguration(sandbox), before, "recorded before the write"); if (fail) throw new Error("receipt is read-only"); } });
    for (const refused of ["refused-project", "already-trusted-project", ".."]) assert.notEqual(await seed(join(sandbox.spawnRoot, refused)), "seeded");
    assert.equal(await seed(sandbox.spawnRoot), "outside-spawn-root");
    assert.deepEqual(recorded, []);
    assert.equal(await seed(join(sandbox.spawnRoot, "fresh-project"), true), "failed");
    assert.equal(await readConfiguration(sandbox), before);
    assert.equal(await seed(join(sandbox.spawnRoot, "fresh-project")), "seeded");
    const entry = { kind: "agent-trust", cli: "codex", path: configurationPath, key: join(sandbox.spawnRoot, "fresh-project"), field: "trust_level", written: "trusted", prior: { state: "absent" } };
    assert.deepEqual(recorded, [entry, entry]);
  } finally {
    await sandbox.cleanup();
  }
});
