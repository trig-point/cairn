import assert from "node:assert/strict";
import test from "node:test";
import type { AgentCliResolver } from "@cairn/host-service";
import { antigravityRecordMatches, discoverAntigravity } from "../src/install-antigravity.ts";
import type { InstallRecord } from "../src/install-shared-types.ts";

function resolverFor(entries: Readonly<Record<string, { executable?: string; absent?: boolean; detail?: string }>>): AgentCliResolver {
  return command => {
    const entry = entries[command];
    if (entry?.executable !== undefined) {
      return Promise.resolve({ found: true, command, directory: entry.executable.replace(/\/[^/]+$/u, ""), executable: entry.executable });
    }
    const absent = entry?.absent ?? true;
    return Promise.resolve({ found: false, command, ...(absent ? { absent: true as const } : {}), detail: entry?.detail ?? "not found" });
  };
}

void test("discoverAntigravity registers agy alone when agy-launcher is absent on POSIX", async () => {
  const problems: string[] = [];
  const discovered = await discoverAntigravity("darwin", problems, resolverFor({
    agy: { executable: "/opt/antigravity/bin/agy" },
    "agy-launcher": { absent: true },
  }));
  assert.deepEqual(problems, []);
  assert.deepEqual(discovered, { binary: "/opt/antigravity/bin/agy" });

  const linuxProblems: string[] = [];
  const linuxDiscovered = await discoverAntigravity("linux", linuxProblems, resolverFor({
    agy: { executable: "/opt/linux-antigravity/bin/agy" },
    "agy-launcher": { absent: true },
  }));
  assert.deepEqual(linuxProblems, []);
  assert.deepEqual(linuxDiscovered, { binary: "/opt/linux-antigravity/bin/agy" });
});

void test("discoverAntigravity still refuses lookup failures and preserves paired agy-launcher", async () => {
  const pairProblems: string[] = [];
  const paired = await discoverAntigravity("darwin", pairProblems, resolverFor({
    agy: { executable: "/opt/antigravity/bin/agy" },
    "agy-launcher": { executable: "/opt/antigravity/bin/agy-launcher" },
  }));
  assert.deepEqual(pairProblems, []);
  assert.deepEqual(paired, { binary: "/opt/antigravity/bin/agy", launcher: "/opt/antigravity/bin/agy-launcher" });

  const errorProblems: string[] = [];
  const failed = await discoverAntigravity("darwin", errorProblems, resolverFor({
    agy: { executable: "/opt/antigravity/bin/agy" },
    "agy-launcher": { absent: false, detail: "login shell failed" },
  }));
  assert.equal(failed, undefined);
  assert.equal(errorProblems.length, 1);
  assert.match(errorProblems[0]!, /agy-launcher lookup failed/u);
});

void test("a failed agy lookup keeps the recorded paths beside another agent and is a problem without one", async () => {
  const recorded = { binary: "/opt/antigravity/bin/agy" };
  for (const [agentKinds, found, problem] of [[["claude"], recorded, false], [["gemini"], undefined, true]] as const) {
    const problems: string[] = [];
    const printed: string[] = [];
    const paths = await discoverAntigravity("darwin", problems, resolverFor({ agy: { absent: false, detail: "login shell failed" } }),
      { agentKinds, antigravityPaths: recorded }, line => { printed.push(line); });
    assert.deepEqual([paths, problems, printed], [found, problem ? ["Antigravity: agy lookup failed: login shell failed"] : [],
      problem ? [] : ["Gemini left as it was: agy lookup failed: login shell failed"]]);
  }
});

void test("an update that no longer finds agy says so once, and only where Gemini was recorded", async () => {
  for (const [antigravityPaths, said] of [[{ binary: "/opt/antigravity/bin/agy" }, ["Removing Gemini: agy not found."]], [undefined, []]] as const) {
    const problems: string[] = [];
    const printed: string[] = [];
    const print = (line: string) => { printed.push(line); };
    const record = { agentKinds: ["claude" as const], ...(antigravityPaths === undefined ? {} : { antigravityPaths }) };
    const find = () => discoverAntigravity("darwin", problems, resolverFor({ agy: { absent: true, detail: "not installed" } }), record, print);
    assert.deepEqual([await find(), await find(), problems, printed], [null, null, [], said]);
  }
});

void test("antigravityRecordMatches compares binary-only and paired registrations", () => {
  const recordFor = (antigravityPaths: InstallRecord["antigravityPaths"]): InstallRecord => ({
    version: 1, services: {}, pendingRestarts: [], tunnelDigest: null,
    ...(antigravityPaths === undefined ? {} : { antigravityPaths }),
  });
  const serviceFor = (antigravityPaths?: { binary: string; launcher?: string }) => [{
    spec: {
      target: { kind: "launchd" as const, label: "cairn.connector" },
      program: "/opt/node", arguments: [], workingDirectory: "/opt", environment: {},
      agentCommands: [], run: { kind: "always" as const }, ...(antigravityPaths === undefined ? {} : { antigravityPaths }),
    },
  }];
  assert.equal(antigravityRecordMatches(recordFor({ binary: "/opt/agy" }), serviceFor({ binary: "/opt/agy" })), true);
  assert.equal(antigravityRecordMatches(recordFor({ binary: "/opt/agy" }), serviceFor({ binary: "/opt/agy", launcher: "/opt/agy-launcher" })), false);
  assert.equal(antigravityRecordMatches(recordFor({ binary: "/opt/agy", launcher: "/opt/agy-launcher" }), serviceFor({ binary: "/opt/agy" })), false);
});
