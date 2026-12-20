import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { createCloudflareClient } from "../src/setup/cloudflare-client.ts";
import { checkCloudflareToken, checkCloudflareAccount, checkCloudflareZone, checkCloudflareOrganization, checkCloudflareIdentityProvider } from "../src/setup/cloudflare-account.ts";

await test("readiness accepts recorded M1 responses and preserves the existing provider", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const recorded = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/m1-responses.json", import.meta.url), "utf8")) as {
    fixtures: { method: string; path: string; status: number; body: unknown }[];
  };
  const client = createCloudflareClient(Buffer.from("synthetic-recorded-response-token"), (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(options?.method, "GET");
    const fixture = recorded.fixtures.find((candidate) => candidate.path === `${url.pathname.replace(/^\/client\/v4/, "")}${url.search}`);
    assert.ok(fixture, `No recorded response for ${url.pathname}${url.search}`);
    return Promise.resolve(Response.json(fixture.body, { status: fixture.status }));
  });
  try {
    assert.deepEqual(await checkCloudflareToken(client), { state: "done-and-ours", value: true });
    assert.deepEqual(await checkCloudflareAccount(client, "11111111111111111111111111111111"), {
      state: "done-and-ours", value: { id: "11111111111111111111111111111111", name: "operator@example.test's Account" },
    });
    assert.deepEqual(await checkCloudflareZone(client, "11111111111111111111111111111111", "example.test"), {
      state: "done-and-ours", value: { id: "22222222222222222222222222222222", name: "example.test", status: "active", type: "full", account: { id: "11111111111111111111111111111111" } },
    });
    assert.deepEqual(await checkCloudflareOrganization(client, "11111111111111111111111111111111"), {
      state: "done-and-ours", value: { name: "example.cloudflareaccess.com", auth_domain: "test.cloudflareaccess.com" },
    });
    assert.deepEqual(await checkCloudflareIdentityProvider(client, "11111111111111111111111111111111"), {
      state: "done-and-ours", value: { id: "11111111-1111-4111-8111-111111111111", name: "", type: "onetimepin" },
    });
  } finally { client.dispose(); }
});
