import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SavedLaneTemplatesProps } from "../src/features/spawn/components/SavedLaneTemplates.tsx";
import { laneTemplatesResponseSchema } from "@cairn/contract";
import { AGENT_NAME_MAX_LENGTH } from "../src/shared/agentNameInput.ts";
import { spawnSubmitStep } from "../src/features/spawn/bypass.ts";
import { draftFromTemplate, emptySpawnDraft, templateFromDraft } from "../src/features/spawn/state.ts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

type PanelProps = SavedLaneTemplatesProps & { onStart?: () => void; onSave?: () => void };
let panelModule!: { SavedLaneTemplates: ComponentType<PanelProps> };

before(async () => {
  [panelModule] = await loadWebSsrModules([
    "/src/features/spawn/components/SavedLaneTemplates.tsx",
  ]) as [{ SavedLaneTemplates: ComponentType<PanelProps> }];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const render = (props: PanelProps): string => renderToStaticMarkup(createElement(panelModule.SavedLaneTemplates, props));

void test("SavedLaneTemplates shows plain loading, error and empty copy", () => {
  assert.match(render({ templates: undefined, isLoading: true, isError: false }), /Templates[^]*Loading\.\.\./u);
  assert.match(render({ templates: undefined, isLoading: false, isError: true }), /role="alert">Could not load</u);
  assert.match(render({ templates: [], isLoading: false, isError: false }), /No saved templates/u);
});

void test("SavedLaneTemplates makes a template with a type and folder one click, and offers Save only when wired", () => {
  const templates = [{ id: "m5-dev", machine: "box-a", kind: "claude" as const, folder: "/work/dev", effort: "medium" as const }, { id: "bare" }];
  const listOnly = render({ templates, isLoading: false, isError: false });
  for (const text of ["m5-dev", "box-a", "claude", "/work/dev", "bare"]) assert.match(listOnly, new RegExp(text, "u"));
  assert.equal(/<button|<input/u.test(listOnly), false);
  const wired = render({ templates, isLoading: false, isError: false, onStart: () => undefined, onSave: () => undefined });
  assert.equal(wired.match(/title="Start a lane"/gu)?.length, 1);
  assert.match(wired, /Save template/u);
});

void test("draftFromTemplate fills the form with the template's exact name; templateFromDraft needs a type and folder", () => {
  const draft = draftFromTemplate({ id: "M5 Dev", machine: "m5", kind: "claude", folder: "/dev", model: "opus", effort: "xhigh" });
  assert.deepEqual(draft, { ...emptySpawnDraft, machine: "m5", name: "m5-dev", kind: "claude", workingDirectory: "/dev", model: "opus", effort: "xhigh" });
  assert.equal(draftFromTemplate({ id: "x", kind: "codex", folder: "/dev" }).name, "x");
  assert.equal(draftFromTemplate({ id: "9", kind: "codex", folder: "/dev" }).name, "lane");
  assert.equal(draftFromTemplate({ id: "x".repeat(200), kind: "codex", folder: "/dev" }).name, "x".repeat(AGENT_NAME_MAX_LENGTH));
  assert.equal(templateFromDraft("m5-dev", { ...draft, workingDirectory: " " }), undefined);
  assert.deepEqual(templateFromDraft("m5-dev", { ...draft, machine: "" }), { id: "m5-dev", kind: "claude", folder: "/dev", model: "opus", effort: "xhigh" });
});

void test("a template saved with bypass on starts with bypass on, and one saved without bypass still loads with it off", () => {
  const saved = templateFromDraft("risky", { ...emptySpawnDraft, kind: "codex", workingDirectory: "/dev", bypass: true });
  assert.deepEqual(saved, { id: "risky", kind: "codex", folder: "/dev", bypass: true });
  assert.equal(saved === undefined ? undefined : draftFromTemplate(saved).bypass, true);
  assert.equal(templateFromDraft("plain", { ...emptySpawnDraft, kind: "codex", workingDirectory: "/dev", bypass: false })?.bypass, undefined);
  const older = laneTemplatesResponseSchema.parse({ templates: [{ id: "m5-dev", kind: "claude", folder: "/dev" }] }).templates[0];
  assert.ok(older !== undefined);
  assert.equal("bypass" in draftFromTemplate(older), false);
  assert.equal(spawnSubmitStep(draftFromTemplate({ ...older, bypass: true }), false), "confirm");
  assert.equal(spawnSubmitStep(draftFromTemplate(older), false), "send");
});
