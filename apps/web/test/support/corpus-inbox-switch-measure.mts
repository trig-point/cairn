#!/usr/bin/env node
/**
 * Measures the main thread on a switch from the corpus inbox to the corpus: long tasks from the
 * click on the inbox's corpus link to the complete listing, with the top self frames per task.
 *   node test/support/corpus-inbox-switch-measure.mts [--runs 3] [--unminified]
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Page } from "playwright";

import { beginPacedBodies, corpusScriptedDocuments, corpusScriptedHostNodeId, createCorpusScriptedInbox } from "../corpus-scripted-server.mts";
import { clickAppMenuLink, waitForAppMenu } from "./app-menu.mts";
import {
  measureCorpusClick,
  openSignedInFleet,
  resetCorpusMountState,
  startCorpusMountRuntime,
  stopCorpusMountRuntime,
  type CorpusMountMeasurement,
  type CorpusMountRuntime,
} from "./corpus-mount-measure.mts";

export type InboxSwitchPath =
  | "fleet-inbox-corpus"
  | "corpus-inbox-corpus"
  | "corpus-with-bodies-inbox-corpus"
  | "corpus-with-bodies-fleet-corpus"
  | "corpus-with-bodies-changed-listing-inbox-corpus";

// A body shaped like a real AIDB doc: frontmatter, headings, wikilinks and a few kilobytes of prose.
function realisticBody(relativePath: string): string {
  const documentNumber = Number(/(\d+)\.md$/u.exec(relativePath)?.[1] ?? "0");
  const links = [1, 7, 31].map((offset) => `[[document-${String((documentNumber + offset) % 2000).padStart(4, "0")}]]`);
  const paragraph = `Measured latency on the control plane rose after the listing grew. See ${links.join(", ")} for the related decisions and the follow-up investigation notes.`;
  const sections = Array.from({ length: 8 }, (_unused, sectionIndex) => `## Section ${String(sectionIndex)}\n\n${paragraph}\n\n${paragraph}\n`);
  return `---\ntitle: Document ${String(documentNumber)}\nkind: guide\ntopics: [control-plane, corpus]\nstatus: current\n---\n\n# Document ${String(documentNumber)}\n\n${sections.join("\n")}`;
}

const changedDocument = corpusScriptedDocuments[5];
const originalTitle = changedDocument?.title;

// One changed title gives the returning page a new document array, so its index is rebuilt in full.
function changeOneListingTitle(): void {
  if (changedDocument !== undefined) changedDocument.title = `${originalTitle ?? ""} revised`;
}

function restoreListingTitle(): void {
  if (changedDocument !== undefined && originalTitle !== undefined) changedDocument.title = originalTitle;
}

async function untilBodiesArrived(runtime: CorpusMountRuntime, count: number): Promise<void> {
  while (runtime.state.bodyReplies < count) await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
}

/** Arrives at the inbox by the named path and waits for its view, with the observers installed. */
export async function openInboxBefore(runtime: CorpusMountRuntime, path: InboxSwitchPath): Promise<Page> {
  runtime.state.inbox = createCorpusScriptedInbox({ advertisingNodeIds: [corpusScriptedHostNodeId] });
  const page = await openSignedInFleet(runtime);
  if (path !== "fleet-inbox-corpus") {
    await clickAppMenuLink(page, '[data-walk="corpus-nav"]');
    await page.getByText("2000 of 2000", { exact: true }).waitFor({ timeout: 90_000 });
    if (path.startsWith("corpus-with-bodies")) {
      runtime.state.bodyContent = realisticBody;
      runtime.state.bodyReplyLimit = 2_000;
      beginPacedBodies(runtime.state);
      await untilBodiesArrived(runtime, 2_000);
      await page.waitForTimeout(2_000);
    }
    if (path === "corpus-with-bodies-fleet-corpus") {
      await page.locator('[data-walk="corpus-fleet-nav"]').click();
      await waitForAppMenu(page, 30_000);
      await page.waitForTimeout(1_000);
      return page;
    }
    await page.locator('[data-walk="corpus-inbox-nav"]').click();
    if (path === "corpus-with-bodies-changed-listing-inbox-corpus") changeOneListingTitle();
  } else {
    await page.goto(`${runtime.webBaseUrl}/corpus/inbox`, { waitUntil: "domcontentloaded" });
  }
  await page.locator('[data-walk="inbox-corpus-nav"]').waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1_000);
  return page;
}

export async function measureInboxToCorpus(
  runtime: CorpusMountRuntime,
  path: InboxSwitchPath,
  profile: boolean,
): Promise<CorpusMountMeasurement & { listingRequests: number }> {
  resetCorpusMountState(runtime.state, 0);
  const page = await openInboxBefore(runtime, path);
  const listingRequestsBefore = runtime.state.rootListingRequests;
  try {
    const navSelector = path === "corpus-with-bodies-fleet-corpus" ? '[data-walk="corpus-nav"]' : '[data-walk="inbox-corpus-nav"]';
    const measurement = await measureCorpusClick(runtime, page, { bodies: false, profile, navSelector });
    return { ...measurement, listingRequests: runtime.state.rootListingRequests - listingRequestsBefore };
  } finally {
    restoreListingTitle();
    await page.close();
  }
}

async function printMeasurements(): Promise<void> {
  const { values } = parseArgs({
    options: { runs: { type: "string", default: "3" }, unminified: { type: "boolean", default: false } },
  });
  const runtime = await startCorpusMountRuntime({ minify: !values.unminified });
  try {
    for (const path of [
      "corpus-with-bodies-inbox-corpus",
      "corpus-with-bodies-fleet-corpus",
      "corpus-with-bodies-changed-listing-inbox-corpus",
      "corpus-inbox-corpus",
      "fleet-inbox-corpus",
    ] as const) {
      for (let runIndex = 0; runIndex < Number(values.runs); runIndex += 1) {
        const measurement = await measureInboxToCorpus(runtime, path, true);
        const durations = measurement.longTasks.map((task) => task.duration);
        process.stdout.write(
          `${path} run ${String(runIndex)}: first row +${String(measurement.firstRowAfterClick)} ms, `
          + `${String(durations.length)} long tasks, max ${String(Math.max(0, ...durations))} ms, `
          + `index builds at [${measurement.indexBuildsAfterClick.map((buildAt) => `+${String(buildAt)}`).join(", ")}] ms, `
          + `${String(measurement.indexAdds)} body adds, ${String(measurement.listingRequests)} listing requests, `
          + `${String(measurement.slicePostingUpdates.length)} slices, largest ${String(Math.max(0, ...measurement.slicePostingUpdates))} posting updates\n`,
        );
        for (const task of measurement.longTasks) {
          process.stdout.write(`  +${String(task.startAfterClick)} ms  ${String(task.duration)} ms  ${task.selfFrames.join("; ")}\n`);
        }
      }
    }
  } finally {
    await stopCorpusMountRuntime(runtime);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await printMeasurements();
}
