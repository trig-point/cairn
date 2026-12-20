import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createCloudflareClient } from "../src/setup/cloudflare-client.ts";
import { checkCloudflareAccess, checkWebhookAccess, createCloudflareAccess, type CloudflareResources } from "../src/setup/cloudflare-resources.ts";
import { createQueuedCloudflareApiFake, type CloudflareApiFixture } from "./support/setup-cloudflare-api.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

const fixture = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as CloudflareApiFixture;
const timeout = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const success = (result: unknown) => Response.json({ success: true, errors: [], result });
function harness(replies: Response[]) {
  const api = createQueuedCloudflareApiFake("test".repeat(10), replies);
  const client = createCloudflareClient(Buffer.from("test".repeat(10)), api.fetcher);
  const values: CloudflareResources = { client, accountId: fixture.zone.account.id, zoneId: fixture.zone.id, zoneName: fixture.zone.name,
    identityProviderId: fixture.app.allowed_idps[0]!, teamDomain: fixture.organization.auth_domain,
    tunnelId: fixture.dns.content.split(".")[0]!, credentialsPath: "/unused", hostNode: "test-host",
    browserHostname: fixture.dns.name, uplinkHostname: `uplink.${fixture.zone.name}`, allowedEmail: fixture.policy.include[0]!.email.email };
  return { ...api, client, values };
}
const readAccess = (apps: unknown[], policy: unknown = fixture.policy) => [success([fixture.zone]), success(apps), success(fixture.app), success([policy]), success(fixture.organization)];

await test("Access creates ours alongside unrelated application shapes", timeout, async (context) => {
  for (const application of [
    { name: "Launcher", type: "app_launcher" },
    { name: "SaaS", type: "saas" },
    { name: "Private", type: "self_hosted", destinations: [{ type: "private", hostname: `uplink.${fixture.zone.name}` }] },
    { name: "Partial wildcard", type: "self_hosted", domain: `up*.${fixture.zone.name}` },
    { name: "Wildcard", type: "self_hosted", domain: `*.${fixture.zone.name}` },
    { name: "Unreadable", destinations: [{ type: "public" }] },
    { self_hosted_domains: "unreadable", destinations: [null] }, null,
  ]) {
    await context.test(JSON.stringify(application), async () => {
      const api = harness([success([fixture.zone]), success([application]), success(fixture.app), ...readAccess([application, fixture.app])]);
      try {
        assert.equal((await createCloudflareAccess(api.values)).state, "done-and-ours");
        assert.equal(api.calls.filter((call) => call.method === "POST").length, 1);
        assert.equal(api.replies.length, 0);
      } finally { api.client.dispose(); }
    });
  }
});
await test("Access refuses exact hostname matches and same-name applications", timeout, async (context) => {
  const address = `https://UPLINK.${fixture.zone.name.toUpperCase()}:443/path`;
  for (const change of [{ domain: address }, { self_hosted_domains: [address] }, { destinations: [{ type: "public", uri: address }] },
    { name: `Cairn (${fixture.dns.name})` }]) {
    await context.test(JSON.stringify(change), async () => {
      const api = harness([success([fixture.zone]), success([{ ...fixture.app, name: "Other", domain: `other.${fixture.zone.name}`,
        self_hosted_domains: [], destinations: [], ...change }])]);
      try { assert.equal((await createCloudflareAccess(api.values)).state, "conflicting"); assert.ok(api.calls.every((call) => call.method === "GET")); }
      finally { api.client.dispose(); }
    });
  }
});
await test("Access policy email matching is case insensitive", timeout, async () => {
  const api = harness(readAccess([fixture.app], { ...fixture.policy, include: [{ email: { email: fixture.policy.include[0]!.email.email.toUpperCase() } }] }));
  try { assert.equal((await checkCloudflareAccess(api.values)).state, "done-and-ours"); assert.equal(api.replies.length, 0); }
  finally { api.client.dispose(); }
});
// Test contract corrected because: the webhook hostname's Access conflict moved from the browser Access step into setup's webhook route plan.
await test("an Access app covering the webhook hostname by exact name, label wildcard or path refuses, and the browser app's one-policy check is unchanged", timeout, async (context) => {
  const zone = fixture.zone.name;
  const webhookHostname = `webhooks.${zone}`;
  const rows: [string, boolean][] = [[webhookHostname, true], [`*.${zone}`, true], [`w*.${zone}`, true], [`*hooks.${zone}`, true], [`https://WEBHOOKS.${zone.toUpperCase()}/linear`, true],
    [`*.${webhookHostname}`, false], [`a.${webhookHostname}`, false], [zone, false], [["*", "other", "test"].join("."), false], [fixture.dns.name, false]];
  for (const [domain, covered] of rows) {
    await context.test(domain, async () => {
      for (const app of [{ ...fixture.app, domain }, { ...fixture.app, domain: `other.${zone}`, self_hosted_domains: [domain] }, { ...fixture.app, domain: `other.${zone}`, destinations: [{ type: "public", uri: domain }] }]) {
        const api = harness([success([app])]);
        try { assert.equal((await checkWebhookAccess(api.values, webhookHostname)).state, covered ? "conflicting" : "done-and-ours"); assert.ok(api.calls.every((call) => call.method === "GET")); }
        finally { api.client.dispose(); }
      }
    });
  }
  await context.test("browser app beside a wildcard", async () => {
    const api = harness(readAccess([fixture.app, { ...fixture.app, id: "33333333-4444-4555-8666-777777777777", name: "Wildcard", domain: `*.${zone}`, self_hosted_domains: [], destinations: [] }]));
    try { assert.equal((await checkCloudflareAccess({ ...api.values, webhookHostname })).state, "done-and-ours"); assert.equal(api.replies.length, 0); }
    finally { api.client.dispose(); }
  });
});
