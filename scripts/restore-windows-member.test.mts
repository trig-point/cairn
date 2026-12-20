import assert from "node:assert/strict";
import { test } from "node:test";
import { restore, type RestoreIo } from "../ci/restore-windows-member.mts";

const TASK = "replacevol-0123456789abcdef0";
const validEnv = {
  CAIRN_AWS_WINDOWS_MEMBER_INSTANCE_ID: "i-04b76dc380bed3bac", CAIRN_AWS_WINDOWS_MEMBER_SNAPSHOT_ID: "snap-0f83dbe576198f48b",
  GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "2", GITHUB_OUTPUT: "output", GITHUB_STEP_SUMMARY: "summary",
  AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "secret", AWS_SESSION_TOKEN: "token",
};

type Describe = string | Error | Readonly<{ state: string; takes: number }>;

/** Answers each describe with the next scripted state; an Error entry fails that describe, and a `takes` entry advances the clock first. */
function fakeAws(states: readonly Describe[], env: NodeJS.ProcessEnv = validEnv) {
  let clock = 0;
  const calls: string[] = [];
  const written = new Map<string, string>();
  const io: RestoreIo = {
    env,
    ec2: (command, ...args) => {
      calls.push(command);
      if (command === "create-replace-root-volume-task") {
        assert.ok(args.includes("cairn-member-42-2"));
        return Promise.resolve(TASK);
      }
      assert.ok(written.get("summary")?.includes(TASK), "the task ID is in the summary before polling");
      const next = states[calls.length - 2] ?? "pending";
      if (next instanceof Error) return Promise.reject(next);
      if (typeof next === "string") return Promise.resolve(next);
      clock += next.takes;
      return Promise.resolve(next.state);
    },
    appendFile: (path, text) => { written.set(path, (written.get(path) ?? "") + text); return Promise.resolve(); },
    now: () => clock,
    sleep: (milliseconds) => { clock += milliseconds; return Promise.resolve(); },
    log: () => {},
  };
  return { io, calls, files: { get output() { return written.get("output"); }, get summary() { return written.get("summary"); } } };
}

void test("restore writes this attempt's receipt only when the replacement succeeds", async () => {
  const success = fakeAws(["pending", "in-progress", "succeeded"]);
  await restore(success.io);
  assert.equal(success.files.output, "attempt=2\n");
  assert.match(success.files.summary ?? "", /snapshot restored \(replacevol-/u);

  const cases: readonly [string, readonly (string | Error)[], RegExp][] = [
    ["failed", ["in-progress", "failed"], /did not succeed \(failed\)/u],
    ["failed-detached", ["failing", "failed-detached"], /did not succeed \(failed-detached\)/u],
    ["failed-detached after failing-detached", ["failing-detached", "failed-detached"], /did not succeed \(failed-detached\)/u],
    ["unknown state", ["bogus"], /did not succeed \(bogus\)/u],
    ["timeout", [], /timed out/u],
    ["describe keeps failing", [new Error("throttled"), new Error("throttled"), new Error("throttled")], /throttled/u],
  ];
  for (const [name, states, error] of cases) {
    const aws = fakeAws(states);
    await assert.rejects(restore(aws.io), error, name);
    assert.equal(aws.files.output, undefined, `${name}: no receipt`);
  }
});

void test("restore retries a describe that fails briefly", async () => {
  const aws = fakeAws([new Error("throttled"), new Error("throttled"), "succeeded"]);
  await restore(aws.io);
  assert.equal(aws.files.output, "attempt=2\n");
});

void test("restore times out instead of retrying or writing a receipt past the deadline", async () => {
  const untilLastPoll = Array.from({ length: 71 }, () => "pending");
  for (const [name, last] of [
    ["describe retries", [new Error("throttled"), new Error("throttled"), "succeeded"]],
    ["slow final describe", [{ state: "succeeded", takes: 20_000 }]],
  ] as const) {
    const aws = fakeAws([...untilLastPoll, ...last]);
    await assert.rejects(restore(aws.io), /timed out/u, name);
    assert.equal(aws.files.output, undefined, `${name}: no receipt`);
  }
});

void test("restore refuses missing or malformed settings before calling AWS", async () => {
  for (const [name, value] of [["CAIRN_AWS_WINDOWS_MEMBER_INSTANCE_ID", "i-123"], ["CAIRN_AWS_WINDOWS_MEMBER_SNAPSHOT_ID", ""], ["GITHUB_RUN_ATTEMPT", "0"], ["AWS_SESSION_TOKEN", undefined]] as const) {
    const aws = fakeAws([], { ...validEnv, [name]: value });
    await assert.rejects(restore(aws.io), new RegExp(`Missing or invalid ${name}`, "u"));
    assert.deepEqual(aws.calls, [], name);
  }
});
