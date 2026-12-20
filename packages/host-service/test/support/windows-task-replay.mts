import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { ToolRun } from "../../src/index.ts";

// Every fixture is a real PowerShell answer captured on a real Windows machine; each file's capturedFrom names
// the run. Tests that need an answer Task Scheduler did not give edit one field of a real capture.
export type Capture = Readonly<{ capturedFrom: string; operation: string; exitCode: number; stdout: string; stderr: string }>;

export function capture(name: string): Capture {
  return JSON.parse(readFileSync(new URL(`../fixtures/windows-task/${name}.json`, import.meta.url), "utf8")) as Capture;
}

export const RESULT_MARKER = "cairn-task-result:";

export const reply = (answer: Record<string, unknown>): ToolRun => ({ exitCode: 0, stdout: `${RESULT_MARKER}${JSON.stringify(answer)}\r\n`, stderr: "" });

export function answerOf(recorded: Capture): Record<string, unknown> {
  const line = recorded.stdout.split(/\r?\n/u).find((candidate) => candidate.startsWith(RESULT_MARKER));
  assert.ok(line !== undefined, `${recorded.capturedFrom} carries a result line`);
  return JSON.parse(line.slice(RESULT_MARKER.length)) as Record<string, unknown>;
}

export function withAnswer(recorded: Capture, edit: (answer: Record<string, unknown>) => void): Capture {
  const answer = answerOf(recorded);
  edit(answer);
  return { ...recorded, stdout: `${RESULT_MARKER}${JSON.stringify(answer)}\r\n` };
}

/** A capture answering a different operation from the one recorded. */
export function as(recorded: Capture, operation: string): Capture {
  return { ...recorded, operation };
}

/** An answer written by the test for an operation no capture covers (a host check, a task listing). */
export function said(operation: string, answer: Record<string, unknown>, exitCode = 0): Capture {
  return { capturedFrom: "written by the test", operation, exitCode, stdout: `${RESULT_MARKER}${JSON.stringify(answer)}\r\n`, stderr: "" };
}

export type Call = Readonly<{ executable: string; operation: string; script: string; length: number }>;

/** Answers each call with the next capture recorded for that call's operation, keeping every script. */
export function replay(...answers: Capture[]) {
  const calls: Call[] = [];
  const queues = new Map<string, Capture[]>();
  for (const answer of answers) queues.set(answer.operation, [...(queues.get(answer.operation) ?? []), answer]);
  const runTool = (executable: string, argumentList: readonly string[]): Promise<ToolRun> => {
    const encoded = argumentList.at(-1) ?? "";
    const script = readFileSync(encoded, "utf8").replace(/^\uFEFF/u, "");
    const operation = /# cairn-operation: (\S+)/u.exec(script)?.[1] ?? "unknown";
    calls.push({ executable, operation, script, length: encoded.length });
    const next = queues.get(operation)?.shift();
    if (next === undefined && operation === "interval-read") return Promise.resolve(reply({ status: "missing", taskPresent: false }));
    assert.ok(next !== undefined, `no capture left for the ${operation} call`);
    return Promise.resolve({ exitCode: next.exitCode, stdout: next.stdout, stderr: next.stderr });
  };
  const remaining = (): number => [...queues.values()].reduce((sum, queue) => sum + queue.length, 0);
  const operations = (): string[] => calls.map((call) => call.operation);
  return { calls, runTool, remaining, operations };
}
