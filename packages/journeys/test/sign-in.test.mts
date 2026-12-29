#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { test } from "../support/fixtures.mts";

const passphrase = `journey-${randomUUID()}`;
test.use({ passphrase });

void test("journey 10: a signed-out browser signs in with a code and reaches the fleet @smoke", async ({ harness, journeyBrowser }) => {
  const { page, url } = journeyBrowser;
  page.on("pageerror", (error) => console.error(`BROWSER ${error.message}`));
  await page.goto(url);
  await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  await page.waitForURL((location) => location.pathname === "/login");
  await page.getByLabel("Code", { exact: true }).fill((await harness.localCode()).code);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((location) => location.pathname === "/");
  await page.getByRole("button", { name: "Menu", exact: true }).waitFor();
  // Reload without the code to exercise the saved sign-in.
  await page.goto(`${url}/agents/new`);
  await page.locator(`#spawn-machine option[value=${JSON.stringify(harness.plane!.members[0]!)}]`).waitFor({ state: "attached" });
});

void test("journey 10: a signed-out browser signs in with the passphrase and reaches the fleet @smoke", async ({ harness, journeyBrowser }) => {
  const { page, url } = journeyBrowser;
  page.on("pageerror", (error) => console.error(`BROWSER ${error.message}`));
  await page.goto(url);
  await page.waitForURL((location) => location.pathname === "/login");
  await page.getByText("Sign in with a passphrase instead", { exact: true }).click();
  await page.getByLabel("Passphrase", { exact: true }).fill(passphrase);
  await page.getByRole("button", { name: "Sign in", exact: true }).last().click();
  await page.waitForURL((location) => location.pathname === "/");
  await page.getByRole("button", { name: "Menu", exact: true }).waitFor();
  await page.goto(`${url}/agents/new`);
  await page.locator(`#spawn-machine option[value=${JSON.stringify(harness.plane!.members[0]!)}]`).waitFor({ state: "attached" });
});
