import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claudeRegistrationDrift, staleRegisteredServer } from "../src/corpus-registration-release.ts";
import type { RegistrationRecord } from "../src/mcp-registration-record.ts";

const SESSION_WORDS = ["HERDR_PANE_ID", "CLAUDE_JOB_DIR", "CAIRN_AGENT_KIND"].map((name) => `${name}=\${${name}:-}`);
const launching = (serverPath: string, session: readonly string[] = SESSION_WORDS) => ({ registration: { command: "/usr/bin/env", args: ["-i", ...session, "--isolated", "/node", serverPath], env: {} } });
const record = (owned?: string, proposed?: string) => ({
  version: 1, ...(owned === undefined ? {} : { owned: launching(owned) }),
  ...(proposed === undefined ? {} : { pending: { id: "pending", stage: "prepared", proposed: launching(proposed), adopt: false } }),
}) as unknown as RegistrationRecord;

void test("a registration is stale when its owned or pending server is not the configured one", () => {
  assert.equal(staleRegisteredServer(record("/new/server.mjs"), "/new/server.mjs"), undefined);
  assert.equal(staleRegisteredServer(record("/old/server.mjs"), "/new/server.mjs"), "/old/server.mjs");
  assert.equal(staleRegisteredServer(record("/new/server.mjs", "/old/server.mjs"), "/new/server.mjs"), "/old/server.mjs");
  assert.equal(staleRegisteredServer(record(undefined, "/new/server.mjs"), "/new/server.mjs"), undefined);
  assert.equal(staleRegisteredServer(record("/old/server.mjs"), undefined), "/old/server.mjs");
});

void test("install reads no drift without a record, names the stale server, and treats a record without one of the session's variables or an unreadable one as drift", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-registration-release-"));
  try {
    const configPath = join(root, "config.json");
    await writeFile(configPath, JSON.stringify({ connector: { corpusMcpHost: { serverPath: "/new/server.mjs" } } }));
    const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
    const drift = (read: (path: string) => Promise<RegistrationRecord | undefined>) => claudeRegistrationDrift(environment, "node", configPath, read);
    assert.equal(await drift(() => Promise.resolve(undefined)), undefined);
    assert.equal(await drift(() => Promise.resolve(record("/new/server.mjs"))), undefined);
    assert.equal(await drift(() => Promise.resolve(record("/old/server.mjs"))), "Claude corpus registration names /old/server.mjs");
    for (const missing of SESSION_WORDS) {
      const without = { version: 1, owned: launching("/new/server.mjs", SESSION_WORDS.filter((word) => word !== missing)) } as unknown as RegistrationRecord;
      assert.equal(await drift(() => Promise.resolve(without)), `Claude corpus registration does not pass on ${missing.split("=")[0]}`);
    }
    assert.equal(await drift(() => Promise.reject(new Error("unsafe"))), "Claude corpus registration is unreadable");
    assert.equal(await claudeRegistrationDrift(environment, "node", configPath), undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});
