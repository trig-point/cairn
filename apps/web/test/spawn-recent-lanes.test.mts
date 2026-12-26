import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { RecentClosedLane } from "@cairn/contract";
import type { RecentlyClosedLanesProps } from "../src/features/spawn/components/RecentlyClosedLanes.tsx";
import { draftFromRecentLane, emptySpawnDraft, recentFolderChoices, recentLanesView, recentLanesRefreshKey, updateSpawnDraft } from "../src/features/spawn/state.ts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const SESSION = "2186538d-088b-422f-986e-e12c20b01aaf";
let panelModule!: { RecentlyClosedLanes: ComponentType<RecentlyClosedLanesProps> };

before(async () => {
  [panelModule] = await loadWebSsrModules([
    "/src/features/spawn/components/RecentlyClosedLanes.tsx",
  ]) as [{ RecentlyClosedLanes: ComponentType<RecentlyClosedLanesProps> }];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

void test("draftFromRecentLane fills machine, kind, folder, and resume session atomically and never sets bypass", () => {
  const geminiLane: RecentClosedLane = {
    name: "neon", machine: "workstation", kind: "gemini", endedAt: "2026-12-09T12:00:00.000Z",
    workingDirectory: "/work/repo", sessionId: SESSION, model: "gemini-2.5", effort: "high",
  };
  assert.deepEqual(draftFromRecentLane(geminiLane), {
    machine: "workstation", name: "neon", kind: "gemini", workingDirectory: "/work/repo",
    parentAgentId: null, parentNodeId: null, model: "gemini-2.5", effort: "high", resumeSessionId: SESSION,
  });
  const museLane: RecentClosedLane = {
    name: "muse-lane", machine: "box-a", kind: "muse", endedAt: null,
    workingDirectory: null, sessionId: SESSION, model: null, effort: "ultra",
  };
  const museDraft = draftFromRecentLane(museLane);
  assert.equal(museDraft.resumeSessionId, undefined);
  assert.equal(museDraft.bypass, undefined);
  assert.equal(museDraft.workingDirectory, "");
});

void test("RecentlyClosedLanes renders plain empty, error, and lane row copy", () => {
  const render = (props: RecentlyClosedLanesProps) => renderToStaticMarkup(createElement(panelModule.RecentlyClosedLanes, props));
  const empty = render({ lanes: [], isLoading: false, isError: false, onSelect: () => undefined });
  assert.match(empty, /Recently closed/u);
  assert.match(empty, /No closed lanes yet/u);
  const failed = render({ lanes: undefined, isLoading: false, isError: true, onSelect: () => undefined });
  assert.match(failed, /Could not load/u);
  const filled = render({
    lanes: [{ name: "worker-1", machine: "box-a", kind: "claude", endedAt: "2026-12-09T12:00:00.000Z", workingDirectory: "/work", sessionId: SESSION, model: null, effort: null }],
    isLoading: false, isError: false, onSelect: () => undefined,
  });
  assert.match(filled, /worker-1/u);
  assert.match(filled, /box-a/u);
  assert.match(filled, /claude/u);
});

void test("recentLanesRefreshKey tracks late session binding and RecentlyClosedLanes hides clickable rows while loading", () => {
  const beforeBind = recentLanesRefreshKey([{ machine: "box-a", occurrenceId: "occ-1", sessionId: null }]);
  const afterBind = recentLanesRefreshKey([{ machine: "box-a", occurrenceId: "occ-1", sessionId: SESSION }]);
  assert.notEqual(beforeBind, afterBind);
  const loadingWithStaleRows = renderToStaticMarkup(createElement(panelModule.RecentlyClosedLanes, {
    lanes: [{ name: "worker-1", machine: "box-a", kind: "claude", endedAt: "2026-12-09T12:00:00.000Z", workingDirectory: "/work", sessionId: SESSION, model: null, effort: null }],
    isLoading: true, isError: false, onSelect: () => undefined,
  }));
  assert.match(loadingWithStaleRows, /Loading\.\.\./u);
  assert.equal(loadingWithStaleRows.includes("<button"), false);
});

void test("RecentlyClosedLanes shows a closed Muse row with no reopen button or extra copy", () => {
  const markup = renderToStaticMarkup(createElement(panelModule.RecentlyClosedLanes, {
    lanes: [
      { name: "worker-1", machine: "box-a", kind: "claude", endedAt: "2026-12-09T12:00:00.000Z", workingDirectory: "/work", sessionId: SESSION, model: null, effort: null },
      { name: "muse-lane", machine: "box-a", kind: "muse", endedAt: "2026-12-09T12:00:00.000Z", workingDirectory: "/work", sessionId: null, model: null, effort: null },
    ],
    isLoading: false, isError: false, onSelect: () => undefined,
  }));
  assert.match(markup, /muse-lane/u);
  assert.match(markup, /muse/u);
  assert.equal((markup.match(/<button/gu) ?? []).length, 1);
  assert.equal(/<button[^>]*>[^]*muse-lane[^]*<\/button>/u.test(markup), false);
});

void test("choosing a Claude or Codex conversation empties model and effort, and a Gemini one keeps them", () => {
  const lane = { name: "lane", machine: "box-a", endedAt: null, workingDirectory: "/work", sessionId: SESSION, model: "opus", effort: "high" as const };
  for (const [kind, kept] of [["claude", ["", ""]], ["codex", ["", ""]], ["gemini", ["opus", "high"]]] as const) {
    const recent = draftFromRecentLane({ ...lane, kind });
    const chosen = updateSpawnDraft({ ...emptySpawnDraft, kind, model: "opus", effort: "high" }, "resume", SESSION);
    assert.deepEqual([[recent.model, recent.effort], [chosen.model, chosen.effort]], [kept, kept], kind);
  }
});

void test("recent folder choices use only the selected machine and fill remaining slots in fleet order", () => {
  const agents = [
    { machine: "box-b", cwd: "/other" },
    { machine: "box-a", cwd: "/live-second" },
    { machine: "box-a", cwd: "/known" },
    { machine: "box-a", cwd: "/live-first" },
    { machine: "box-a", cwd: "/last-slot" },
    { machine: "box-a", cwd: "/over-limit" },
  ];
  const folders = { "box-a": ["/known", "/previous"] };
  assert.deepEqual(recentFolderChoices("box-a", folders, agents), ["/known", "/previous", "/live-second", "/live-first", "/last-slot"]);
  assert.deepEqual(recentFolderChoices("box-b", folders, agents), ["/other"]);
  assert.deepEqual(recentFolderChoices("box-c", folders, agents), []);
  assert.deepEqual(recentFolderChoices("box-a", undefined, agents), []);
  assert.deepEqual(recentFolderChoices("box-a", { "box-a": ["C:/Work/Folder/", "/work/Name"] }, [
    { machine: "box-a", cwd: "c:\\work\\folder" }, { machine: "box-a", cwd: "/work/name" },
  ]), ["C:/Work/Folder/", "/work/Name", "/work/name"]);
});

void test("Recently closed locks the old rows during a refresh", () => {
  const data = { lanes: [], folders: { workstation: ["/work/project"] } };
  const pending = { data, isError: false, isFetching: true, isPending: false };
  assert.deepEqual(recentLanesView(pending), {
    lanes: data.lanes, folders: data.folders, isLoading: true, isError: false,
  });
  assert.equal(recentLanesView({ ...pending, isFetching: false }).isLoading, false);
  assert.equal(recentLanesView({ ...pending, isError: true }).folders, undefined);
});
