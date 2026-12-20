#!/usr/bin/env node
/**
 * Measures the main thread from a click on the corpus nav link to the complete 2,000-entry listing:
 * PerformanceObserver long tasks, the first document row, and optionally a CPU profile naming the
 * top frames inside each long task. Run directly to print the tables the CAI-1930 PR body carries:
 *   node test/support/corpus-mount-measure.mts [--runs 3] [--bodies] [--unminified]
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium, type Browser, type Page } from "playwright";

import {
  beginPacedBodies,
  buildCorpusScriptedWebApp,
  closeCorpusScriptedServer,
  createCorpusScriptedState,
  startCorpusScriptedServer,
  type CorpusScriptedBuild,
  type CorpusScriptedServer,
  type CorpusScriptedState,
} from "../corpus-scripted-server.mts";
import { closeStaticServer, loopbackHost, startListeningRuntime, runCommand, startSpaStaticServer } from "./smoke-runtime.mts";
import type { StaticServer } from "./static-server.mts";
import { revealAppMenuLink, waitForAppMenu } from "./app-menu.mts";
/** Body replies the arrival scenario lets through, paced by the scripted server. */
export const corpusMountPacedBodyCount = 400;

const repositoryRoot = resolve(import.meta.dirname, "../../../..");
const credential = randomBytes(32).toString("base64url");
const bodyDelayMilliseconds = 2;
const arrivalWindowMilliseconds = 3_000;

export type CorpusMountRuntime = Readonly<{
  browser: Browser;
  build: CorpusScriptedBuild;
  server: CorpusScriptedServer;
  staticServer: StaticServer;
  state: CorpusScriptedState;
  webBaseUrl: string;
}>;

export type CorpusMountLongTask = Readonly<{
  startAfterClick: number;
  duration: number;
  selfFrames: readonly string[];
}>;

export type CorpusMountMeasurement = Readonly<{
  firstRowAfterClick: number;
  longTasks: readonly CorpusMountLongTask[];
  /** When each BM25 index construction started, relative to the click. */
  indexBuildsAfterClick: readonly number[];
  indexAdds: number;
  /** Posting updates each indexing slice made, in order. */
  slicePostingUpdates: readonly number[];
}>;

type BrowserRecord = {
  tasks: Array<{ start: number; duration: number }>;
  firstRow: number;
  indexBuilds: number[];
  indexAdds: number;
  slices: Array<{ postingUpdates: number; bodies: number }>;
};
type ProfileNode = Readonly<{
  id: number;
  callFrame: Readonly<{ functionName: string; url: string; lineNumber: number }>;
  children?: readonly number[];
}>;
type CpuProfile = Readonly<{ nodes: readonly ProfileNode[]; startTime: number; samples: readonly number[]; timeDeltas: readonly number[] }>;

async function buildApplication(sidecarUrl: string, minify: boolean): Promise<CorpusScriptedBuild> {
  if (minify) return await buildCorpusScriptedWebApp(repositoryRoot, "corpus-mount-measure", sidecarUrl);
  const outputDirectory = await mkdtemp(resolve(tmpdir(), "cairn-corpus-mount-measure-"));
  await runCommand(
    "pnpm",
    ["--filter", "@cairn/web", "exec", "vite", "build", "--outDir", outputDirectory, "--emptyOutDir", "--minify", "false"],
    repositoryRoot,
    { VITE_CAIRN_SIDECAR_URL: sidecarUrl },
  );
  return { outputDirectory, cleanup: async () => rm(outputDirectory, { recursive: true, force: true }) };
}

export async function startCorpusMountRuntime(options: { minify: boolean }): Promise<CorpusMountRuntime> {
  const state = createCorpusScriptedState(bodyDelayMilliseconds);
  return await startListeningRuntime(
    () => startCorpusScriptedServer(loopbackHost, 0, state),
    (port) => buildApplication(`ws://${loopbackHost}:${String(port)}/ws`, options.minify),
    async (server, build) => {
      const staticServer = await startSpaStaticServer(build.outputDirectory);
      const browser = await chromium.launch({ headless: true });
      const webBaseUrl = `http://${loopbackHost}:${String(staticServer.port)}`;
      return { browser, build, server, staticServer, state, webBaseUrl };
    },
    closeCorpusScriptedServer,
  );
}

export async function stopCorpusMountRuntime(runtime: CorpusMountRuntime): Promise<void> {
  for (const timer of runtime.state.timers) clearTimeout(timer);
  await runtime.browser.close().catch(() => undefined);
  for (const socket of runtime.state.sockets) socket.close(1000, "test cleanup");
  await closeCorpusScriptedServer(runtime.server).catch(() => undefined);
  await closeStaticServer(runtime.staticServer.server).catch(() => undefined);
  await runtime.build.cleanup().catch(() => undefined);
}

/** Resets the scripted server's per-page counters: bodies held, none answered. */
export function resetCorpusMountState(state: CorpusScriptedState, bodyReplyLimit: number): void {
  state.bodyMode = "hold";
  state.bodyReplies = 0;
  state.bodyReplyLimit = bodyReplyLimit;
  state.bodyReadRequests = 0;
  state.nextBodyReplyAt = 0;
  state.heldReads = [];
  state.readRequestPaths.length = 0;
}

/**
 * A signed-in fleet page with the long-task, first-row and index-work observers installed,
 * before any corpus visit. Waits on the fleet's corpus link, never on the clock.
 */
export async function openObservedFleet(runtime: CorpusMountRuntime): Promise<Page> {
  const page = await runtime.browser.newPage({ viewport: { width: 1_440, height: 900 } });
  await page.addInitScript(() => {
    const record: BrowserRecord = { tasks: [], firstRow: -1, indexBuilds: [], indexAdds: 0, slices: [] };
    (globalThis as unknown as { corpusMountRecord: BrowserRecord }).corpusMountRecord = record;
    const observers = globalThis as unknown as {
      __CAIRN_BM25_TEST_OBSERVER__: (event: { kind: string }) => void;
      __CAIRN_BODY_INDEX_TEST_OBSERVER__: (event: { postingUpdates: number; bodies: number }) => void;
    };
    observers.__CAIRN_BM25_TEST_OBSERVER__ = (event) => {
      if (event.kind === "build") record.indexBuilds.push(performance.now());
      if (event.kind === "add") record.indexAdds += 1;
    };
    observers.__CAIRN_BODY_INDEX_TEST_OBSERVER__ = (slice) => {
      record.slices.push({ postingUpdates: slice.postingUpdates, bodies: slice.bodies });
    };
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) record.tasks.push({ start: entry.startTime, duration: entry.duration });
    }).observe({ type: "longtask", buffered: true });
    new MutationObserver(() => {
      if (record.firstRow < 0 && document.querySelector('[data-walk="corpus-tree-row"]') !== null) {
        record.firstRow = performance.now();
      }
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto(`${runtime.webBaseUrl}/login?redirect=%2F`, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Passphrase").fill(credential);
  await page.getByRole("button", { name: "Sign in" }).click();
  await waitForAppMenu(page, 30_000);
  return page;
}

/** The page's index-work counters since the last reset. */
export type CorpusIndexWork = Readonly<{ builds: number; adds: number; slices: readonly CorpusIndexSlice[] }>;
export type CorpusIndexSlice = Readonly<{ postingUpdates: number; bodies: number }>;

export async function readIndexWork(page: Page): Promise<CorpusIndexWork> {
  return await page.evaluate(() => {
    const record = (globalThis as unknown as { corpusMountRecord: BrowserRecord }).corpusMountRecord;
    return { builds: record.indexBuilds.length, adds: record.indexAdds, slices: [...record.slices] };
  });
}

export async function resetIndexWork(page: Page): Promise<void> {
  await page.evaluate(() => {
    const record = (globalThis as unknown as { corpusMountRecord: BrowserRecord }).corpusMountRecord;
    record.indexBuilds.length = 0;
    record.indexAdds = 0;
    record.slices.length = 0;
  });
}

/** openObservedFleet plus a settling pause, for the measure script only; tests never sleep. */
export async function openSignedInFleet(runtime: CorpusMountRuntime): Promise<Page> {
  const page = await openObservedFleet(runtime);
  // Lets the fleet page's own mount work finish so it is not charged to the corpus click.
  await page.waitForTimeout(1_000);
  return page;
}

function frameLabel(node: ProfileNode): string {
  const fileName = node.callFrame.url.split("/").pop() ?? "";
  return `${node.callFrame.functionName || "(anonymous)"} ${fileName}:${String(node.callFrame.lineNumber)}`;
}

function topSelfFrames(profile: CpuProfile, profileOffset: number, start: number, end: number): string[] {
  const nodesById = new Map(profile.nodes.map((node) => [node.id, node]));
  const selfTime = new Map<string, number>();
  let sampleTime = profile.startTime;
  for (let sampleIndex = 0; sampleIndex < profile.samples.length; sampleIndex += 1) {
    sampleTime += profile.timeDeltas[sampleIndex] ?? 0;
    const sampleAt = sampleTime / 1_000 + profileOffset;
    if (sampleAt < start || sampleAt > end) continue;
    const leaf = nodesById.get(profile.samples[sampleIndex] ?? -1);
    if (leaf === undefined) continue;
    const weight = (profile.timeDeltas[sampleIndex + 1] ?? 0) / 1_000;
    selfTime.set(frameLabel(leaf), (selfTime.get(frameLabel(leaf)) ?? 0) + weight);
  }
  return [...selfTime]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 3)
    .map(([label, milliseconds]) => `${label} ${milliseconds.toFixed(1)} ms`);
}

/**
 * Clicks the corpus nav on a signed-in fleet page and waits for the complete listing. With bodies,
 * the scripted server answers corpusMountPacedBodyCount reads once the first row paints, and the
 * window stays open while they arrive.
 */
export async function measureCorpusClick(
  runtime: CorpusMountRuntime,
  page: Page,
  options: { bodies: boolean; profile: boolean; navSelector?: string },
): Promise<CorpusMountMeasurement> {
  const session = options.profile ? await page.context().newCDPSession(page) : undefined;
  if (session !== undefined) {
    await session.send("Profiler.enable");
    await session.send("Profiler.setSamplingInterval", { interval: 200 });
    await session.send("Profiler.start");
  }
  const navSelector = options.navSelector ?? '[data-walk="corpus-nav"]';
  await revealAppMenuLink(page, navSelector);
  const clickAt = await page.evaluate(() => {
    const record = (globalThis as unknown as { corpusMountRecord: BrowserRecord }).corpusMountRecord;
    record.tasks.length = 0;
    record.firstRow = -1;
    record.indexBuilds.length = 0;
    record.indexAdds = 0;
    record.slices.length = 0;
    return performance.now();
  });
  await page.locator(navSelector).first().click();
  if (options.bodies) {
    await page.locator('[data-walk="corpus-tree-row"]').first().waitFor({ timeout: 90_000 });
    beginPacedBodies(runtime.state);
  }
  await page.getByText("2000 of 2000", { exact: true }).waitFor({ timeout: 90_000 });
  await page.waitForTimeout(options.bodies ? arrivalWindowMilliseconds : 500);
  const profile = session === undefined
    ? undefined
    : (await session.send("Profiler.stop") as unknown as { profile: CpuProfile }).profile;
  await session?.detach();
  const record = await page.evaluate(
    () => (globalThis as unknown as { corpusMountRecord: BrowserRecord }).corpusMountRecord,
  );
  const profileOffset = profile === undefined ? 0 : clickAt - profile.startTime / 1_000;
  return {
    firstRowAfterClick: Math.round(record.firstRow - clickAt),
    indexBuildsAfterClick: record.indexBuilds.map((buildAt) => Math.round(buildAt - clickAt)),
    indexAdds: record.indexAdds,
    slicePostingUpdates: record.slices.map((slice) => slice.postingUpdates),
    longTasks: record.tasks
      .filter((task) => task.start >= clickAt)
      .map((task) => ({
        startAfterClick: Math.round(task.start - clickAt),
        duration: Math.round(task.duration),
        selfFrames: profile === undefined
          ? []
          : topSelfFrames(profile, profileOffset, task.start, task.start + task.duration),
      })),
  };
}

async function printMeasurements(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "3" },
      bodies: { type: "boolean", default: false },
      unminified: { type: "boolean", default: false },
    },
  });
  const runtime = await startCorpusMountRuntime({ minify: !values.unminified });
  try {
    for (let runIndex = 0; runIndex < Number(values.runs); runIndex += 1) {
      resetCorpusMountState(runtime.state, values.bodies ? corpusMountPacedBodyCount : 0);
      const page = await openSignedInFleet(runtime);
      const measurement = await measureCorpusClick(runtime, page, { bodies: values.bodies, profile: true });
      await page.close();
      const durations = measurement.longTasks.map((task) => task.duration);
      process.stdout.write(
        `run ${String(runIndex)}: first row +${String(measurement.firstRowAfterClick)} ms, `
        + `${String(durations.length)} long tasks, max ${String(Math.max(0, ...durations))} ms, `
        + `total ${String(durations.reduce((sum, duration) => sum + duration, 0))} ms\n`,
      );
      for (const task of measurement.longTasks) {
        process.stdout.write(`  +${String(task.startAfterClick)} ms  ${String(task.duration)} ms  ${task.selfFrames.join("; ")}\n`);
      }
    }
  } finally {
    await stopCorpusMountRuntime(runtime);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await printMeasurements();
}
