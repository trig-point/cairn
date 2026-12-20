#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import { emitHelperRun } from "../src/command-telemetry.ts";
import { createCloudflareClient, readCloudflareToken, type CloudflareClient, record } from "../src/setup/cloudflare-client.ts";
import { checkCloudflareToken, checkCloudflareAccount, checkCloudflareZone, checkCloudflareOrganization, checkCloudflareIdentityProvider, cloudflareTokenCleanup, type CloudflareCheck } from "../src/setup/cloudflare-account.ts";

export async function probeCloudflareAccount(client: CloudflareClient, zoneName: string, selectedId: string | undefined, print: (line: string) => void): Promise<number> {
  function checked(step: string, result: CloudflareCheck<unknown>): boolean {
    print(JSON.stringify({ step, ...result }));
    return result.state === "done-and-ours";
  }
  if (!checked("token", await checkCloudflareToken(client))) return 1;
  await printTokenScope(client, print);
  const account = await checkCloudflareAccount(client, selectedId);
  if (!checked("account", account) || account.state !== "done-and-ours") return 1;
  if (!checked("zone", await checkCloudflareZone(client, account.value.id, zoneName))) return 1;
  if (!checked("organization", await checkCloudflareOrganization(client, account.value.id))) return 1;
  return checked("identity-provider", await checkCloudflareIdentityProvider(client, account.value.id)) ? 0 : 1;
}

async function printTokenScope(client: CloudflareClient, print: (line: string) => void): Promise<void> {
  try {
    const verified = await client.request("/user/tokens/verify");
    if (!record(verified.result) || typeof verified.result.id !== "string" || !/^[a-f0-9]{32}$/.test(verified.result.id)) throw new Error("scope");
    const details = await client.request(`/user/tokens/${verified.result.id}`);
    if (!record(details.result) || !Array.isArray(details.result.policies) || details.result.policies.length === 0) throw new Error("scope");
    const policies = details.result.policies.map((policy: unknown) => {
      if (!record(policy) || !["allow", "deny"].includes(String(policy.effect)) || !record(policy.resources) || !Array.isArray(policy.permission_groups)) throw new Error("scope");
      return { effect: policy.effect, resources: policy.resources,
        permission_groups: policy.permission_groups.map((permission: unknown) => { if (!record(permission)) throw new Error("scope"); return { id: permission.id, name: permission.name }; }) };
    });
    print(JSON.stringify({ step: "token-resource-scope", policies }));
  } catch { print(JSON.stringify({ step: "token-resource-scope", state: "unknown", reason: "The token detail API did not expose scope." })); }
}

async function main(): Promise<void> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  let client: CloudflareClient | undefined;
  let token: Buffer | undefined;
  let stage = "input";
  try {
    const [file, zoneName, selectedId, extra] = process.argv.slice(2);
    if (!file || !zoneName || extra !== undefined) throw new Error("usage");
    stage = "token-file";
    token = await readCloudflareToken(file);
    client = createCloudflareClient(token);
    token.fill(0);
    stage = "api";
    exitCode = await probeCloudflareAccount(client, zoneName, selectedId, (line) => { process.stdout.write(`${line}\n`); });
  } catch {
    process.stderr.write(`Cloudflare probe could not finish (${stage}).\n`);
  } finally {
    token?.fill(0);
    client?.dispose();
    const cleanup = cloudflareTokenCleanup();
    process.stdout.write(`${cleanup.instruction}\n${cleanup.page}\n`);
    process.exitCode = exitCode;
    await emitHelperRun("setup-cloudflare-account.mts", started, exitCode, process.env);
  }
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
