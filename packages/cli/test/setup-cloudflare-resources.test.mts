import assert from "node:assert/strict";
import { test } from "node:test";
import { SETUP_CLOUDFLARE_TUNNEL_SUFFIX } from "@cairn/contract/config";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCloudflareClient } from "../src/setup/cloudflare-client.ts";
import { checkCloudflareDns, createCloudflareDns, createCloudflareAccess, type CloudflareResources } from "../src/setup/cloudflare-resources.ts";
import { cloudflareResourceSetup } from "../src/setup/cloudflare-resource-steps.ts";
import { runSetupSteps } from "../src/setup-runner.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { createQueuedCloudflareApiFake } from "./support/setup-cloudflare-api.mts";

const fixture = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as {
  dns: { id: string; type: string; name: string; content: string; proxied: boolean; comment: string };
  app: { id: string; name: string; type: string; domain: string; aud: string; allowed_idps: string[]; destinations: { type: string; uri: string }[] };
  policy: { id: string; name: string; decision: string; include: { email: { email: string } }[]; exclude: unknown[]; require: unknown[] };
  zone: { id: string; name: string; status: string; type: string; account: { id: string } };
  organization: { name: string; auth_domain: string };
};
const timeout = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const success = (result: unknown) => Response.json({ success: true, errors: [], result });
const failed = () => Response.json({ success: false, errors: [{ code: 1000, message: "denied" }], result: null }, { status: 403 });
function harness(replies: (Response | Error)[], controller?: AbortController) {
  const api = createQueuedCloudflareApiFake("test".repeat(10), replies);
  const client = createCloudflareClient(Buffer.from("test".repeat(10)), (input, options) => {
    if (options?.method === "POST") controller?.abort();
    return api.fetcher(input, options);
  });
  const values: CloudflareResources = { client, accountId: fixture.zone.account.id, zoneId: fixture.zone.id, zoneName: fixture.zone.name,
    identityProviderId: fixture.app.allowed_idps[0]!, teamDomain: fixture.organization.auth_domain,
    tunnelId: "11111111-2222-4333-8444-555555555555", credentialsPath: join(tmpdir(), "test tunnel.json"), hostNode: "test-host",
    browserHostname: fixture.dns.name, uplinkHostname: `uplink.${fixture.zone.name}`, allowedEmail: fixture.policy.include[0]!.email.email };
  return { client, calls: api.calls, values, replies: api.replies };
}
const zone = () => success([fixture.zone]);
const dnsRead = (records: unknown[] = [fixture.dns]) => [zone(), success(records)];
const accessRead = () => [zone(), success([fixture.app]), success(fixture.app), success([fixture.policy]), success(fixture.organization)];

await test("DNS creates a proxied CNAME with ownership comment and reads it back", timeout, async () => {
  const api = harness([...dnsRead([]), success(fixture.dns), ...dnsRead()]);
  try {
    assert.deepEqual(await createCloudflareDns(api.values, api.values.browserHostname), { state: "done-and-ours", value: { recordId: fixture.dns.id } });
    assert.deepEqual(api.calls.find((call) => call.method === "POST")?.body, { type: "CNAME", name: fixture.dns.name,
      content: fixture.dns.content, proxied: true, ttl: 1, comment: "cairn-setup test-host" });
    assert.equal(api.replies.length, 0);
  } finally { api.client.dispose(); }
});
await test("DNS creates the webhook hostname's proxied record on the same path as the browser hostname", timeout, async () => {
  const name = `webhooks.${fixture.zone.name}`;
  const api = harness([...dnsRead([]), success({ ...fixture.dns, name }), ...dnsRead([{ ...fixture.dns, name }])]);
  try {
    assert.deepEqual(await createCloudflareDns({ ...api.values, webhookHostname: name }, name), { state: "done-and-ours", value: { recordId: fixture.dns.id } });
    assert.deepEqual(api.calls.find((call) => call.method === "POST")?.body, { type: "CNAME", name, content: fixture.dns.content, proxied: true, ttl: 1, comment: "cairn-setup test-host" });
  } finally { api.client.dispose(); }
});
await test("DNS adopts this tunnel without rewriting an existing comment", timeout, async () => {
  const api = harness(dnsRead([{ ...fixture.dns, comment: "previous setup" }]));
  try { assert.equal((await createCloudflareDns(api.values, api.values.browserHostname)).state, "done-and-ours"); assert.ok(api.calls.every((call) => call.method === "GET")); }
  finally { api.client.dispose(); }
});
await test("DNS refuses other targets, record types, unproxied records and duplicates", timeout, async () => {
  for (const records of [[{ ...fixture.dns, content: `other.${fixture.zone.name}` }], [{ ...fixture.dns, type: "A" }], [{ ...fixture.dns, type: "TXT", proxied: undefined }], [{ ...fixture.dns, proxied: false }], [fixture.dns, fixture.dns]]) {
    const api = harness(dnsRead(records));
    try { assert.equal((await createCloudflareDns(api.values, api.values.browserHostname)).state, "conflicting"); assert.ok(api.calls.every((call) => call.method === "GET")); }
    finally { api.client.dispose(); }
  }
});
const oldTunnel = "00000000-0000-4000-8000-0000000000aa";
const tunnelPath = `/client/v4/accounts/${fixture.zone.account.id}/cfd_tunnel/${oldTunnel}`;
const leftoverDns = { ...fixture.dns, content: `${oldTunnel}${SETUP_CLOUDFLARE_TUNNEL_SUFFIX}`, comment: null };
const notFound = () => Response.json({ success: false, errors: [{ code: 1003, message: "tunnel not found" }], result: null }, { status: 404 });
await test("DNS points a leftover record at this tunnel when the tunnel it named is deleted or gone", timeout, async () => {
  for (const lookup of [() => success({ id: oldTunnel, name: "cairn-test-host", deleted_at: "2026-10-23T23:39:47Z" }), notFound]) {
    const reading = harness([zone(), success([leftoverDns]), lookup()]);
    const api = harness([zone(), success([leftoverDns]), lookup(), success(fixture.dns), ...dnsRead()]);
    const notices: string[] = [];
    try {
      assert.deepEqual(await checkCloudflareDns(reading.values, fixture.dns.name), { state: "absent", reason: "Point the DNS record at the new tunnel." });
      assert.deepEqual(await createCloudflareDns(api.values, api.values.browserHostname, undefined, (line) => notices.push(line)), { state: "done-and-ours", value: { recordId: fixture.dns.id } });
      assert.equal(api.calls[2]?.path, tunnelPath);
      assert.deepEqual(api.calls.filter((call) => call.method !== "GET"), [{ path: `/client/v4/zones/${fixture.zone.id}/dns_records/${fixture.dns.id}`, method: "PATCH",
        body: { type: "CNAME", name: fixture.dns.name, content: fixture.dns.content, proxied: true, ttl: 1, comment: "cairn-setup test-host" } }]);
      assert.deepEqual(notices, [`Pointed ${fixture.dns.name} at the new tunnel.`]);
      assert.equal(api.replies.length, 0);
    } finally { api.client.dispose(); reading.client.dispose(); }
  }
});
await test("DNS on another live tunnel is refused and an unreadable or unproven deletion is unknown, with no write", timeout, async () => {
  for (const [lookup, expected] of [[success({ id: oldTunnel, name: "cairn-other", deleted_at: null }), { state: "conflicting", reason: `Choose another hostname for ${fixture.dns.name}: rerun setup and answer no to Continue.` }],
    [failed(), { state: "unknown", reason: "Cloudflare resources could not be checked." }], [success({ id: "other" }), { state: "unknown", reason: "Cloudflare resources could not be checked." }],
    [success({ id: oldTunnel, name: "cairn-other", deleted_at: "" }), { state: "unknown", reason: "Cloudflare resources could not be checked." }],
    [success({ id: oldTunnel, name: "cairn-other", deleted_at: "yesterday" }), { state: "unknown", reason: "Cloudflare resources could not be checked." }]] as const) {
    const api = harness([zone(), success([leftoverDns]), lookup]);
    try {
      assert.deepEqual(await createCloudflareDns(api.values, api.values.browserHostname), expected);
      assert.ok(api.calls.every((call) => call.method === "GET"));
    } finally { api.client.dispose(); }
  }
});
await test("DNS failed, malformed and incomplete observations never create", timeout, async () => {
  for (const responses of [[failed()], [zone(), failed()], [zone(), success([{}])], [zone(), success([{ ...fixture.dns, name: `wrong.${fixture.zone.name}` }])],
    [success([{ ...fixture.zone, account: { id: "123e105f4ecef8ad9ca31a8372d0c353" } }])],
    [zone(), Response.json({ success: true, errors: [], result: [], result_info: { page: 1, total_count: 1 } })]]) {
    const api = harness(responses);
    try { assert.notEqual((await createCloudflareDns(api.values, api.values.browserHostname)).state, "absent"); assert.ok(api.calls.every((call) => call.method === "GET")); }
    finally { api.client.dispose(); }
  }
});
await test("DNS uncertain writes use a fresh observation and never repeat create", timeout, async () => {
  for (const [observed, expected] of [[dnsRead(), "done-and-ours"], [dnsRead([]), "unknown"], [[failed()], "unknown"]] as const) {
    const controller = new AbortController();
    const api = harness([...dnsRead([]), new Error("transport failed"), ...observed], controller);
    try {
      const result = await createCloudflareDns(api.values, api.values.browserHostname, controller.signal);
      assert.equal(result.state, expected);
      assert.equal(api.calls.filter((call) => call.method === "POST").length, 1);
    } finally { api.client.dispose(); }
  }
});
await test("Access creates only the browser app and one exact email policy", timeout, async () => {
  const api = harness([zone(), success([]), success(fixture.app), ...accessRead()]);
  try {
    assert.deepEqual(await createCloudflareAccess(api.values), { state: "done-and-ours", value: { applicationId: fixture.app.id, audienceTag: fixture.app.aud, teamDomain: fixture.organization.auth_domain } });
    assert.deepEqual(api.calls.find((call) => call.method === "POST")?.body, { name: fixture.app.name, type: "self_hosted", domain: fixture.dns.name,
      allowed_idps: [fixture.app.allowed_idps[0]], policies: [{ name: "cairn-setup test-host", decision: "allow", include: [{ email: { email: fixture.policy.include[0]!.email.email } }], exclude: [], require: [] }] });
    assert.equal(api.replies.length, 0);
  } finally { api.client.dispose(); }
});
await test("Access adopts only after policy, audience and organization readback", timeout, async () => {
  const api = harness(accessRead());
  try { assert.equal((await createCloudflareAccess(api.values)).state, "done-and-ours"); assert.ok(api.calls.every((call) => call.method === "GET")); assert.equal(api.replies.length, 0); }
  finally { api.client.dispose(); }
});
await test("Access refuses app, provider, extra destination and public bypass conflicts", timeout, async () => {
  for (const change of [{ name: "Someone else's app" }, { type: "saas" }, { domain: `uplink.${fixture.zone.name}` }, { allowed_idps: [] },
    { domain: `*.${fixture.zone.name}` }, { destinations: [{ type: "public", uri: `uplink.${fixture.zone.name}` }] }, { self_hosted_domains: [`uplink.${fixture.zone.name}`] },
    { destinations: [{ type: "public", uri: fixture.dns.name, overrides: [{ behavior: "public", path_pattern: "/*" }] }] }]) {
    const app = { ...fixture.app, ...change };
    const api = harness([zone(), success([app]), success(app), success([fixture.policy]), success(fixture.organization)]);
    try { assert.equal((await createCloudflareAccess(api.values)).state, "conflicting", JSON.stringify(change)); assert.ok(api.calls.every((call) => call.method === "GET")); }
    finally { api.client.dispose(); }
  }
  const api = harness(accessRead());
  try { assert.deepEqual(await createCloudflareAccess({ ...api.values, allowedEmail: "tester@example.c" }), { state: "conflicting", reason: "Check the Cloudflare setup values." }); assert.equal(api.calls.length, 0); }
  finally { api.client.dispose(); }
});
const answeredEmail = fixture.policy.include[0]!.email;
const secondEmail = { email: { email: `second@${fixture.zone.name}` } };
await test("Access keeps extra allowed emails beside the answers' email without writing", timeout, async () => {
  for (const include of [[fixture.policy.include[0]!, secondEmail], [secondEmail, { email: { email: answeredEmail.email.toUpperCase() } }]]) {
    const api = harness([zone(), success([fixture.app]), success(fixture.app), success([{ ...fixture.policy, include }]), success(fixture.organization)]);
    try {
      assert.deepEqual(await createCloudflareAccess(api.values), { state: "done-and-ours", value: { applicationId: fixture.app.id, audienceTag: fixture.app.aud, teamDomain: fixture.organization.auth_domain } });
      assert.ok(api.calls.every((call) => call.method === "GET"));
      assert.equal(api.replies.length, 0);
    } finally { api.client.dispose(); }
  }
});
const policyRefusals: [unknown[], string][] = [
  [[], "The Access application has 0 policies."],
  [[fixture.policy, fixture.policy], "The Access application has 2 policies."],
  [[{ ...fixture.policy, decision: "bypass" }], "The Access policy is not an allow policy."],
  [[{ ...fixture.policy, include: [{ everyone: {} }] }], "The Access policy allows more than email addresses."],
  [[{ ...fixture.policy, include: [fixture.policy.include[0]!, { everyone: {} }] }], "The Access policy allows more than email addresses."],
  [[{ ...fixture.policy, include: [fixture.policy.include[0]!, { email_domain: { domain: fixture.zone.name } }] }], "The Access policy allows more than email addresses."],
  [[{ ...fixture.policy, include: [{ email: { email: `other@${fixture.zone.name}` } }] }], `The Access policy does not allow ${answeredEmail.email}.`],
  [[{ ...fixture.policy, include: [{ email: { email: `other@${fixture.zone.name}` } }, secondEmail] }], `The Access policy does not allow ${answeredEmail.email}.`],
  [[{ ...fixture.policy, require: [{ login_method: { id: "other" } }] }], "The Access policy has require or exclude rules."],
  [[{ ...fixture.policy, exclude: [{ everyone: {} }] }], "The Access policy has require or exclude rules."],
  [[{ ...fixture.policy, include: [fixture.policy.include[0]!, secondEmail], exclude: [secondEmail] }], "The Access policy has require or exclude rules."],
];
await test("Access refuses missing, extra, broad, blocked and differently scoped policies", timeout, async () => {
  for (const [policies] of policyRefusals) {
    const api = harness([zone(), success([fixture.app]), success(fixture.app), success(policies)]);
    try { assert.equal((await createCloudflareAccess(api.values)).state, "conflicting", JSON.stringify(policies)); assert.ok(api.calls.every((call) => call.method === "GET")); }
    finally { api.client.dispose(); }
  }
});
await test("Access failed and malformed observations are unknown and never create", timeout, async () => {
  for (const replies of [[failed()], [zone(), failed()], [zone(), success([{ name: fixture.app.name }])], [zone(), success([fixture.app]), success({ ...fixture.app, aud: "bad" })],
    [zone(), success([fixture.app]), success(fixture.app), success([{}])], [zone(), success([fixture.app]), success(fixture.app), failed()],
    [zone(), success([fixture.app]), success(fixture.app), success([fixture.policy]), failed()]]) {
    const api = harness(replies);
    try { assert.equal((await createCloudflareAccess(api.values)).state, "unknown"); assert.ok(api.calls.every((call) => call.method === "GET")); }
    finally { api.client.dispose(); }
  }
});
await test("Access uncertain create is read back independently and stays unresolved if absent", timeout, async () => {
  for (const [after, expected] of [[accessRead(), "done-and-ours"], [[zone(), success([])], "unknown"], [[failed()], "unknown"]] as const) {
    const controller = new AbortController();
    const api = harness([zone(), success([]), new Error("transport failed"), ...after], controller);
    try { assert.equal((await createCloudflareAccess(api.values, controller.signal)).state, expected); assert.equal(api.calls.filter((call) => call.method === "POST").length, 1); }
    finally { api.client.dispose(); }
  }
});
await test("resource steps use the runner and hand the install its existing flags", timeout, async () => {
  const api = harness([...dnsRead(), ...dnsRead([{ ...fixture.dns, name: `uplink.${fixture.zone.name}` }]), ...accessRead(),
    ...dnsRead(), ...dnsRead([{ ...fixture.dns, name: `uplink.${fixture.zone.name}` }]), ...accessRead()]);
  const root = await mkdtemp(join(tmpdir(), "cai2891-steps-"));
  try {
    const answers = { role: "host", nodeId: "test-host", cloudflare: { domain: fixture.zone.name, browserHostname: api.values.browserHostname,
      uplinkHostname: api.values.uplinkHostname, allowedEmail: api.values.allowedEmail } } as SetupAnswers;
    const resource = cloudflareResourceSetup({ readiness: () => Promise.resolve(api.values), tunnel: () => Promise.resolve({ tunnelId: api.values.tunnelId, credentialsPath: api.values.credentialsPath }) });
    const result = await runSetupSteps(resource.steps, { answers, repositoryRoot: root, platform: process.platform,
      environment: { HOME: root, XDG_STATE_HOME: join(root, "state"), XDG_CONFIG_HOME: join(root, "config") } }, { print: () => undefined });
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.deepEqual(await resource.hostInstallArguments(answers), ["--tunnel-id", api.values.tunnelId, "--tunnel-credentials-file", api.values.credentialsPath,
      "--access-team-domain", fixture.organization.auth_domain, "--access-audience-tag", fixture.app.aud]);
    assert.equal(api.replies.length, 0);
    assert.equal(resource.steps[2]!.applies({ answers, repositoryRoot: root, platform: process.platform, environment: {} }), false);
    const member = { ...answers, role: "member" } as SetupAnswers;
    await assert.rejects(resource.hostInstallArguments(member));
    assert.ok(resource.steps.every((step) => !step.applies({ answers: member, repositoryRoot: root, platform: process.platform, environment: {} })));
  } finally { api.client.dispose(); await rm(root, { recursive: true, force: true }); }
});
