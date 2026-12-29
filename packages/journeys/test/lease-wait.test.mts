#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseClientMessage, parseServerMessage, type ClientMessage, type LeaseGrantedMessage } from "@cairn/contract";
import type { Page } from "playwright";
import { AgentPage } from "../pages/agent.mts";
import { test } from "../support/fixtures.mts";
import type { JourneyHarness } from "../support/harness.mts";
import { bounded } from "../support/processes.mts";

const leaseTtlMilliseconds = 5_000;
const passphrase = `journey-${randomUUID()}`;
test.use({ leaseTtlMilliseconds, passphrase });

type SessionGrant = Extract<LeaseGrantedMessage, { sessionId: string }>;

function leaseGrants(page: Page, signal: AbortSignal) {
  const grants: SessionGrant[] = [];
  const listeners = new Set<() => void>();
  page.on("websocket", (socket) => socket.on("framereceived", ({ payload }) => {
    if (typeof payload !== "string" || !payload.includes('"lease.granted"')) return;
    const message = parseServerMessage(JSON.parse(payload));
    if (message.type !== "lease.granted" || !("sessionId" in message)) return;
    grants.push(message);
    for (const listener of listeners) listener();
  }));
  const wait = async (accept: (grant: SessionGrant) => boolean): Promise<SessionGrant> => {
    let check: () => void = () => undefined;
    try {
      return await bounded(new Promise<SessionGrant>((resolve) => {
        check = () => { const grant = grants.find(accept); if (grant !== undefined) resolve(grant); };
        listeners.add(check);
        check();
      }), signal);
    } finally {
      listeners.delete(check);
    }
  };
  return wait;
}

const runFile = promisify(execFile);

async function startInputSession(harness: JourneyHarness): Promise<string> {
  const nodeId = harness.plane!.members[0]!;
  const home = harness.daemonHomes.get(nodeId);
  const env = harness.environments.find((environment) => environment.HOME === home);
  assert.ok(home && env);
  const herdr = (...args: string[]) => runFile(join(harness.root, "bin", "herdr"), args, { env, signal: harness.signal, windowsHide: true });
  const workspace = await herdr("workspace", "create", "--cwd", home, "--no-focus");
  const paneId = (JSON.parse(workspace.stdout) as { result: { root_pane: { pane_id: string } } }).result.root_pane.pane_id;
  // A scratch shell gives both browsers a known input target.
  await symlink("/bin/bash", join(home, "claude"));
  await herdr("pane", "run", paneId, `stty -echo && ./claude -c 'printf "ready\\n"; while IFS= read -r line; do printf "%s\\n" "$line"; done'`);
  await herdr("pane", "wait-output", paneId, "--regex", "^ready$");
  const sessionId = randomUUID();
  await herdr("pane", "report-agent-session", "--source", "herdr:claude", "--agent", "claude", "--agent-session-id", sessionId, paneId);
  await harness.client!.wait((message) => message.type === "agent.state" && message.sessionId === sessionId, "Scratch input session not listed");
  return sessionId;
}

async function openTerminal(page: Page, agent: AgentPage, harness: JourneyHarness, sessionId: string): Promise<void> {
  const { origin, code } = await harness.localCode();
  await page.goto(origin);
  await page.getByLabel("Code", { exact: true }).fill(code);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((location) => location.pathname === "/");
  await page.goto(`${origin}/agents/${encodeURIComponent(sessionId)}`);
  await agent.showTerminal();
  await agent.waitForTerminalText("ready");
}

async function typeInTerminal(page: Page, marker: string): Promise<void> {
  await page.bringToFront();
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.insertText(marker);
  await page.keyboard.press("Enter");
}

void test("journey 12: the first browser renews its input and a second browser takes over by typing @smoke", async ({ harness, journeyBrowser }) => {
  const { page, agent } = journeyBrowser;
  const grantWhere = leaseGrants(page, harness.signal);
  const sent: ClientMessage[] = [];
  page.on("websocket", (socket) => socket.on("framesent", ({ payload }) => {
    if (typeof payload !== "string") return;
    const frame: unknown = JSON.parse(payload);
    if (typeof frame !== "object" || frame === null || !("type" in frame)) return;
    if (frame.type === "lease.claim" || frame.type === "lease.renew" || frame.type === "session.input") sent.push(parseClientMessage(frame));
  }));
  const sessionId = await startInputSession(harness);
  const browser = page.context().browser();
  assert.ok(browser);
  const sibling = await browser.newPage();
  try {
    const siblingGrant = leaseGrants(sibling, harness.signal);
    const siblingAgent = new AgentPage(sibling);
    await page.clock.install();
    await openTerminal(page, agent, harness, sessionId);
    await openTerminal(sibling, siblingAgent, harness, sessionId);
    await typeInTerminal(page, "journey-first-browser");
    await agent.waitForTerminalText("journey-first-browser");
    const first = await grantWhere((grant) => grant.sessionId === sessionId);
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 250));
    const startingClaims = sent.filter((frame) => frame.type === "lease.claim").length;
    const initialExpiry = Date.parse(first.expiresAt);
    const renewalStep = Math.floor(leaseTtlMilliseconds / 3);
    let expiresAt = initialExpiry;
    for (let elapsed = renewalStep; elapsed <= leaseTtlMilliseconds + renewalStep; elapsed += renewalStep) {
      await harness.setLeaseClock(initialExpiry - leaseTtlMilliseconds + elapsed);
      await page.clock.runFor(renewalStep);
      const renewal = await grantWhere((grant) => grant.sessionId === first.sessionId && grant.epoch === first.epoch
        && Date.parse(grant.expiresAt) > expiresAt);
      expiresAt = Date.parse(renewal.expiresAt);
    }
    // The same epoch outlives the original deadline only if the first browser kept renewing it.
    assert.ok(expiresAt > initialExpiry + leaseTtlMilliseconds);
    await page.clock.resume();
    await typeInTerminal(page, "journey-first-browser-renewed");
    await agent.waitForTerminalText("journey-first-browser-renewed");
    assert.ok(sent.some((frame) => frame.type === "lease.renew" && frame.epoch === first.epoch));
    assert.equal(sent.filter((frame) => frame.type === "lease.claim").length, startingClaims);
    const input = sent.find((frame) => frame.type === "session.input" && frame.data === "journey-first-browser-renewed");
    assert.ok(input?.type === "session.input", "Held input frame missing");
    assert.equal(input.epoch, first.epoch);
    assert.equal(input.takeover, undefined);

    assert.ok(await page.locator('[data-walk="agent-identity"][data-lease-state="yours"]').first().isVisible(), "The first browser must still hold input");
    await typeInTerminal(sibling, "journey-second-browser");
    const takeover = await siblingGrant((grant) => grant.sessionId === sessionId && grant.epoch > first.epoch);
    assert.notEqual(takeover.ownerId, first.ownerId);
    await siblingAgent.waitForTerminalText("journey-second-browser");
  } finally {
    await sibling.close();
  }
});
