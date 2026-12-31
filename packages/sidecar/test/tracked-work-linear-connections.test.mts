import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { LinearVaultRows } from "@cairn/contract";
import { CredentialVaultError, type CredentialVault } from "../src/credential-vault.ts";
import { reconcileLinearConnections, settingsPolling, vaultKeySource } from "../src/tracked-work-linear-connections.ts";
import { LinearQuota } from "../src/tracked-work-linear-quota.ts";

const row = (name: string, workspace: string, key = `lin_api_${name}`) => ({ name, workspace, organizationId: randomUUID(), key, generation: randomUUID(), checkedAt: "2026-12-11T12:00:00.000Z" });
const vaultOf = (read: () => Promise<string | undefined>): CredentialVault => ({ label: "Linear", read, takeWriteLock: () => Promise.resolve(undefined), write: () => Promise.resolve() });
const holding = (rows: LinearVaultRows) => vaultOf(() => Promise.resolve(JSON.stringify(rows)));
const configConnection = (workspace?: string) => ({ tokenPath: "/absent/linear.key", reviewStates: { team: ["state"] }, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900, ...workspace === undefined ? {} : { workspace } });

void test("config wins a name or workspace held by both sources, and Settings rows run hourly with no review states", () => {
  const rows = [row("settings", "settings-ws"), row("config-work", "other-ws"), row("shadow", "config-ws")];
  const { snapshot, diagnostics } = reconcileLinearConnections({
    config: { "config-work": configConnection("config-ws"), unnamed: configConnection() },
    settings: { vault: holding(rows), rows },
    quota: new LinearQuota(() => new Date()),
  });
  assert.deepEqual(snapshot.connections, [{ connectionId: "config-work", workspace: "config-ws" }, { connectionId: "unnamed" }, { connectionId: "settings", workspace: "settings-ws" }]);
  assert.deepEqual(diagnostics, [
    "Set sidecar.linear.connections.unnamed.workspace to choose between it and Linear connections from Settings.",
    "Linear connection config-work from Settings is also in the host config, which is used instead.",
    "Linear connection shadow from Settings is also in the host config, which is used instead.",
  ]);
  assert.deepEqual(snapshot.registry.connections().map(([name, driver]) => [name, driver.refreshIntervalMs]), [["config-work", 900_000], ["unnamed", 900_000], ["settings", 3_600_000]]);
  assert.deepEqual(snapshot.policies.get("settings"), { derive: { refreshIntervalMs: { project: 3_600_000, membership: 3_600_000 }, reviewStates: new Map() }, staleAfterMs: 4_500_000 });
  assert.deepEqual(snapshot.policies.get("config-work")?.derive.reviewStates, new Map([["team", new Set(["state"])]]));
  const configOnly = reconcileLinearConnections({ config: { unnamed: configConnection() }, settings: undefined, quota: new LinearQuota(() => new Date()) });
  assert.deepEqual([configOnly.snapshot.connections, configOnly.diagnostics], [[{ connectionId: "unnamed" }], []]);
});

void test("Settings polling keeps the GitHub budget tied to explicit config on local hosts", () => {
  const config = { configured: configConnection() };
  assert.deepEqual(settingsPolling(true, config), { settingsRefreshIntervalSeconds: 300, githubBudgetFloorMs: 900_000 });
  assert.deepEqual(settingsPolling(false, config), { settingsRefreshIntervalSeconds: 3600, githubBudgetFloorMs: 0 });
});

void test("a Settings key is read from the vault on every read, and a vault that does not answer is a retryable failure apart from an unreadable key", async () => {
  let answer: () => Promise<string | undefined> = () => Promise.resolve(JSON.stringify([row("settings", "settings-ws", "lin_api_first")]));
  const source = vaultKeySource(vaultOf(() => answer()), "settings");
  assert.deepEqual(await source(), { kind: "key", key: "lin_api_first" });
  answer = () => Promise.resolve(JSON.stringify([row("settings", "settings-ws", "lin_api_second")]));
  assert.deepEqual(await source(), { kind: "key", key: "lin_api_second" });
  const unavailable = { kind: "failed", reason: "credential-store-unavailable" };
  const unreadable = { kind: "failed", reason: "credential-unreadable" };
  const cases = [
    [() => Promise.reject(new CredentialVaultError("unavailable", "Linear Keychain store unavailable")), unavailable],
    [() => Promise.reject(new Error("spawn powershell ETIMEDOUT")), unavailable],
    [() => Promise.resolve("not json"), unreadable],
    [() => Promise.resolve(undefined), unreadable],
    [() => Promise.resolve(JSON.stringify([row("other", "other-ws")])), unreadable],
  ] as const;
  for (const [read, expected] of cases) {
    answer = read;
    assert.deepEqual(await source(), expected);
  }
});
