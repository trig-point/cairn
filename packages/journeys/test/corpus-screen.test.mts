#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "../support/fixtures.mts";

test.use({ corpus: true });

const noteTitle = "Journey corpus note";
const notePhrase = "marmalade lighthouse ledger";

void test("journey 11: the Corpus screen lists, opens and reports the host folder @smoke", async ({ harness, journeyBrowser }) => {
  const { page, url } = journeyBrowser;
  page.on("pageerror", (error) => console.error(`BROWSER ${error.message}`));
  const authoringFolder = harness.corpusRoot;
  await mkdir(join(authoringFolder, "notes"), { recursive: true });
  await writeFile(join(authoringFolder, "notes", "journey-corpus-note.md"), `---\ntitle: ${noteTitle}\n---\n\n${notePhrase}\n`);
  await writeFile(join(authoringFolder, "notes", "journey-corpus-index.md"), "# Journey corpus index\n\nSee [[journey-corpus-note]].\n");
  await page.goto(url);
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.locator('[data-walk="corpus-nav"]').click();
  await page.waitForURL((location) => location.pathname === "/corpus");
  await page.locator('[data-walk="corpus-verification-state"]').getByText(/^Read \d/u).waitFor();
  await page.locator('[data-walk="corpus-listing-outcome"]').getByText("listing: complete", { exact: true }).waitFor();
  await page.locator('[data-walk="corpus-machine-badge"]').getByText(/^machine: (?!unknown$)\S+$/u).waitFor();
  const reader = page.locator('[data-walk="corpus-reader-content"]');
  // Backlinks come from bodies the browser has read, so the note is reached through the index's wikilink.
  await page.locator('[data-walk="corpus-tree-row"]').filter({ hasText: "Journey corpus index" }).click();
  await reader.getByText("journey-corpus-note", { exact: true }).click();
  await reader.getByText(notePhrase, { exact: true }).waitFor();
  await reader.getByText("Linked from").waitFor();
  await reader.getByText("Journey corpus index", { exact: true }).waitFor();
});
