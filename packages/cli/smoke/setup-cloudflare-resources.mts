#!/usr/bin/env node
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SETUP_CLOUDFLARE_TUNNEL_SUFFIX } from "@cairn/contract/config";
import { emitHelperRun } from "../src/command-telemetry.ts";
import { createCloudflareClient, readCloudflareToken, record } from "../src/setup/cloudflare-client.ts";
import { checkCloudflareAccount, checkCloudflareZone, checkCloudflareOrganization, checkCloudflareIdentityProvider } from "../src/setup/cloudflare-account.ts";
import { createCloudflareDns, checkCloudflareDns, createCloudflareAccess, checkCloudflareAccess, type CloudflareResources } from "../src/setup/cloudflare-resources.ts";

async function capture(client: ReturnType<typeof createCloudflareClient>, path: string, keys: readonly string[]): Promise<void> {
  const { result } = await client.request(path);
  if (!record(result)) throw new Error("Fixture readback is malformed.");
  const fields = Object.fromEntries(keys.filter((key) => key in result).map((key) => [key, result[key]]));
  process.stdout.write(`${JSON.stringify({ step: "recorded-response", path, fields })}\n`);
}

async function matchesTestTunnel(client: ReturnType<typeof createCloudflareClient>, path: string, id: string, accountId: string, secret: Buffer): Promise<boolean> {
  const { result } = await client.request(`${path}/${id}/token`);
  if (typeof result !== "string" || result.length > 16_384) return false;
  const bytes = Buffer.from(result, "base64");
  try {
    const token: unknown = JSON.parse(bytes.toString("utf8"));
    if (!record(token) || token.a !== accountId || token.t !== id || typeof token.s !== "string") return false;
    const actual = Buffer.from(token.s, "base64");
    try { return actual.length === secret.length && timingSafeEqual(actual, secret); }
    finally { actual.fill(0); }
  } finally { bytes.fill(0); }
}
async function createTestTunnel(client: ReturnType<typeof createCloudflareClient>, path: string, name: string, accountId: string, secret: Buffer): Promise<string> {
  let createdId: string | undefined;
  try {
    const created = await client.request(path, { method: "POST", body: { name, tunnel_secret: secret.toString("base64"), config_src: "local" } });
    if (record(created.result) && typeof created.result.id === "string") createdId = created.result.id;
  } catch { process.stdout.write(`${JSON.stringify({ step: "tunnel-create", state: "unknown" })}\n`); }
  const tunnels = await client.list(`${path}?name=${name}&is_deleted=false`);
  if (tunnels.length !== 1 || !record(tunnels[0]) || tunnels[0].name !== name || typeof tunnels[0].id !== "string") throw new Error("Test tunnel creation unresolved.");
  if (createdId !== undefined && createdId !== tunnels[0].id) throw new Error("Test tunnel identity mismatch.");
  if (!await matchesTestTunnel(client, path, tunnels[0].id, accountId, secret)) throw new Error("Test tunnel ownership differs.");
  return tunnels[0].id;
}

async function main(): Promise<void> {
  let exitCode = 1;
  const [tokenFile, zoneName, allowedEmail, extra] = process.argv.slice(2);
  if (!tokenFile || !zoneName || !allowedEmail || extra !== undefined) throw new Error("Supply the token file, test zone and email.");
  const token = await readCloudflareToken(tokenFile);
  const transport = createCloudflareClient(token);
  const confirmed = new Map<string, Set<string>>();
  const client = { ...transport, async request(path: string, options: Parameters<typeof transport.request>[1] = {}) {
    const response = await transport.request(path, options);
    if (options.method === "POST" && record(response.result) && typeof response.result.id === "string") {
      const ids = confirmed.get(path) ?? new Set<string>();
      ids.add(response.result.id); confirmed.set(path, ids);
    }
    return response;
  } };
  token.fill(0);
  const hostNode = `setup-test-${randomUUID().slice(0, 8)}`;
  const tunnelName = `cairn-${hostNode}`;
  const tunnelSecret = randomBytes(32);
  const tunnelPath = (accountId: string) => `/accounts/${accountId}/cfd_tunnel`;
  let values: CloudflareResources | undefined;
  let accountId: string | undefined;
  let tunnelId: string | undefined;
  let attemptedTunnel = false;
  const dnsIds: string[] = [];
  let applicationId: string | undefined;
  const attemptedDns: string[] = [];
  let attemptedAccess = false;
  const print = (value: unknown) => { process.stdout.write(`${JSON.stringify(value)}\n`); };
  try {
    const account = await checkCloudflareAccount(client);
    if (account.state !== "done-and-ours") throw new Error("Account unavailable.");
    accountId = account.value.id;
    const zone = await checkCloudflareZone(client, accountId, zoneName);
    const organization = await checkCloudflareOrganization(client, accountId);
    const provider = await checkCloudflareIdentityProvider(client, accountId);
    if (zone.state !== "done-and-ours" || organization.state !== "done-and-ours" || provider.state !== "done-and-ours") throw new Error("Readiness unavailable.");
    const existing = await client.list(`${tunnelPath(accountId)}?name=${tunnelName}&is_deleted=false`);
    if (existing.length !== 0) throw new Error("Test tunnel name already exists.");
    attemptedTunnel = true;
    tunnelId = await createTestTunnel(client, tunnelPath(accountId), tunnelName, accountId, tunnelSecret);
    values = { client, accountId, zoneId: zone.value.id, zoneName, identityProviderId: provider.value.id, teamDomain: organization.value.auth_domain,
      tunnelId, credentialsPath: "/unused", hostNode, browserHostname: `${hostNode}.${zoneName}`, uplinkHostname: `${hostNode}-uplink.${zoneName}`, allowedEmail };
    print({ step: "before", tunnelId, hostnames: [values.browserHostname, values.uplinkHostname] });
    for (const hostname of [values.browserHostname, values.uplinkHostname]) {
      const before = await checkCloudflareDns(values, hostname);
      if (before.state !== "absent") throw new Error("Test hostname is not absent.");
      attemptedDns.push(hostname);
      const created = await createCloudflareDns(values, hostname);
      if (created.state !== "done-and-ours") throw new Error("Test DNS creation unresolved.");
      dnsIds.push(created.value.recordId);
      print({ step: "dns-created", hostname, ...created });
      await capture(client, `/zones/${values.zoneId}/dns_records/${created.value.recordId}`, ["id", "type", "name", "content", "proxied", "comment"]);
      const adopted = await createCloudflareDns(values, hostname);
      if (adopted.state !== "done-and-ours") throw new Error("Test DNS adoption failed.");
      print({ step: "dns-adopted", hostname, ...adopted });
    }
    if ((await checkCloudflareAccess(values)).state !== "absent") throw new Error("Test Access application is not absent.");
    attemptedAccess = true;
    const created = await createCloudflareAccess(values);
    if (created.state !== "done-and-ours") throw new Error("Test Access creation unresolved.");
    applicationId = created.value.applicationId;
    print({ step: "access-created", ...created });
    await capture(client, `/accounts/${accountId}/access/apps/${applicationId}`, ["id", "name", "type", "domain", "aud", "allowed_idps", "destinations", "self_hosted_domains"]);
    const policies = await client.list(`/accounts/${accountId}/access/apps/${applicationId}/policies`);
    if (policies.length !== 1 || !record(policies[0]) || typeof policies[0].id !== "string") throw new Error("Policy fixture is malformed.");
    await capture(client, `/accounts/${accountId}/access/apps/${applicationId}/policies/${policies[0].id}`, ["id", "name", "decision", "include", "exclude", "require"]);
    print({ step: "recorded-readiness", zone: zone.value, organization: organization.value });
    const adopted = await createCloudflareAccess(values);
    if (adopted.state !== "done-and-ours") throw new Error("Test Access adoption failed.");
    print({ step: "access-adopted", ...adopted });
    exitCode = 0;
  } finally {
    const cleanup = async (step: string, action: () => Promise<void>) => {
      try { await action(); }
      catch { exitCode = 1; print({ step, state: "unknown", tunnelId, applicationId, dnsIds }); }
    };
    await cleanup("cleanup-resources", async () => {
      if (values !== undefined) {
        const input = values;
        await cleanup("cleanup-access", async () => {
          const appPath = `/accounts/${input.accountId}/access/apps`;
          const confirmedApps = confirmed.get(appPath);
          if (applicationId === undefined && confirmedApps?.size === 1) applicationId = [...confirmedApps][0];
          if (attemptedAccess) {
            const apps = await client.list(appPath);
            const matching = apps.filter((app) => record(app) && (app.id === applicationId || app.name === `Cairn (${input.browserHostname})` && app.domain === input.browserHostname));
            if (matching.length === 0) return;
            if (matching.length !== 1 || !record(matching[0]) || matching[0].id !== applicationId || !confirmedApps?.has(applicationId!)) throw new Error("Test application ownership unresolved.");
          }
          if (applicationId !== undefined) {
            const policyPath = `/accounts/${input.accountId}/access/apps/${applicationId}/policies`;
            const policies = await client.list(policyPath);
            for (const policy of policies) {
              if (!record(policy) || typeof policy.id !== "string" || policy.name !== `cairn-setup ${hostNode}` || policy.decision !== "allow"
                || JSON.stringify(policy.include) !== JSON.stringify([{ email: { email: allowedEmail } }])
                || !Array.isArray(policy.exclude) || policy.exclude.length !== 0 || !Array.isArray(policy.require) || policy.require.length !== 0) throw new Error("Test policy ownership differs.");
              await client.request(`${policyPath}/${policy.id}`, { method: "DELETE" });
              const remaining = await client.list(policyPath);
              if (remaining.some((entry) => !record(entry) || entry.id === policy.id)) throw new Error("Policy cleanup unresolved.");
              print({ step: "policy-deleted", id: policy.id });
            }
            await client.request(`/accounts/${input.accountId}/access/apps/${applicationId}`, { method: "DELETE" });
            const remaining = await client.list(`/accounts/${input.accountId}/access/apps`);
            if (remaining.some((app) => !record(app) || app.id === applicationId)) throw new Error("Access cleanup unresolved.");
            print({ step: "access-deleted", applicationId });
          }
        });
        for (const hostname of attemptedDns) await cleanup("cleanup-dns", async () => {
          const records = await client.list(`/zones/${input.zoneId}/dns_records?name=${encodeURIComponent(hostname)}`);
          if (!records.every((entry) => record(entry) && entry.name === hostname && typeof entry.id === "string")) throw new Error("DNS ownership unresolved.");
          for (const entry of records) {
            if (!record(entry) || typeof entry.id !== "string" || !confirmed.get(`/zones/${input.zoneId}/dns_records`)?.has(entry.id)
              || entry.comment !== `cairn-setup ${hostNode}` || entry.type !== "CNAME" || entry.content !== `${input.tunnelId}${SETUP_CLOUDFLARE_TUNNEL_SUFFIX}` || entry.proxied !== true) throw new Error("DNS ownership differs.");
            const id = entry.id;
            await client.request(`/zones/${input.zoneId}/dns_records/${id}`, { method: "DELETE" });
            const remaining = await client.list(`/zones/${input.zoneId}/dns_records?name=${encodeURIComponent(hostname)}`);
            if (remaining.some((recording) => !record(recording) || recording.id === id)) throw new Error("DNS cleanup unresolved.");
            print({ step: "dns-deleted", id });
          }
        });
      }
    });
    await cleanup("cleanup-tunnel", async () => {
      if (tunnelId === undefined && attemptedTunnel && accountId !== undefined) {
        const tunnels = await client.list(`${tunnelPath(accountId)}?name=${tunnelName}&is_deleted=false`);
        if (tunnels.length > 1 || tunnels.length === 1 && (!record(tunnels[0]) || tunnels[0].name !== tunnelName || typeof tunnels[0].id !== "string")) throw new Error("Test tunnel ownership unresolved.");
        if (tunnels.length === 1 && record(tunnels[0]) && tunnels[0].name === tunnelName && typeof tunnels[0].id === "string") tunnelId = tunnels[0].id;
      }
      if (tunnelId !== undefined && accountId !== undefined) {
        if (!await matchesTestTunnel(client, tunnelPath(accountId), tunnelId, accountId, tunnelSecret)) throw new Error("Test tunnel ownership unresolved.");
        await client.request(`${tunnelPath(accountId)}/${tunnelId}`, { method: "DELETE" });
        const remaining = await client.list(`${tunnelPath(accountId)}?name=${tunnelName}&is_deleted=false`);
        if (remaining.length !== 0) throw new Error("Tunnel cleanup unresolved.");
        print({ step: "tunnel-deleted", tunnelId });
      }
    });
    client.dispose();
    tunnelSecret.fill(0);
    process.exitCode = exitCode;
  }
}
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const started = process.hrtime.bigint();
  try { await main(); } catch { process.stderr.write("Cloudflare resource probe failed.\n"); process.exitCode = 1; }
  finally { await emitHelperRun("setup-cloudflare-resources.mts", started, typeof process.exitCode === "number" ? process.exitCode : 0, process.env); }
}
