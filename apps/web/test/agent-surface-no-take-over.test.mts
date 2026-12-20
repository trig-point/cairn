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
let surfaceStories!: Record<StoryName, { args: AgentSurfaceProps }>;

before(async function loadSurface() {
  [surfaceModule, surfaceStories] = await loadWebSsrModules([
    "/src/features/agent/components/AgentSurface.tsx",
    "/src/features/agent/components/AgentSurface.stories.tsx",
  ]) as [typeof surfaceModule, typeof surfaceStories];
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
