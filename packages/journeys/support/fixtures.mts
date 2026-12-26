import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test as base } from "@playwright/test";
import { JourneyHarness } from "./harness.mts";
import { WORK_CEILING_MS } from "./processes.mts";
import { openJourneyBrowser } from "../test/support/browser.mts";

type JourneyFixtures = {
  harness: JourneyHarness;
  journeyBrowser: Awaited<ReturnType<typeof openJourneyBrowser>>;
  standInWaitsForPrompt: boolean; access: boolean; idleMembers: boolean; corpus: boolean; revokedCredential: boolean; passphrase: string | undefined; leaseTtlMilliseconds: number | undefined; webBuildDirectory: string | undefined; publicOrigin: string | undefined;
};

async function closeHarness(harness: JourneyHarness): Promise<void> {
  // Collect cleanup evidence even when closing the harness fails.
  const cleanupErrors: unknown[] = [];
  try { await harness.close(); } catch (error) { cleanupErrors.push(error); }
  try {
    const inventory = await harness.processes.capture(harness.processes.cleanupSignal());
    const survivors = inventory.filter((row) => harness.processes.known.has(row.pid) && !row.state.startsWith("Z"));
    assert.deepEqual(survivors.map((row) => row.pid), [], "Run processes must not survive cleanup");
    console.log("CLEANUP survivors=[]");
  } catch (error) { cleanupErrors.push(error); }
  if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, "Journey cleanup failed");
}

export const test = base.extend<JourneyFixtures>({
  access: [false, { option: true }], idleMembers: [true, { option: true }], corpus: [false, { option: true }],
  revokedCredential: [false, { option: true }], standInWaitsForPrompt: [false, { option: true }],
  passphrase: [undefined, { option: true }], leaseTtlMilliseconds: [undefined, { option: true }], webBuildDirectory: [undefined, { option: true }],
  publicOrigin: [undefined, { option: true }],
  harness: async ({ publicOrigin, standInWaitsForPrompt, access, idleMembers, corpus, revokedCredential, passphrase, leaseTtlMilliseconds, webBuildDirectory }, use, info) => {
    const started = performance.now();
    const harness = new JourneyHarness(AbortSignal.timeout(WORK_CEILING_MS));
    try {
      await harness.start({ ...(publicOrigin === undefined ? {} : { publicOrigin }), standInWaitsForPrompt, access, idleMembers, corpus, revokedCredential, browserPlacement: true, ...(passphrase === undefined ? {} : { passphrase }), ...(leaseTtlMilliseconds === undefined ? {} : { leaseTtlMilliseconds }), ...(webBuildDirectory === undefined ? {} : { webBuildDirectory }) });
      await use(harness);
    } finally {
      console.log(harness.processes.logs.join(""));
      try {
        await closeHarness(harness);
      } finally {
        console.log(`JOURNEY ${info.title} elapsed_ms=${Math.round(performance.now() - started)}`);
      }
    }
  },
  journeyBrowser: async ({ harness }, use) => {
    const browser = await openJourneyBrowser(harness);
    try {
      await use(browser);
    } finally {
      try {
        // Playwright saves browser traces when the context closes before the browser.
        await browser.page.context().close();
      } finally {
        await browser.close();
      }
    }
  },
});
