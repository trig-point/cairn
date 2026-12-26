import assert from "node:assert/strict";
import { createElement, isValidElement, type ComponentType, type ReactElement, type ReactNode } from "react";
import test, { before } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SavedLaneTemplatesProps } from "../src/features/spawn/components/SavedLaneTemplates.tsx";
import { laneTemplatesResponseSchema } from "@cairn/contract";
import { AGENT_NAME_MAX_LENGTH } from "../src/shared/agentNameInput.ts";
import { spawnSubmitStep } from "../src/features/spawn/bypass.ts";
import { draftFromTemplate, emptySpawnDraft, SpawnStateStore, templateFromDraft, updateSpawnDraft } from "../src/features/spawn/state.ts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

type PanelProps = SavedLaneTemplatesProps & { onStart?: () => void; onSave?: () => void };
type ActionsProps = Parameters<typeof import("../src/features/spawn/components/SavedLaneTemplates.tsx").TemplateActions>[0];
let panelModule!: { SavedLaneTemplates: ComponentType<PanelProps>; TemplateActions: (props: ActionsProps) => ReactNode };

before(async () => {
  [panelModule] = await loadWebSsrModules([
    "/src/features/spawn/components/SavedLaneTemplates.tsx",
  ]) as [typeof panelModule];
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
  const draft = draftFromTemplate({ id: "Box Dev", machine: "box", kind: "claude", folder: "/dev", model: "opus", effort: "xhigh" });
  assert.deepEqual(draft, { ...emptySpawnDraft, machine: "box", name: "box-dev", kind: "claude", workingDirectory: "/dev", model: "opus", effort: "xhigh", numberTakenName: true });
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

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props["children"] as ReactNode)];
}

void test("a saved setup offers rename and delete only when wired, and delete asks once before it deletes", () => {
  const templates = [{ id: "misc", kind: "codex" as const, folder: "/dev" }];
  const wired = render({ templates, isLoading: false, isError: false, onRename: () => undefined, onDelete: () => undefined });
  assert.match(wired, />Rename<[^]*>Delete</u);
  assert.doesNotMatch(render({ templates, isLoading: false, isError: false }), /Rename|Delete/u);
  assert.match(render({ templates: [], isLoading: false, isError: false, onDelete: () => undefined }), /^(?![^]*<button)[^]*No saved templates/u);

  const calls: string[] = [];
  let step: ActionsProps["step"] = { kind: "idle" };
  const press = (label: string): void => {
    const shown = elements(panelModule.TemplateActions({
      id: "misc", step, disabled: false, onStep: (next) => { step = next; },
      onRename: (id, to) => calls.push(`rename ${id} ${to}`), onDelete: (id) => calls.push(`delete ${id}`),
    })).find((element) => element.type === "button" && element.props["children"] === label);
    assert.ok(shown, label);
    const onClick = shown.props["onClick"] as (() => void) | undefined;
    onClick?.();
  };
  press("Delete");
  assert.deepEqual(calls, []);
  press("Cancel");
  press("Delete");
  press("Delete");
  assert.deepEqual(calls, ["delete misc"]);
});

void test("a second saved start takes over from a waiting one, and a confirmed start still reports its name", () => {
  const store = new SpawnStateStore();
  const saved = draftFromTemplate({ id: "misc", kind: "codex", folder: "/dev", machine: "mac" });
  const offer = (requestId: string) => {
    const startId = store.get(requestId)?.startId ?? assert.fail("managed start");
    store.receive({ type: "agent.spawn.placement", requestId, status: "confirm",
      offer: { nodeId: "mac", startId, kind: "codex", route: { label: "Own login", revision: "a".repeat(64) } } });
  };
  // A start that already ended is not listed beside a later one.
  assert.ok(store.prepareRequest(updateSpawnDraft(saved, "name", "earlier"), "earlier"));
  store.receive({ type: "error", requestId: "earlier", code: "spawn-failed", message: "Start failed" });
  assert.ok(store.prepareRequest(saved, "waiting"));
  offer("waiting");
  const second = store.prepareRequest(saved, "first");
  assert.equal(second?.type === "agent.spawn.managed" ? second.numberTakenName : undefined, true);
  offer("first");
  assert.ok(store.prepareRequest(saved, "confirmed", "first"));
  assert.ok(store.prepareRequest(saved, "latest"), "a confirmed start does not block the next setup");
  // A typed start still waits its turn.
  assert.equal(store.prepareRequest(updateSpawnDraft(saved, "name", "typed"), "typed"), undefined);
  assert.deepEqual(store.startsBeside("latest").map((record) => record.requestId), ["confirmed"]);
  store.receive({ type: "agent.spawned", requestId: "confirmed", nodeId: "mac", agentId: "agent-a", name: "misc-2", paneId: "pane",
    occurrenceId: "0e9b2c3a-0000-4000-8000-000000000001", parentAgentId: null, sessionId: "session" });
  assert.deepEqual(store.startsBeside("latest").map(({ status, name }) => [status, name]), [["acknowledged", "misc-2"]]);
});
