import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PRODUCT_NAMES } from "@cairn/contract/config-values";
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
    // Written out, so replacing a former name instead of appending one turns this red.
    { name: `Cairn (${fixture.dns.name})` }, { name: `Tidewaiter (${fixture.dns.name})` },
    { name: `Harborwall (${fixture.dns.name})` },
    ...PRODUCT_NAMES.map((product) => ({ name: `${product} (${fixture.dns.name})` }))]) {
    await context.test(JSON.stringify(change), async () => {
      const api = harness([success([fixture.zone]), success([{ ...fixture.app, name: "Other", domain: `other.${fixture.zone.name}`,
        self_hosted_domains: [], destinations: [], ...change }])]);
      try { assert.equal((await createCloudflareAccess(api.values)).state, "conflicting"); assert.ok(api.calls.every((call) => call.method === "GET")); }
      finally { api.client.dispose(); }
    });
  }
});
const bothNames = PRODUCT_NAMES.map((product) => `${product} (${fixture.dns.name})`);
const otherId = "33333333-4444-4555-8666-777777777777";
await test("Access takes over our application under either name without writing", timeout, async (context) => {
  for (const name of bothNames) {
    await context.test(name, async () => {
      const app = { ...fixture.app, name };
      const api = harness([success([fixture.zone]), success([app]), success(app), success([fixture.policy]), success(fixture.organization)]);
      try {
        assert.equal((await createCloudflareAccess(api.values)).state, "done-and-ours");
        assert.ok(api.calls.every((call) => call.method === "GET"));
        const chosen = `/client/v4/accounts/${fixture.zone.account.id}/access/apps/${app.id}`;
        assert.deepEqual(api.calls.slice(2, 4).map((call) => call.path.split("?")[0]), [chosen, `${chosen}/policies`]);
        assert.equal(api.replies.length, 0);
      } finally { api.client.dispose(); }
    });
  }
});
await test("Access runs its settings and policy checks under either name", timeout, async (context) => {
  const otherEmail = { ...fixture.policy, include: [{ email: { email: `other@${fixture.zone.name}` } }] };
  for (const name of bothNames) {
    for (const [change, policy, reason] of [
      [{ allowed_idps: ["f".repeat(32)] }, fixture.policy, "The Access application settings differ."],
      [{}, otherEmail, `The Access policy does not allow ${fixture.policy.include[0]!.email.email}.`],
    ] as const) {
      await context.test(`${name}: ${reason}`, async () => {
        const app = { ...fixture.app, name, ...change };
        const api = harness([success([fixture.zone]), success([app]), success(app), success([policy])]);
        try {
          assert.deepEqual(await createCloudflareAccess(api.values), { state: "conflicting", reason });
          assert.ok(api.calls.every((call) => call.method === "GET"));
        } finally { api.client.dispose(); }
      });
    }
  }
});
await test("Access refuses when both names exist for one address and names both", timeout, async () => {
  const [ours, second] = bothNames;
  const api = harness([success([fixture.zone]), success([fixture.app, { ...fixture.app, id: otherId, name: second }])]);
  try {
    assert.deepEqual(await createCloudflareAccess(api.values),
      { state: "conflicting", reason: `Choose another hostname for Access: both "${ours}" and "${second}" exist.` });
    assert.ok(api.calls.every((call) => call.method === "GET"));
  } finally { api.client.dispose(); }
});
await test("Access leaves another address's applications alone under either name and creates under the first", timeout, async () => {
  const address = `other.${fixture.zone.name}`;
  const others = PRODUCT_NAMES.map((product) => ({ ...fixture.app, id: otherId, name: `${product} (${address})`,
    domain: address, self_hosted_domains: [address], destinations: [{ type: "public", uri: address }] }));
  const api = harness([success([fixture.zone]), success(others), success(fixture.app), ...readAccess([...others, fixture.app])]);
  try {
    assert.equal((await createCloudflareAccess(api.values)).state, "done-and-ours");
    const writes = api.calls.filter((call) => call.method !== "GET");
    assert.deepEqual(writes.map((call) => [call.method, (call.body as { name: string }).name]), [["POST", bothNames[0]]]);
  } finally { api.client.dispose(); }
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
