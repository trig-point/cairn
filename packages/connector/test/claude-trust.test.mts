import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readReceipt, receiptPath } from "@cairn/contract/install-receipt";
import { resolveTrustKey, seedClaudeTrust, type ClaudeTrustSeedOptions } from "../src/index.ts";
import { claudeNeverOpened } from "../src/trust/claude-trust.ts";
import { trustReceiptRun } from "../src/trust/shared.ts";

const fixturePath = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "claude-json-existing.json",
);

async function makeSandbox(): Promise<Readonly<{
  home: string;
  spawnRoot: string;
  cleanup: () => Promise<void>;
}>> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "cairn-trust-")));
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

async function readProjects(home: string): Promise<Record<string, Record<string, unknown>>> {
  const contents = await readFile(join(home, ".claude.json"), "utf8");
  const parsed: unknown = JSON.parse(contents);
  const projects = (parsed as { projects?: Record<string, Record<string, unknown>> }).projects;
  return projects ?? {};
}

function projectKey(directory: string): string {
  return process.platform === "win32" ? directory.replaceAll("\\", "/") : directory;
}

void test("a never-seen directory under the spawn root gets the trust entry", async () => {
  const sandbox = await makeSandbox();
  try {
    const workingDirectory = join(sandbox.spawnRoot, "fresh-project");
    await mkdir(workingDirectory, { recursive: true });

    const outcome = await seedClaudeTrust({
      kind: "claude",
      workingDirectory,
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "seeded");
    const projects = await readProjects(sandbox.home);
    assert.deepEqual(projects[projectKey(workingDirectory)], { hasTrustDialogAccepted: true });
    const configuration = JSON.parse(await readFile(join(sandbox.home, ".claude.json"), "utf8")) as Record<string, unknown>;
    assert.equal(Object.hasOwn(configuration, "hasCompletedOnboarding"), false);
  } finally {
    await sandbox.cleanup();
  }
});

void test("a trust check for a permission switch leaves the Claude settings alone", async () => {
  const sandbox = await makeSandbox();
  try {
    const state = join(sandbox.home, ".claude.json");
    const original = await readFile(fixturePath, "utf8");
    await writeFile(state, original);
    assert.equal(await seedClaudeTrust({ kind: "claude", workingDirectory: sandbox.spawnRoot, spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home, acceptBypass: true, checkOnly: true }), "seeded");
    assert.equal(await readFile(state, "utf8"), original);
    await assert.rejects(readFile(join(sandbox.home, ".claude", "settings.json"), "utf8"), { code: "ENOENT" });
  } finally {
    await sandbox.cleanup();
  }
});

void test("a directory outside the spawn root is never written", async () => {
  const sandbox = await makeSandbox();
  try {
    const workingDirectory = join(sandbox.home, "outside-project");
    await mkdir(workingDirectory, { recursive: true });

    const outcome = await seedClaudeTrust({
      kind: "claude",
      workingDirectory,
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "outside-spawn-root");
    await assert.rejects(readFile(join(sandbox.home, ".claude.json"), "utf8"));
  } finally {
    await sandbox.cleanup();
  }
});

void test("an existing configuration keeps every other key unchanged", async () => {
  const sandbox = await makeSandbox();
  try {
    const original = await readFile(fixturePath, "utf8");
    await mkdir(sandbox.home, { recursive: true });
    await writeFile(join(sandbox.home, ".claude.json"), original, "utf8");
    const workingDirectory = join(sandbox.spawnRoot, "fresh-project");
    await mkdir(workingDirectory, { recursive: true });

    const outcome = await seedClaudeTrust({
      kind: "claude",
      workingDirectory,
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "seeded");
    const before = JSON.parse(original) as Record<string, unknown>;
    const after = JSON.parse(
      await readFile(join(sandbox.home, ".claude.json"), "utf8"),
    ) as Record<string, unknown>;
    const beforeProjects = before.projects as Record<string, unknown>;
    const afterProjects = after.projects as Record<string, unknown>;
    delete before.projects;
    delete after.projects;
    assert.deepEqual(after, before);
    for (const [existingKey, existingValue] of Object.entries(beforeProjects)) {
      assert.deepEqual(afterProjects[existingKey], existingValue);
    }
    assert.deepEqual(afterProjects[projectKey(workingDirectory)], { hasTrustDialogAccepted: true });
  } finally {
    await sandbox.cleanup();
  }
});

void test("a worktree keys the trust on the main checkout root, not the worktree path", async () => {
  const sandbox = await makeSandbox();
  try {
    const mainCheckout = join(sandbox.spawnRoot, "repo");
    const worktree = join(sandbox.spawnRoot, "worktrees", "lane");
    await mkdir(join(mainCheckout, ".git", "worktrees", "lane"), { recursive: true });
    await mkdir(join(worktree, "packages", "sidecar"), { recursive: true });
    await writeFile(
      join(worktree, ".git"),
      `gitdir: ${join(mainCheckout, ".git", "worktrees", "lane")}\n`,
      "utf8",
    );

    const outcome = await seedClaudeTrust({
      kind: "claude",
      workingDirectory: join(worktree, "packages", "sidecar"),
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "seeded");
    const projects = await readProjects(sandbox.home);
    assert.deepEqual(Object.keys(projects), [projectKey(mainCheckout)]);
  } finally {
    await sandbox.cleanup();
  }
});

void test("a directory inside a repository keys on the repository root", async () => {
  const sandbox = await makeSandbox();
  try {
    const repository = join(sandbox.spawnRoot, "plain-repo");
    await mkdir(join(repository, ".git"), { recursive: true });
    await mkdir(join(repository, "src", "deep"), { recursive: true });

    const outcome = await seedClaudeTrust({
      kind: "claude",
      workingDirectory: join(repository, "src", "deep"),
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "seeded");
    assert.deepEqual(Object.keys(await readProjects(sandbox.home)), [projectKey(repository)]);
  } finally {
    await sandbox.cleanup();
  }
});

void test("the spawn root itself is trusted when it is not the home directory", async () => {
  const sandbox = await makeSandbox();
  try {
    // The control proves this sandbox does seed, so the root's refusal is a decision, not inaction.
    const underRoot = join(sandbox.spawnRoot, "fresh-project");
    await mkdir(underRoot, { recursive: true });
    assert.equal(
      await seedClaudeTrust({
        kind: "claude",
        workingDirectory: underRoot,
        spawnRoot: sandbox.spawnRoot,
        homeDirectory: sandbox.home,
      }),
      "seeded",
    );

    const outcome = await seedClaudeTrust({
      kind: "claude",
      workingDirectory: sandbox.spawnRoot,
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "seeded");
    assert.deepEqual(Object.keys(await readProjects(sandbox.home)), [projectKey(underRoot), projectKey(sandbox.spawnRoot)]);
  } finally {
    await sandbox.cleanup();
  }
});

void test("an unset spawn root seeds nothing", async () => {
  const sandbox = await makeSandbox();
  try {
    const workingDirectory = join(sandbox.spawnRoot, "fresh-project");
    await mkdir(workingDirectory, { recursive: true });

    const outcome = await seedClaudeTrust({
      kind: "claude",
      workingDirectory,
      spawnRoot: undefined,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "outside-spawn-root");
    await assert.rejects(readFile(join(sandbox.home, ".claude.json"), "utf8"));
  } finally {
    await sandbox.cleanup();
  }
});

void test("a gateway launch completes onboarding without approving inherited keys", async () => {
  const sandbox = await makeSandbox();
  try {
    const configurationPath = join(sandbox.home, ".claude.json");
    const workingDirectory = join(sandbox.spawnRoot, "gateway-lane");
    await mkdir(workingDirectory);
    const existing = { customApiKeyResponses: { approved: [], rejected: ["operator-key"] },
      projects: { [projectKey(workingDirectory)]: { hasTrustDialogAccepted: true } } };
    await writeFile(configurationPath, JSON.stringify(existing));
    assert.equal(await seedClaudeTrust({ kind: "claude", workingDirectory,
      spawnRoot: sandbox.spawnRoot, homeDirectory: sandbox.home, completeOnboarding: true }), "seeded");
    assert.deepEqual(JSON.parse(await readFile(configurationPath, "utf8")), {
      ...existing, hasCompletedOnboarding: true,
    });
    assert.equal(await seedClaudeTrust({ kind: "claude", workingDirectory: sandbox.home,
      spawnRoot: sandbox.home, homeDirectory: sandbox.home, completeOnboarding: true }), "not-applicable");
    assert.equal(Object.hasOwn(await readProjects(sandbox.home), projectKey(sandbox.home)), false);
  } finally {
    await sandbox.cleanup();
  }
});

void test("a key already accepted is reported as already trusted and rewrites nothing", async () => {
  const sandbox = await makeSandbox();
  try {
    const workingDirectory = join(sandbox.spawnRoot, "known-project");
    await mkdir(workingDirectory, { recursive: true });
    await mkdir(sandbox.home, { recursive: true });
    const contents = `${JSON.stringify(
      { projects: { [projectKey(workingDirectory)]: { hasTrustDialogAccepted: true, lastCost: 1 } } },
      null,
      2,
    )}\n`;
    await writeFile(join(sandbox.home, ".claude.json"), contents, "utf8");

    const outcome = await seedClaudeTrust({
      kind: "claude",
      workingDirectory,
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "already-trusted");
    assert.equal(await readFile(join(sandbox.home, ".claude.json"), "utf8"), contents);
  } finally {
    await sandbox.cleanup();
  }
});

void test("a corrupt configuration is reported as failed and left untouched", async () => {
  const sandbox = await makeSandbox();
  try {
    const workingDirectory = join(sandbox.spawnRoot, "fresh-project");
    await mkdir(workingDirectory, { recursive: true });
    await mkdir(sandbox.home, { recursive: true });
    await writeFile(join(sandbox.home, ".claude.json"), "{ not json", "utf8");

    const outcome = await seedClaudeTrust({
      kind: "claude",
      workingDirectory,
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "failed");
    assert.equal(await readFile(join(sandbox.home, ".claude.json"), "utf8"), "{ not json");
  } finally {
    await sandbox.cleanup();
  }
});

void test("a forward-slash input resolves to a native path for filesystem checks", async () => {
  const sandbox = await makeSandbox();
  try {
    const workingDirectory = join(sandbox.spawnRoot, "fresh-project");
    await mkdir(workingDirectory, { recursive: true });
    const forwardSlashInput = workingDirectory.replaceAll(sep, "/");

    const derived = await resolveTrustKey(forwardSlashInput);

    assert.equal(derived, resolve(forwardSlashInput));
    assert.equal(derived, workingDirectory);
    const foreignSeparator = sep === "/" ? "\\" : "/";
    assert.equal(
      derived.includes(foreignSeparator),
      false,
      "filesystem checks use the native path before the storage key is normalized",
    );
  } finally {
    await sandbox.cleanup();
  }
});

void test("two concurrent seedings under one root both keep their key", async () => {
  const sandbox = await makeSandbox();
  try {
    const firstDirectory = join(sandbox.spawnRoot, "first-project");
    const secondDirectory = join(sandbox.spawnRoot, "second-project");
    await mkdir(firstDirectory, { recursive: true });
    await mkdir(secondDirectory, { recursive: true });

    const outcomes = await Promise.all([firstDirectory, secondDirectory].map(
      async (workingDirectory) => await seedClaudeTrust({
        kind: "claude",
        workingDirectory,
        spawnRoot: sandbox.spawnRoot,
        homeDirectory: sandbox.home,
      }),
    ));

    assert.deepEqual(outcomes, ["seeded", "seeded"]);
    const projects = await readProjects(sandbox.home);
    assert.deepEqual(Object.keys(projects).sort(), [projectKey(firstDirectory), projectKey(secondDirectory)].sort());
  } finally {
    await sandbox.cleanup();
  }
});

void test("a gitdir under modules keys on the directory holding the .git file", async () => {
  const sandbox = await makeSandbox();
  try {
    const repository = join(sandbox.spawnRoot, "outer-repo");
    const submodule = join(repository, "vendor", "inner");
    await mkdir(join(repository, ".git", "modules", "worktrees", "inner"), { recursive: true });
    await mkdir(submodule, { recursive: true });
    await writeFile(
      join(submodule, ".git"),
      `gitdir: ${join(repository, ".git", "modules", "worktrees", "inner")}\n`,
      "utf8",
    );

    const outcome = await seedClaudeTrust({
      kind: "claude",
      workingDirectory: submodule,
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "seeded");
    assert.deepEqual(Object.keys(await readProjects(sandbox.home)), [projectKey(submodule)]);
  } finally {
    await sandbox.cleanup();
  }
});

void test("a projects value that is not an object is reported as failed", async () => {
  const sandbox = await makeSandbox();
  try {
    const workingDirectory = join(sandbox.spawnRoot, "fresh-project");
    await mkdir(workingDirectory, { recursive: true });
    await mkdir(sandbox.home, { recursive: true });
    const contents = `${JSON.stringify({ numStartups: 3, projects: 7 }, null, 2)}\n`;
    await writeFile(join(sandbox.home, ".claude.json"), contents, "utf8");

    const outcome = await seedClaudeTrust({
      kind: "claude",
      workingDirectory,
      spawnRoot: sandbox.spawnRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "failed");
    assert.equal(await readFile(join(sandbox.home, ".claude.json"), "utf8"), contents);
  } finally {
    await sandbox.cleanup();
  }
});

void test("a directory under the root whose repository root is above it is refused", async () => {
  const sandbox = await makeSandbox();
  try {
    const repository = join(sandbox.spawnRoot, "repo");
    const innerRoot = join(repository, "inner");
    const workingDirectory = join(innerRoot, "sub");
    await mkdir(join(repository, ".git"), { recursive: true });
    await mkdir(workingDirectory, { recursive: true });

    const outcome = await seedClaudeTrust({
      kind: "claude",
      workingDirectory,
      spawnRoot: innerRoot,
      homeDirectory: sandbox.home,
    });

    assert.equal(outcome, "outside-spawn-root");
    await assert.rejects(readFile(join(sandbox.home, ".claude.json"), "utf8"));
  } finally {
    await sandbox.cleanup();
  }
});

void test("an existing .claude.json that cannot be read is never replaced by an empty one", {
  skip: process.platform === "win32" ? "Windows does not enforce POSIX chmod permissions" : false,
}, async () => {
  const sandbox = await makeSandbox();
  try {
    const configurationPath = join(sandbox.home, ".claude.json");
    await mkdir(sandbox.home, { recursive: true });
    await writeFile(configurationPath, await readFile(fixturePath, "utf8"), "utf8");
    const before = await readFile(configurationPath, "utf8");
    const workingDirectory = join(sandbox.spawnRoot, "unreadable-case");
    await mkdir(workingDirectory, { recursive: true });
    // Write-only, so readFile fails with EACCES while the file and its contents still exist.
    await chmod(configurationPath, 0o200);

    const outcome = await seedClaudeTrust({
      kind: "claude",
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

void test("a spawn root above home is never trusted", async () => {
  const sandbox = await makeSandbox();
  try {
    const spawnRoot = dirname(sandbox.home);
    assert.equal(await seedClaudeTrust({ kind: "claude", workingDirectory: spawnRoot,
      spawnRoot, homeDirectory: sandbox.home, completeOnboarding: true }), "not-applicable");
    await assert.rejects(readFile(join(sandbox.home, ".claude.json"), "utf8"), { code: "ENOENT" });
  } finally {
    await sandbox.cleanup();
  }
});

void test("CAI-3250: each trust write is its own receipt run, so a write that fails after its record stays unfinished", {
  skip: process.platform === "win32" ? "Windows does not enforce POSIX chmod permissions" : false,
}, async () => {
  const sandbox = await makeSandbox();
  const environment = { HOME: sandbox.home };
  try {
    const seed = async (directory: string, failWrite: boolean) => {
      const receipt = trustReceiptRun(environment, "darwin");
      await mkdir(join(sandbox.spawnRoot, directory), { recursive: true });
      const outcome = await seedClaudeTrust({ kind: "claude", workingDirectory: join(sandbox.spawnRoot, directory), spawnRoot: sandbox.spawnRoot, homeDirectory: sandbox.home,
        record: async (item) => { await receipt.record(item); if (failWrite) await chmod(sandbox.home, 0o500); } });
      if (outcome === "seeded") await receipt.end();
      return outcome;
    };
    assert.equal(await seed("first", false), "seeded");
    assert.equal(await seed("second", true), "failed");
    await chmod(sandbox.home, 0o700);
    assert.equal(await seed("third", false), "seeded");
    // A re-seed of a field already recorded is still a write of its own: when it fails, its run stays unfinished.
    const config = JSON.parse(await readFile(join(sandbox.home, ".claude.json"), "utf8")) as { projects: Record<string, Record<string, unknown>> };
    config.projects[join(sandbox.spawnRoot, "first")]!.hasTrustDialogAccepted = false;
    await writeFile(join(sandbox.home, ".claude.json"), JSON.stringify(config));
    assert.equal(await seed("first", true), "failed");
    const receipt = await readReceipt(receiptPath(environment, "darwin")!);
    assert.deepEqual(receipt?.runs.map(({ ended }) => ended), [true, false, true, false]);
    assert.equal(receipt?.entries.filter((entry) => entry.kind === "agent-trust").length, 3);
  } finally {
    await chmod(sandbox.home, 0o700);
    await sandbox.cleanup();
  }
});

type Recorded = Parameters<NonNullable<ClaudeTrustSeedOptions["record"]>>[0];
const prior = (value: unknown): Recorded["prior"] => value === undefined ? { state: "absent" } : { state: "value", value };

for (const { name, trust, onboarding } of [{ name: "absent", trust: undefined, onboarding: undefined }, { name: "false", trust: false, onboarding: false },
  { name: "other", trust: "yes", onboarding: "later" }]) {
  void test(`CAI-3250 case 13: a seed records each field it changes, with its prior value, before it writes (prior ${name})`, async () => {
    const sandbox = await makeSandbox();
    try {
      const workingDirectory = join(sandbox.spawnRoot, "fresh-project");
      await mkdir(workingDirectory);
      const path = join(sandbox.home, ".claude.json");
      const key = projectKey(workingDirectory);
      const original = trust === undefined ? undefined : JSON.stringify({ hasCompletedOnboarding: onboarding, projects: { [key]: { hasTrustDialogAccepted: trust, lastCost: 1 } } });
      if (original !== undefined) await writeFile(path, original);
      const recorded: Recorded[] = [];
      const record = async (item: Recorded) => { recorded.push(item); assert.equal(await readFile(path, "utf8").catch(() => undefined), original, "recorded before the write"); };
      const seed = () => seedClaudeTrust({ kind: "claude", workingDirectory, spawnRoot: sandbox.spawnRoot, homeDirectory: sandbox.home, completeOnboarding: true, record });
      assert.equal(await seed(), "seeded");
      assert.equal(await seed(), "already-trusted");
      assert.deepEqual(recorded, [
        { kind: "agent-trust", cli: "claude", path, key, field: "hasTrustDialogAccepted", written: true, prior: prior(trust), ...trust === undefined ? { entryAdded: true } : {} },
        { kind: "agent-trust", cli: "claude", path, key: "", field: "hasCompletedOnboarding", written: true, prior: prior(onboarding) },
      ]);
    } finally {
      await sandbox.cleanup();
    }
  });
}

void test("CAI-3250 case 14: the recorded key is the one written, nothing outside the spawn root is recorded, and a failed record leaves the file unchanged", async () => {
  const sandbox = await makeSandbox();
  try {
    const mainCheckout = join(sandbox.spawnRoot, "repo");
    const worktree = join(sandbox.spawnRoot, "worktrees", "lane");
    const nested = join(mainCheckout, "vendor", "nested");
    await mkdir(join(mainCheckout, ".git", "worktrees", "lane"), { recursive: true });
    await mkdir(join(nested, ".git"), { recursive: true });
    await mkdir(worktree, { recursive: true });
    await writeFile(join(worktree, ".git"), `gitdir: ${join(mainCheckout, ".git", "worktrees", "lane")}\n`);
    const recorded: string[] = [];
    const seed = (workingDirectory: string, record = (item: Recorded) => { recorded.push(item.key); return Promise.resolve(); }) =>
      seedClaudeTrust({ kind: "claude", workingDirectory, spawnRoot: sandbox.spawnRoot, homeDirectory: sandbox.home, record });
    assert.equal(await seed(join(sandbox.home, "outside")), "outside-spawn-root");
    assert.equal(await seed(worktree), "seeded");
    assert.equal(await seed(nested), "seeded");
    assert.deepEqual(recorded, [projectKey(mainCheckout), projectKey(nested)]);
    const before = await readFile(join(sandbox.home, ".claude.json"), "utf8");
    assert.equal(await seed(join(sandbox.spawnRoot, "fresh"), () => Promise.reject(new Error("receipt is read-only"))), "failed");
    assert.equal(await readFile(join(sandbox.home, ".claude.json"), "utf8"), before);
  } finally {
    await sandbox.cleanup();
  }
});

void test("only a Claude state file without the first-start mark reads as never opened", async () => {
  const sandbox = await makeSandbox();
  try {
    const path = join(sandbox.home, ".claude.json");
    assert.equal(await claudeNeverOpened(undefined, sandbox.home), true);
    for (const [contents, neverOpened] of [['{"projects":{}}', true], ['{"hasCompletedOnboarding":true}', false], ["not json", false]] as const) {
      await writeFile(path, contents);
      assert.equal(await claudeNeverOpened(undefined, sandbox.home), neverOpened, contents);
    }
    assert.equal(await claudeNeverOpened(sandbox.spawnRoot, sandbox.home), true, "CLAUDE_CONFIG_DIR picks the file");
    await mkdir(join(sandbox.home, ".claude"), { recursive: true });
    for (const [older, current, neverOpened] of [['{"hasCompletedOnboarding":true}', "{}", false], ["{}", '{"hasCompletedOnboarding":true}', true]] as const) {
      await writeFile(join(sandbox.home, ".claude", ".config.json"), older);
      await writeFile(path, current);
      assert.equal(await claudeNeverOpened(undefined, sandbox.home), neverOpened, "an older .config.json replaces .claude.json");
    }
  } finally {
    await sandbox.cleanup();
  }
});

void test("a folder Cairn may not write still reads as trusted when it already is", async () => {
  const sandbox = await makeSandbox();
  try {
    const workingDirectory = join(sandbox.home, "outside");
    await mkdir(workingDirectory, { recursive: true });
    const statePath = join(sandbox.home, ".claude.json");
    const state = JSON.stringify({ projects: { [projectKey(await resolveTrustKey(workingDirectory))]: { hasTrustDialogAccepted: true } } });
    await writeFile(statePath, state);
    const options = { kind: "claude", workingDirectory, homeDirectory: sandbox.home };
    for (const spawnRoot of [sandbox.spawnRoot, undefined]) {
      assert.equal(await seedClaudeTrust({ ...options, spawnRoot }), "outside-spawn-root");
      assert.equal(await seedClaudeTrust({ ...options, spawnRoot, readTrusted: true }), "already-trusted");
      // Claude would still stop at its bypass screen, which only a write could answer.
      assert.equal(await seedClaudeTrust({ ...options, spawnRoot, readTrusted: true, acceptBypass: true }), "outside-spawn-root");
    }
    assert.equal(await readFile(statePath, "utf8"), state);
  } finally {
    await sandbox.cleanup();
  }
});
