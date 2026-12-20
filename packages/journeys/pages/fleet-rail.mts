import type { Locator, Page } from "playwright";

export class FleetRail {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  private group(name: string): Locator {
    return this.page.getByRole("region", { name, exact: true });
  }

  private lane(name: string): Locator {
    return this.page.locator(`[data-agent-name=${JSON.stringify(name)}]`);
  }

  async createGroup(name: string): Promise<void> {
    await this.page.getByRole("button", { name: "Menu", exact: true }).click();
    await this.page.getByRole("menuitem", { name: "New group", exact: true }).click();
    const field = this.page.getByRole("textbox", { name: "Group name", exact: true });
    await field.fill(name);
    await field.press("Enter");
    await this.group(name).waitFor();
  }

  async moveLane(name: string, groupName: string): Promise<void> {
    await this.lane(name).click({ button: "right" });
    await this.page.getByRole("menuitem", { name: `Move to ${groupName}`, exact: true }).click();
  }

  async waitForLane(name: string, groupName: string): Promise<void> {
    await this.group(groupName).locator(this.lane(name)).waitFor();
  }

  async expandGroup(name: string): Promise<void> {
    const header = this.group(name).locator("[data-rail-group-header]");
    await header.waitFor();
    if (await header.getAttribute("aria-expanded") === "false") await header.click();
  }

  async waitForLaneRow(name: string, state: "attached" | "detached"): Promise<void> {
    await this.page.locator(`[data-walk="agent-list-row"][data-agent-name=${JSON.stringify(name)}]`).waitFor({ state });
  }

  async laneCount(name: string, groupName?: string): Promise<number> {
    const lane = this.lane(name);
    return (groupName === undefined ? lane : this.group(groupName).locator(lane)).count();
  }
}
