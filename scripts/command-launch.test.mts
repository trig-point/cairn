import assert from "node:assert/strict";
import test from "node:test";

import { resolveCommandLaunch } from "./command-launch.mts";

void test("uses pnpm's JavaScript entry without a shell when available on Windows", () => {
  const packageManagerEntry = String.raw`C:\Tools\pnpm\dist\pnpm.cjs`;
  const argumentsList = ["exec", "eslint", "folder with spaces"];

  assert.deepEqual(
    resolveCommandLaunch("pnpm", argumentsList, "win32", { npm_execpath: packageManagerEntry }),
    {
      command: process.execPath,
      args: [packageManagerEntry, ...argumentsList],
      shell: false,
    },
  );
});

void test("quotes fallback cmd arguments for Windows", () => {
  const argumentsList = ["two words", "left&right", 'embedded"quote', "<in>(out)|^"];

  assert.deepEqual(
    resolveCommandLaunch("pnpm", argumentsList, "win32", {}),
    {
      command: "pnpm.cmd",
      args: ['"two words"', '"left&right"', '"embedded""quote"', '"<in>(out)|^"'],
      shell: true,
    },
  );
});


void test("runs Windows script paths through Node without a shell", () => {
  const scriptPaths = [
    String.raw`C:\repo\scripts\task-ledger.mts`,
    String.raw`C:\repo\scripts\task-ledger.js`,
  ];

  for (const scriptPath of scriptPaths) {
    const argumentsList = ["admit", "value with spaces"];
    assert.deepEqual(
      resolveCommandLaunch(scriptPath, argumentsList, "win32", {}),
      {
        command: process.execPath,
        args: [scriptPath, ...argumentsList],
        shell: false,
      },
    );
  }
});
