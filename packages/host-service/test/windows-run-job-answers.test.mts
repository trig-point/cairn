/*
 * CAI-2142: the run-job scripts' real answers, captured on the Windows host (PowerShell 5.1) by the lane's
 * capture script, read back through readRunJobAnswer. Each expected reading is written by hand from
 * what that capture did, never derived from the reader.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readRunJobAnswer, type RunJobScript } from "../src/windows-run-job.ts";

const FIXTURES = join(import.meta.dirname, "fixtures", "windows-run-job");

type Expected = Readonly<{ kind: RunJobScript; reading: string }>;
const expected: Readonly<Record<string, Expected>> = {
  "create-created": { kind: "create", reading: "created" },
  "create-exists": { kind: "create", reading: "failed create: already exists" },
  "count-counted": { kind: "count", reading: "counted 0" },
  "terminate-empty": { kind: "terminate", reading: "empty" },
  "count-missing": { kind: "count", reading: "failed count: does not exist" },
  "terminate-missing": { kind: "terminate", reading: "failed terminate: does not exist" },
};

function recorded(name: string): { exitCode: number; stdout: string; stderr: string } {
  const { exitCode, stdout, stderr } = JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as { exitCode: number; stdout: string; stderr: string };
  return { exitCode, stdout, stderr };
}

for (const [name, { kind, reading }] of Object.entries(expected)) {
  void test(`the recorded ${name} answer reads as ${reading}`, () => {
    const answer = readRunJobAnswer(kind, recorded(name));
    if (answer.kind === "failed") {
      const [, step = "", phrase = ""] = /^failed (\w+): (.*)$/u.exec(reading) ?? [];
      assert.equal(answer.failure.step, step);
      assert.match(answer.failure.message, new RegExp(`^job Global\\\\cairn-backup-run-[0-9a-f]{32} ${phrase}$`, "u"), "the failure names the run's job");
      return;
    }
    assert.equal(answer.kind === "counted" ? `counted ${String(answer.active)}` : answer.kind, reading);
  });
}
