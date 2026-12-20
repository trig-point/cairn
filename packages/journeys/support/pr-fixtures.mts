import assert from "node:assert/strict";
import { test as base } from "@playwright/test";
import { AgentPage } from "../pages/agent.mts";
import { CorpusPage } from "../pages/corpus.mts";
import { SpawnPage } from "../pages/spawn.mts";
import { PR_ORIGIN, PrNetwork } from "./pr-network.mts";
import { forbidProcesses } from "./pr-process-guard.mts";

export const test = base.extend<{ network: PrNetwork; agent: AgentPage; spawn: SpawnPage; corpus: CorpusPage; noProcesses: void }>({
  noProcesses: [async ({ browser }, use) => {
    assert.ok(browser.isConnected());
    const guard = forbidProcesses();
    try { await use(); }
    finally {
      guard.restore();
      assert.deepEqual(guard.attempts, [], "A PR spec tried to start a real process");
    }
  }, { auto: true }],
  network: async ({ page, noProcesses }, use, testInfo) => {
    void noProcesses;
    const network = new PrNetwork();
    await network.install(page);
    try { await use(network); }
    finally {
      if (testInfo.status !== "passed") {
        await testInfo.attach("mock-requests", { body: JSON.stringify({ requests: network.requests, failures: network.failures }, null, 2), contentType: "application/json" });
      }
      assert.deepEqual(network.failures, [], "Mock networking or browser failed");
    }
  },
  agent: async ({ page, network }, use) => { void network; await use(new AgentPage(page)); },
  corpus: async ({ page, network }, use) => { void network; await use(new CorpusPage(page, PR_ORIGIN)); },
  spawn: async ({ page, network }, use) => { void network; await use(new SpawnPage(page, PR_ORIGIN)); },
});
