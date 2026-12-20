#!/usr/bin/env node
import assert from "node:assert/strict";
import { expect as playwrightExpect } from "@playwright/test";
import { test } from "../support/fixtures.mts";
import { HANG_CEILING_MS } from "../support/processes.mts";

const expect = playwrightExpect.configure({ timeout: HANG_CEILING_MS });

void test("journey: an owned agent screen stays owned after a reload and after its socket redials @smoke", async ({ harness, journeyBrowser }) => {
  const { agent, page, spawn } = journeyBrowser;
  // The page keeps its own sockets so the journey can drop them the way a network blip would.
  await page.addInitScript(() => {
    const sockets: WebSocket[] = [];
    (globalThis as unknown as { journeySockets: WebSocket[] }).journeySockets = sockets;
    globalThis.WebSocket = new Proxy(globalThis.WebSocket, {
      construct(target, argumentList: ConstructorParameters<typeof WebSocket>) {
        const socket = new target(...argumentList);
        sockets.push(socket);
        return socket;
      },
    });
  });
  await spawn.startLane(harness.plane!.members[0]!, "journey-ownership");
  const header = page.locator('[data-walk="agent-identity"]').first();
  const composer = page.getByRole("combobox", { name: "Message to the agent" });
  const send = page.locator('[data-walk="agent-send"]');
  // Takeover lives on the composer button, so an owned, usable screen shows an enabled box and a "Send" button.
  const expectOwned = async (step: string): Promise<void> => {
    await expect(header, `${step} must come back owned`).toHaveAttribute("data-lease-state", "yours");
    await expect(composer, `${step} must leave the message box usable`).toBeEnabled();
    await expect(send, `${step} must need no take-over step`).toHaveText("Send");
  };
  await expectOwned("The new lane");

  await agent.reload("journey-ownership");
  await expectOwned("A reload");

  const redialed = page.waitForEvent("websocket");
  const closed = await page.evaluate(() => {
    const open = (globalThis as unknown as { journeySockets: WebSocket[] }).journeySockets.filter((socket) => socket.readyState === WebSocket.OPEN);
    for (const socket of open) socket.close(4000, "journey ownership redial");
    return open.length;
  });
  assert.ok(closed > 0, "The redial step must close at least one open socket");
  await expect(header, "Closing the sockets must drop ownership until the redial").not.toHaveAttribute("data-lease-state", "yours");
  await redialed;
  await expectOwned("A socket redial");
});
