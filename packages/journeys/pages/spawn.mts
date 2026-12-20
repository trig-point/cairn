import type { Page } from "playwright";
import { AgentPage } from "./agent.mts";

type LaneOptions = { kind?: "claude" | "codex"; directory?: string; onSubmitted?: () => void; onWait?: (wait: "name" | "idle" | "composer") => void };

export class SpawnPage {
  private readonly page: Page;
  private readonly baseUrl: string;

  constructor(page: Page, baseUrl: string) {
    this.page = page;
    this.baseUrl = baseUrl;
  }

  async startLane(nodeId: string, name: string, settled = true, options: LaneOptions = {}): Promise<void> {
    await this.page.goto(`${this.baseUrl}/agents/new`);
    await this.describeLane(nodeId, name, options.kind);
    await this.page.locator("#spawn-working-directory").fill(options.directory ?? ".");
    await this.page.locator("#spawn-working-directory").blur();
    await this.submit(name, settled, options);
  }

  async startLaneFromMenu(nodeId: string, name: string, folder: string): Promise<void> {
    await this.page.goto(this.baseUrl);
    await this.page.locator('[data-walk="app-menu"]').click();
    await this.page.locator('[data-walk="spawn-nav"]').click();
    await this.page.getByRole("heading", { name: "Spawn an agent", exact: true }).waitFor();
    await this.describeLane(nodeId, name);
    await this.page.locator("#spawn-working-directory").fill("");
    await this.page.getByRole("button", { name: "browse", exact: true }).click();
    await this.page.locator('[data-walk="spawn-working-directory-row"]').filter({ hasText: folder }).click();
    await this.page.locator('[data-walk="spawn-working-directory-current"]').filter({ hasText: folder }).waitFor();
    await this.page.locator('[data-walk="spawn-working-directory-choose"]').click();
    await this.submit(name, true);
  }

  private async describeLane(nodeId: string, name: string, kind: "claude" | "codex" = "claude"): Promise<void> {
    await this.page.locator("#spawn-machine").selectOption(nodeId);
    await this.page.locator("#spawn-name").fill(name);
    await this.page.locator("#spawn-kind").selectOption(kind);
  }

  private async submit(name: string, settled: boolean, options: LaneOptions = {}): Promise<void> {
    await this.page.locator('[data-walk="spawn-submit"]').click();
    await this.page.getByRole("button", { name: "Confirm and start", exact: true }).click();
    options.onSubmitted?.();
    const agent = new AgentPage(this.page);
    options.onWait?.("name");
    await agent.waitForName(name);
    if (settled) { options.onWait?.("idle"); await agent.waitForIdle(); }
    options.onWait?.("composer");
    await agent.waitForComposer();
  }
}

/** What the page showed when a wait ran out: its path, status words, send outcome and alert text, for the installed browser's safe failure line. */
export async function spawnPageSnapshot(page: Page, pendingWait: string): Promise<string> {
  const statuses = new Set<string>();
  for (const badge of await page.locator("[data-agent-status]").all()) statuses.add(await badge.getAttribute("data-agent-status", { timeout: 1_000 }) ?? "");
  const texts = async (selector: string) => (await page.locator(selector).allTextContents()).map(text => text.replace(/\s+/gu, " ").trim()).filter(Boolean);
  // The send outcome is a status line, not an alert, so it is read on its own; it is the sidecar's verdict on an unconfirmed prompt.
  const [sends, alerts] = [await texts("[data-send-outcome-line]"), await texts('[role="alert"]')];
  // The line's title holds the machine's error message, which names the refusal; the router code itself is not on the page.
  const details: string[] = [];
  for (const line of await page.locator("[data-send-outcome-line]").all()) {
    // A line that re-renders away mid-read loses its detail, not the whole snapshot.
    const title = (await line.getAttribute("title", { timeout: 1_000 }).catch(() => null))?.replace(/\s+/gu, " ").trim();
    if (title && !sends.includes(title)) details.push(title);
  }
  const detail = details.length === 0 ? "" : ` (${details.join(" | ").slice(0, 200)})`;
  return `pending wait: ${pendingWait}; path: ${new URL(page.url()).pathname}; status: ${[...statuses].filter(Boolean).join(",") || "none"}; send: ${sends.join(" | ").slice(0, 100) || "none"}${detail}; alert: ${alerts.join(" | ").slice(0, 200) || "none"}`;
}
