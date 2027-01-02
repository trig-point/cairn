#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdir, rename, rmdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { LINEAR_ACCESS_SECTION_ID, LOCAL_SIGN_IN_FILE_NAME, LOCAL_SIGN_IN_PATH, LOCAL_SIGN_IN_REPAIR } from "@cairn/contract";
import { randomUUID } from "node:crypto";
import { test } from "../support/fixtures.mts";

const passphrase = `journey-${randomUUID()}`;
test.use({ passphrase });

void test("journey 10: a signed-out browser signs in with a code and reaches the fleet @smoke", async ({ harness, journeyBrowser }) => {
  const { page, url } = journeyBrowser;
  page.on("pageerror", (error) => console.error(`BROWSER ${error.message}`));
  await page.addInitScript(() => sessionStorage.setItem("cairn.auth.token", "old-passphrase"));
  await page.goto(url);
  await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  await page.waitForURL((location) => location.pathname === "/login");
  if (await page.evaluate(() => sessionStorage.getItem("cairn.auth.token")) !== null) throw new Error("The page kept its old passphrase");
  await page.getByLabel("Code", { exact: true }).fill((await harness.localCode()).code);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((location) => location.pathname === "/");
  await page.getByRole("button", { name: "Menu", exact: true }).waitFor();
  if (process.platform === "linux") {
    await page.goto(`${url}/settings#${LINEAR_ACCESS_SECTION_ID}`);
    await page.locator(`#${LINEAR_ACCESS_SECTION_ID}`).getByText("Read-only on this host", { exact: true }).waitFor();
  }
  // Reload without the code to exercise the saved sign-in.
  await page.goto(`${url}/agents/new`);
  await page.locator(`#spawn-machine option[value=${JSON.stringify(harness.plane!.members[0]!)}]`).waitFor({ state: "attached" });

  const path = join(harness.environments[0]!.XDG_STATE_HOME!, "cairn", LOCAL_SIGN_IN_FILE_NAME);
  const saved = path + ".saved";
  await rename(path, saved);
  await mkdir(path);
  await harness.restartSidecar(async () => {
    const fresh = await page.context().browser()!.newPage();
    try {
      await page.reload();
      await fresh.goto(url);
      for (const tab of [page, fresh]) await tab.getByText(LOCAL_SIGN_IN_REPAIR).waitFor();
      await rmdir(path);
      await rename(saved, path);
      const before = await stat(path, { bigint: true });
      const repaired = await fresh.evaluate(async route => (await fetch(route)).status, LOCAL_SIGN_IN_PATH);
      assert.equal(repaired, 200);
      await fresh.getByLabel("Code", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Menu", exact: true }).waitFor();
      assert.equal((await stat(path, { bigint: true })).mtimeNs, before.mtimeNs);
      await fresh.getByLabel("Code", { exact: true }).fill((await harness.localCode()).code);
      await fresh.getByRole("button", { name: "Sign in", exact: true }).click();
      await fresh.getByRole("button", { name: "Menu", exact: true }).waitFor();
    } finally {
      await fresh.close();
    }
  });
});
