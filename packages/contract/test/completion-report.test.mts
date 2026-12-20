import assert from "node:assert/strict";
import test from "node:test";
import { laneSenderSuffix, readCompletionReport, type CompletionReport } from "../src/fleet.ts";

const sha = "0123456789abcdef0123456789abcdef01234567";
const url = "https://github.com/trig-point/cairn/pull/2918";
const sent = (text: string): string => `loj-5922 to lanes-orch-jet-2: ${text} [send 72834af1]${laneSenderSuffix("m1")}`;

void test("the exact DONE line is a completion, with a PR url or with none", () => {
  const withUrl: CompletionReport = { sha, pullRequestUrl: url };
  const withNone: CompletionReport = { sha, pullRequestUrl: undefined };
  assert.deepEqual(readCompletionReport(sent(`DONE ${sha} ${url}`)), withUrl);
  assert.deepEqual(readCompletionReport(sent(`DONE ${sha} none`)), withNone);
});

void test("every line other than the exact DONE line is refused", () => {
  const refused = [
    `DONE ${sha} ${url} merged`,
    `DONE ${sha} none failed tests`,
    `DONE ${sha} failed ${url}`,
    `DONE ${sha}`,
    `DONE ${sha} `,
    `DONE ${sha.slice(0, 7)} ${url}`,
    `DONE ${sha}0 ${url}`,
    `DONE ${sha.toUpperCase()} ${url}`,
    `DONE  ${sha} ${url}`,
    ` DONE ${sha} ${url}`,
    `done ${sha} ${url}`,
    `DONE: ${sha} ${url}`,
    `DONE ${sha} NONE`,
    `DONE ${sha} https://github.com/trig-point/cairn/pull/`,
    `DONE ${sha} https://github.com/trig-point/cairn/issues/2918`,
    `DONE ${sha} http://github.com/trig-point/cairn/pull/2918`,
    `DONE ${sha} ${url}\r`,
    `BLOCKED ${sha} waiting on CAI-5925`,
    `UNVERIFIABLE ${sha} gates could not run`,
    `Should I mark DONE ${sha} ${url}?`,
    `# loj-5922 report: CAI-5922\nDONE ${sha} ${url}`,
    `\nDONE ${sha} ${url}`,
    "",
  ];
  assert.deepEqual(refused.map(line => [line, readCompletionReport(sent(line))]), refused.map(line => [line, undefined]));
});

void test("the sender prefix and the send and from suffixes are stripped, each one optional", () => {
  const line = `DONE ${sha} ${url}`;
  const delivered = [
    line,
    `loj-5922 to lanes-orch-jet-2: ${line}`,
    `${line} [send 72834af1]`,
    `${line} [from m1]`,
    `loj-5922 to lanes-orch-jet-2: ${line} [send 72834af1] [from m1]`,
  ];
  assert.deepEqual(delivered.map(text => readCompletionReport(text)), delivered.map(() => ({ sha, pullRequestUrl: url })));
  const wrongOrder = `${line} [from m1] [send 72834af1]`;
  assert.equal(readCompletionReport(wrongOrder), undefined);
  assert.equal(readCompletionReport(`loj-5922 to lanes-orch-jet-2: loj-5922 to lanes-orch-jet-2: ${line}`), undefined);
});

void test("in a report of many lines the suffixes trail the last line and only the first line is read", () => {
  assert.deepEqual(readCompletionReport(sent(`DONE ${sha} ${url}\n# loj-5922 report\nAll gates green.`)), { sha, pullRequestUrl: url });
  assert.equal(readCompletionReport(`loj-5922 to lanes-orch-jet-2: DONE ${sha} ${url} [send 72834af1] [from m1]\n# loj-5922 report`), undefined);
});
