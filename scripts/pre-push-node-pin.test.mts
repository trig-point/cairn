import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";

import {
  NODE_PIN_RERUN_VARIABLE,
  decidePinnedNode,
  pinnedNodeCandidates,
  readNodePin,
} from "./pre-push-node-pin.mts";

const modulePath = new URL("./pre-push-node-pin.mts", import.meta.url);
const SPAWN_HANG_CEILING_MILLISECONDS = 60_000;

function withTemporaryDirectory(body: (directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "pre-push-node-pin-"));
  try {
    body(directory);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

void test("Windows pinned Node candidates include absolute Cairn installs and keep NVM_HOME", () => {
  const localAppData = "D:\\cairn-data\\Local";
  const cairnNode = "D:\\cairn-data\\Local\\Cairn\\tools\\node-v22.23.4\\node.exe";
  const nvmHome = "C:\\nvm";
  const nvmNode = "C:\\nvm\\v22.23.4\\node.exe";
  const fixtures = [
    { environment: { LOCALAPPDATA: localAppData }, expected: [cairnNode] },
    { environment: { LocalAppData: localAppData, NVM_HOME: nvmHome }, expected: [nvmNode, cairnNode] },
    { environment: { NVM_HOME: nvmHome }, expected: [nvmNode] },
    { environment: {}, expected: [] },
    { environment: { LOCALAPPDATA: "" }, expected: [] },
    { environment: { LOCALAPPDATA: "relative\\Local" }, expected: [] },
  ];
  for (const { environment, expected } of fixtures) {
    assert.deepEqual(pinnedNodeCandidates("22.23.4", environment, "win32", ""), expected, JSON.stringify(environment));
  }
});

void test("a mismatch with the pinned Node installed reruns under that install", () => {
  const installed = "/fixture-home/.nvm/versions/node/v22.23.4/bin/node";
  const decision = decidePinnedNode({
    pin: "22.23.4",
    runningVersion: "v26.3.0",
    candidates: ["/missing/node", installed],
    isExecutable: (candidate) => candidate === installed,
    alreadyRerun: false,
  });

  assert.deepEqual(decision, { kind: "rerun", nodePath: installed, runningVersion: "26.3.0" });
});

void test("a mismatch without the pinned Node refuses in one line naming both versions", () => {
  const decision = decidePinnedNode({
    pin: "22.23.4",
    runningVersion: "v26.3.0",
    candidates: ["/missing/node"],
    isExecutable: () => false,
    alreadyRerun: false,
  });

  assert.equal(decision.kind, "refuse");
  if (decision.kind !== "refuse") return;
  assert.doesNotMatch(decision.message, /\n/u);
  assert.match(decision.message, /^pre-push: /u);
  assert.match(decision.message, /22\.23\.4/u);
  assert.match(decision.message, /26\.3\.0/u);
});




void test("the pin reads from .nvmrc and rejects a missing or malformed file", () => {
  withTemporaryDirectory((directory) => {
    assert.equal(readNodePin(directory), undefined);
    writeFileSync(join(directory, ".nvmrc"), "v22.23.3\n");
    assert.equal(readNodePin(directory), "22.23.3");
    writeFileSync(join(directory, ".nvmrc"), "lts/*\n");
    assert.equal(readNodePin(directory), undefined);
    writeFileSync(join(directory, ".nvmrc"), "");
    assert.equal(readNodePin(directory), undefined);
  });
});

void test("the rerun forwards arguments, stdin, the exit code and the pinned bin directory on PATH", () => {
  withTemporaryDirectory((directory) => {
    const recordPath = join(directory, "record.json");
    const hookPath = join(directory, "hook.mts");
    writeFileSync(
      hookPath,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({`,
        "  argv: process.argv.slice(2),",
        '  stdin: readFileSync(0, "utf8"),',
        `  marker: process.env[${JSON.stringify(NODE_PIN_RERUN_VARIABLE)}],`,
        "  path: process.env.PATH,",
        "}));",
        "process.exitCode = 7;",
      ].join("\n"),
    );
    const harnessPath = join(directory, "harness.mts");
    writeFileSync(
      harnessPath,
      [
        `import { rerunUnderPinnedNode } from ${JSON.stringify(modulePath.href)};`,
        "process.exitCode = rerunUnderPinnedNode({",
        `  nodePath: ${JSON.stringify(process.execPath)},`,
        `  scriptPath: ${JSON.stringify(hookPath)},`,
        '  argumentsList: ["origin", "git@example.invalid:repo.git"],',
        "  environment: process.env,",
        "});",
      ].join("\n"),
    );

    const run = spawnSync(process.execPath, [harnessPath], {
      input: "refs/heads/feature abc refs/heads/feature def\n",
      encoding: "utf8",
      env: { ...process.env, PATH: "/usr/bin" },
      timeout: SPAWN_HANG_CEILING_MILLISECONDS,
      windowsHide: true,
    });

    assert.equal(run.status, 7, run.stderr);
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(record["argv"], ["origin", "git@example.invalid:repo.git"]);
    assert.equal(record["stdin"], "refs/heads/feature abc refs/heads/feature def\n");
    assert.equal(record["marker"], "1");
    assert.equal(record["path"], `${dirname(process.execPath)}${delimiter}/usr/bin`);
  });
});
