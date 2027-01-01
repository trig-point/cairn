import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { AgentSurfaceProps } from "../src/features/agent/components/AgentSurface.tsx";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

type LeaseStoryName = "LeaseHeldBySomeoneElse" | "LeaseUnclaimed" | "LeaseStaleOwner" | "LeaseClaimPending" | "LeaseYours";
type StoryName = LeaseStoryName | "QuestionAnswerChanged";
const LEASE_STORIES: readonly LeaseStoryName[] = [
  "LeaseHeldBySomeoneElse",
  "LeaseUnclaimed",
  "LeaseStaleOwner",
  "LeaseClaimPending",
  "LeaseYours",
];

let surfaceModule!: { AgentSurface: ComponentType<AgentSurfaceProps> };
let inputLineModule!: { InputLineNotice: ComponentType<{ inputLine: { rows?: readonly string[]; clearable?: boolean }; onClear?: ((rows: readonly string[]) => Promise<unknown>) | undefined; onChange: () => void }> };
let surfaceStories!: Record<StoryName, { args: AgentSurfaceProps }>;

before(async function loadSurface() {
  [surfaceModule, inputLineModule, surfaceStories] = await loadWebSsrModules([
    "/src/features/agent/components/AgentSurface.tsx",
    "/src/features/agent/components/InputLineNotice.tsx",
    "/src/features/agent/components/AgentSurface.stories.tsx",
  ]) as [typeof surfaceModule, typeof inputLineModule, typeof surfaceStories];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

// Test contract corrected because: CAI-2578 gives every range the phone's composer, whose button reads Send.
void test("no lease state renders a Take over control, and the composer always offers its send", () => {
  for (const storyName of LEASE_STORIES) {
    const markup = renderToStaticMarkup(createElement(surfaceModule.AgentSurface, surfaceStories[storyName].args));
    assert.doesNotMatch(markup, /Take over|Taking over|to type\./u, storyName);
    assert.match(markup, /<button[^>]*data-walk="agent-send"[^>]*type="submit"[^>]*>Send<\/button>/u, storyName);
    assert.doesNotMatch(markup, /<textarea[^>]*id="agent-send-prompt"[^>]*disabled=""/u, `${storyName} composer is disabled`);
  }
});

void test("the question form takes an answer from a tab that does not hold the agent: sending claims control", () => {
  const question = { id: "question-1" };
  for (const storyName of ["LeaseHeldBySomeoneElse", "LeaseUnclaimed"] as const) {
    const markup = renderToStaticMarkup(createElement(surfaceModule.AgentSurface, {
      ...surfaceStories[storyName].args,
      question,
    }));
    assert.match(markup, /data-walk="agent-answer-composer"/u, `${storyName} shows no question form`);
    assert.doesNotMatch(markup, /<textarea[^>]*data-walk="agent-answer-composer"[^>]*disabled=""/u, `${storyName} answer box is disabled`);
    assert.doesNotMatch(markup, /answer unavailable/u, storyName);
  }
});

void test("the launch line shows the machine name and updates when it changes", () => {
  const props = surfaceStories.LeaseYours.args;
  const render = (name: string) => renderToStaticMarkup(createElement(surfaceModule.AgentSurface, {
    ...props, machineNames: new Map([[props.agent.machine, name]]),
  }));
  assert.match(render("Build host"), /data-agent-launch=""[^>]*>Build host ·/u);
  assert.match(render("New host"), /data-agent-launch=""[^>]*>New host ·/u);
});

void test("the launch line falls back to the node ID when the machine has no name", () => {
  const props = surfaceStories.LeaseYours.args;
  const markup = renderToStaticMarkup(createElement(surfaceModule.AgentSurface, { ...props, machineNames: new Map() }));
  assert.match(markup, /data-agent-launch=""[^>]*>orbit ·/u);
});

void test("a shared machine name leaves the node ID visible", () => {
  const props = surfaceStories.LeaseYours.args;
  const machineNames = new Map([[props.agent.machine, "Build host"], ["other-node", "BUILD HOST"]]);
  const markup = renderToStaticMarkup(createElement(surfaceModule.AgentSurface, { ...props, machineNames }));
  assert.match(markup, /data-agent-launch=""[^>]*>Build host \[orbit\] ·/u);
  const matchingNodeId = new Map([[props.agent.machine, props.agent.machine], ["other-node", "ORBIT"]]);
  const matchingMarkup = renderToStaticMarkup(createElement(surfaceModule.AgentSurface, { ...props, machineNames: matchingNodeId }));
  assert.match(matchingMarkup, /data-agent-launch=""[^>]*>orbit \[orbit\] ·/u);
});

void test("lineage shows the name of the remote parent's machine", () => {
  const props = surfaceStories.LeaseYours.args;
  const agent = { ...props.agent, parentRef: { kind: "name" as const, node: "parent-node", name: "parent-orch" } };
  const machineNames = new Map([["parent-node", "Parent host"]]);
  const markup = renderToStaticMarkup(createElement(surfaceModule.AgentSurface, { ...props, agent, machineNames }));
  assert.match(markup, /data-agent-lineage=""[^>]*>under parent-orch \(Parent host\)/u);
});

void test("the agent page puts a role's symbol before the name, and a lane has none", () => {
  const props = surfaceStories.LeaseYours.args;
  const unparented = { ...props.agent };
  delete unparented.parentRef;
  const page = (role: "director" | "orchestrator" | "lane") =>
    renderToStaticMarkup(createElement(surfaceModule.AgentSurface, { ...props, agent: { ...unparented, role, parentId: null } }));
  const afterName = (word: string, icon: string) => new RegExp(`data-agent-heading=""[\\s\\S]*?</h1>[\\s\\S]*?<span class="order-first[^"]*"><span class="role-mark" title="${word}"><svg[^>]*lucide-${icon}[\\s\\S]*?<span class="sr-only">${word}</span>`, "u");
  assert.match(page("director"), afterName("Director", "crown"));
  assert.match(page("orchestrator"), afterName("Orchestrator", "shield"));
  assert.doesNotMatch(page("director"), /data-agent-lineage/u);
  assert.doesNotMatch(page("lane"), /role-mark/u);
  assert.match(page("lane"), /data-agent-lineage=""[^>]*>no orchestrator<\/p>/u);
});

void test("the degraded feed tooltip shows the machine name", () => {
  const props = surfaceStories.LeaseYours.args;
  const machineFeed = { ...props.machineFeed, feed: "dropped" as const };
  const machineNames = new Map([[machineFeed.machine, "Build host"]]);
  const markup = renderToStaticMarkup(createElement(surfaceModule.AgentSurface, { ...props, machineFeed, machineNames }));
  assert.match(markup, /title="Build host feed dropped[^"]*">Machine feed dropped/u);
});

function assertHeaderCommandRule(label: "Compact" | "New conversation"): void {
  const story = surfaceStories.LeaseYours.args;
  const idle: AgentSurfaceProps["agent"] = { ...story.agent, agentKind: "claude", assignment: "waiting", liveness: "idle", questionId: null, background: false } as unknown as AgentSurfaceProps["agent"];
  const button = (overrides: Partial<AgentSurfaceProps>) => renderToStaticMarkup(createElement(surfaceModule.AgentSurface, {
    ...story, question: null, agent: idle, onCommand: {} as NonNullable<AgentSurfaceProps["onCommand"]>,
    compact: { kind: "available", request: () => Promise.resolve({ outcome: "accepted" }) }, ...overrides,
  } as AgentSurfaceProps)).match(new RegExp(`<button[^>]*>${label}</button>`, "u"))?.[0];
  assert.doesNotMatch(button({}) ?? 'disabled=""', /disabled=""/u);
  assert.match(button({ agent: { ...idle, assignment: "working", liveness: "live" } }) ?? "", /disabled=""/u);
  assert.match(button({ question: surfaceStories.QuestionAnswerChanged.args.question ?? null }) ?? "", /disabled=""/u);
  // A freshly opened page holds nothing, and sending takes control as a message does.
  const unheld = surfaceStories.LeaseUnclaimed.args.leaseState;
  assert.doesNotMatch(button({ leaseState: unheld, takeoverAvailable: true }) ?? 'disabled=""', /disabled=""/u);
  assert.match(button({ leaseState: unheld, takeoverAvailable: false }) ?? "", /disabled=""/u);
  assert.equal(button({ agent: { ...idle, agentKind: "codex" } }), undefined);
  assert.equal(button(label === "Compact" ? { compact: undefined } : { onCommand: undefined }), undefined);
}

void test("Compact stands in the header for Claude and is on only while the agent is idle with no question", () => {
  assertHeaderCommandRule("Compact");
});

void test("New conversation stands beside Compact and is on by the same rule", () => {
  assertHeaderCommandRule("New conversation");
});

const WORKING_DELIVERY_ROWS = [
  ["claude", "working", "win32", false, false, ["Queue", "Send now"], "Queue"],
  ["claude", "working", "darwin", false, false, ["Queue", "Send now"], "Queue"],
  ["claude", "working", "linux", false, false, ["Send"], "Send"],
  ["claude", "working", undefined, false, false, ["Send"], "Send"],
  ["claude", "working", "win32", true, false, ["Send"], "Send"],
  ["claude", "working", "win32", false, true, ["Send"], "Send"],
  ["claude", "waiting", "win32", false, false, ["Send"], "Send"],
  ["codex", "working", "win32", false, false, ["Queue", "Send now"], "Send now"],
  ["codex", "working", "darwin", false, false, ["Queue", "Send now"], "Send now"],
  ["codex", "waiting", "win32", false, false, ["Send"], "Send"],
  ["gemini", "working", "win32", false, false, ["Queue", "Send now"], "Queue"],
  ["gemini", "working", "darwin", false, false, ["Queue", "Send now"], "Queue"],
  ["gemini", "waiting", "win32", false, false, ["Send"], "Send"],
  ["muse", "working", "win32", false, false, ["Send"], "Send"],
  [undefined, "working", "win32", false, false, ["Send"], "Send"],
] as const;

function expectedQueueTooltip(agentKind: (typeof WORKING_DELIVERY_ROWS)[number][0]): string {
  if (agentKind === "claude") return 'title="Queue for next step (Enter)"';
  if (agentKind === "gemini") return 'title="Queue until turn ends (Enter)"';
  return 'title="Queue until turn ends"';
}

function assertWorkingDeliveryRow(story: AgentSurfaceProps, row: (typeof WORKING_DELIVERY_ROWS)[number]): void {
  const [agentKind, assignment, os, background, preSession, expectedButtons, primaryButton] = row;
  const label = `${String(agentKind)}/${assignment}/${String(os)}/bg=${String(background)}/pre=${String(preSession)}`;
  const markup = renderToStaticMarkup(createElement(surfaceModule.AgentSurface, {
    ...story,
    question: null,
    agent: {
      ...story.agent,
      ...(agentKind === undefined ? {} : { agentKind }),
      assignment,
      liveness: assignment === "working" ? "live" : "idle",
      questionId: null,
      sessionId: preSession ? null : story.agent.sessionId,
      ...(background ? { background: true as const } : {}),
    },
    machineFeed: { ...story.machineFeed, feed: "live", ...(os === undefined ? {} : { os }) },
  }));
  const buttonTexts = [...markup.matchAll(/<button[^>]*data-walk="agent-send[^"]*"[^>]*>(.*?)<\/button>/gu)].map((match) => match[1]);
  assert.deepEqual(buttonTexts, [...expectedButtons], label);
  if (expectedButtons.length !== 2) return;
  assert.match(markup, new RegExp(`<button[^>]*data-delivery-default="true"[^>]*>${primaryButton}</button>`, "u"), `${String(agentKind)} default`);
  assert.match(markup, /class="[^"]*flex-wrap[^"]*"[^>]*><button[^>]*data-walk="agent-send/u, `${String(agentKind)} flex-wrap`);
  assert.match(markup, /pointer-coarse:min-h-\[44px\][^>]*pointer-coarse:min-w-\[44px\]/u, `${String(agentKind)} touch target`);
  const nowTitle = agentKind === "codex" ? 'title="Send immediately (Enter)"' : 'title="Send immediately"';
  const queueTitle = expectedQueueTooltip(agentKind);
  assert.ok(markup.includes(nowTitle), `${String(agentKind)} now tooltip: ${nowTitle}`);
  assert.ok(markup.includes(queueTitle), `${String(agentKind)} queue tooltip: ${queueTitle}`);
}

void test("Send now and Queue appear only while working on a proven system, with per-kind Enter default primary", () => {
  const story = surfaceStories.LeaseYours.args;
  for (const row of WORKING_DELIVERY_ROWS) {
    assertWorkingDeliveryRow(story, row);
  }
});

void test("InputLineNotice hides Clear line when clearable is false and shows it otherwise", () => {
  const clearable = renderToStaticMarkup(createElement(inputLineModule.InputLineNotice, {
    inputLine: { rows: ["draft text"] },
    onClear: () => Promise.resolve({ rows: [] }),
    onChange: () => undefined,
  }));
  assert.match(clearable, />Clear line</u);

  const nonClearable = renderToStaticMarkup(createElement(inputLineModule.InputLineNotice, {
    inputLine: { rows: ["draft text"], clearable: false },
    onClear: () => Promise.resolve({ rows: [] }),
    onChange: () => undefined,
  }));
  assert.doesNotMatch(nonClearable, />Clear line</u);
  assert.match(nonClearable, />draft text</u);
});

void test("queued message renders Queued without Sent before transcript receipt, and held renders Send held", () => {
  const story = surfaceStories.LeaseYours.args;
  const queuedMarkup = renderToStaticMarkup(createElement(surfaceModule.AgentSurface, {
    ...story,
    agent: { ...story.agent, agentKind: "claude", assignment: "working", liveness: "live" },
    machineFeed: { ...story.machineFeed, feed: "live", os: "win32" },
    sends: [{
      id: "q-1", requestId: "q-1", kind: "prompt", nodeId: story.agent.machine,
      sessionId: story.agent.sessionId!, text: "queued item", sentAt: "2026-09-03T16:42:00Z", status: "delivered", delivery: "queue",
    }],
  }));
  assert.match(queuedMarkup, /data-send-outcome-line=""[^>]*>Queued</u);
  assert.doesNotMatch(queuedMarkup, /data-send-outcome-line=""[^>]*>Sent</u);

  const seenMarkup = renderToStaticMarkup(createElement(surfaceModule.AgentSurface, {
    ...story,
    agent: { ...story.agent, agentKind: "claude", assignment: "working", liveness: "live" },
    machineFeed: { ...story.machineFeed, feed: "live", os: "win32" },
    sends: [{
      id: "q-1", requestId: "q-1", kind: "prompt", nodeId: story.agent.machine,
      sessionId: story.agent.sessionId!, text: "queued item", sentAt: "2026-09-03T16:42:00Z",
      seenAt: new Date().toISOString(), status: "seen", delivery: "queue",
    }],
  }));
  assert.match(seenMarkup, /data-send-outcome-line=""[^>]*>Sent</u);
  assert.doesNotMatch(seenMarkup, /data-send-outcome-line=""[^>]*>Queued</u);

  const heldMarkup = renderToStaticMarkup(createElement(surfaceModule.AgentSurface, {
    ...story,
    sends: [{
      id: "h-1", requestId: "h-1", kind: "prompt", nodeId: story.agent.machine,
      sessionId: story.agent.sessionId!, text: "held item", sentAt: "2026-09-03T16:42:00Z",
      status: "not-seen", delivery: "queue", deliveryOutcome: "held", deliveryNote: "Prompt not submitted",
    }],
  }));
  assert.match(heldMarkup, /data-send-outcome-line=""[^>]*>Send held</u);
});
