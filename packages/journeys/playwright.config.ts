import { TEST_REPORTS_DIRECTORY } from "../../scripts/test-file-junit.mts";
import { defineConfig } from "@playwright/test";
import { SPAWN_RELAY_TIMEOUT_MS } from "@cairn/contract/fleet";
import { HANG_CEILING_MS } from "./support/processes.mts";

const pr = process.env.CAIRN_TEST_SELECTION === "pr";
if (!pr && process.env.CAIRN_TEST_SELECTION !== "nightly") {
  throw new Error("Real-process journeys require CAIRN_TEST_SELECTION=nightly");
}

const selection = process.env.CAIRN_JOURNEY_TAG ?? "all", installed = process.env.CAIRN_INSTALLED_JOURNEY === "1", installedOutput = process.env.CAIRN_INSTALLED_PRIVATE_OUTPUT;
const jsonOutput = process.env.PLAYWRIGHT_JSON_OUTPUT_FILE;
const jsonReporter: [string, { outputFile: string }][] = jsonOutput ? [["json", { outputFile: jsonOutput }]] : [];
// CI saves this folder for Mergify's Test Engine, as scripts/test-file-junit.mts does for Node's tests.
const runnerTemp = process.env.RUNNER_TEMP;
const junitReporter: [string, { outputFile: string }][] = pr && runnerTemp ? [["junit", { outputFile: `${runnerTemp}/${TEST_REPORTS_DIRECTORY}/playwright.xml` }]] : [];
if (installed && !installedOutput) throw new Error("Installed journeys require private output");

export default defineConfig({
  testDir: "./test",
  testMatch: installed ? ["installed-spawn.test.mts"] : pr ? ["pr.test.mts"] : [
    "spawn-chat.test.mts", "terminal.test.mts", "kill.test.mts", "rename-group.test.mts",
    "corpus.test.mts", "cross-member.test.mts", "two-member-message.test.mts", "sign-in.test.mts", "corpus-screen.test.mts", "early-send.test.mts", "slash-command.test.mts", "reload-terminal.test.mts", "lease-wait.test.mts", "ownership.test.mts", "question.test.mts", "spa-fallback.test.mts", "spawn-menu.test.mts", "reconnect.test.mts",
  ],
  fullyParallel: false,
  workers: 1,
  forbidOnly: true,
  retries: 0,
  timeout: pr ? HANG_CEILING_MS : 0,
  outputDir: installed && installedOutput ? installedOutput : `reports/journeys/results/${selection}`,
  reporter: installed ? [["line"]] : [["line"], ["html", { outputFolder: `reports/journeys/html/${selection}`, open: "never" }], ...jsonReporter, ...junitReporter],
  use: { browserName: "chromium", actionTimeout: 0, navigationTimeout: 0, ...(installed ? { trace: "off", video: "off", screenshot: "off" } : { trace: "retain-on-failure" }),
    ...(pr ? { serviceWorkers: "block" } : {}),
  },
  projects: [{ name: installed ? "installed" : pr ? "pr" : "chromium", ...(installed ? { timeout: SPAWN_RELAY_TIMEOUT_MS + 60_000 } : {}) }],
  ...(pr || installed ? { expect: { timeout: HANG_CEILING_MS } } : {}),
});
