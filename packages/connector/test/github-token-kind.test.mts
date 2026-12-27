import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { GITHUB_FINE_GRAINED_TOKEN_PREFIX, resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import type { GitHubTokenResult } from "@cairn/contract/fleet";
import { readGitHubTokenKind } from "../src/github-token-kind.ts";
import { deriveLaneStartKey } from "../src/local-socket.ts";
import { startSpawnRelayListener } from "../src/spawn-relay.ts";
import { makePrivateFixtureDirectory, profileScratchParent, setFixturePrivacy } from "./support/native-private-fixture.mts";

void test("the connector's answer comes back as its kind alone, never the token", {
  skip: process.platform === "win32" && "The relay and each key read start their own PowerShell on Windows; the non-Windows jobs run this case",
}, async context => {
  const root = await makePrivateFixtureDirectory("cai-gh-kind-", profileScratchParent());
  context.after(() => rm(root, { recursive: true, force: true }));
  const secret = "machine-fixture-secret";
  const credentialPath = join(root, "key.json");
  await writeFile(credentialPath, JSON.stringify({ nodeId: "member", secret }), { mode: 0o600 });
  await setFixturePrivacy(credentialPath, "file", true);
  const fixtureToken = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "fixture_".repeat(5);
  const replies: GitHubTokenResult[] = [{ kind: "available", token: fixtureToken }, { kind: "missing" }];
  const relay = await startSpawnRelayListener({ socketPath: resolveSpawnRelaySocketPath(root), key: deriveLaneStartKey(secret), privateWindowsPipe: {},
    relay: () => Promise.reject(new Error("Unexpected spawn")), readGitHubToken: () => Promise.resolve(replies.shift()!),
  });
  context.after(() => relay.close());
  assert.equal(await readGitHubTokenKind(root, credentialPath, "owner"), "available");
  assert.equal(await readGitHubTokenKind(root, credentialPath, "owner"), "missing");
});
