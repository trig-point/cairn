import type { Page } from "playwright";

export class CorpusPage {
  private readonly page: Page;
  private readonly origin: string;

  constructor(page: Page, origin: string) { this.page = page; this.origin = origin; }

  async openInbox(): Promise<void> { await this.page.goto(`${this.origin}/corpus/inbox`); }
  async openLibrary(): Promise<void> { await this.page.goto(`${this.origin}/corpus`); }
  async read(title: string): Promise<void> { await this.page.getByText(title, { exact: true }).first().click(); }
  async promote(): Promise<void> { await this.page.getByRole("button", { name: "Promote", exact: true }).click(); }
  async waitForBody(text: string): Promise<void> { await this.page.getByText(text, { exact: true }).waitFor(); }
  async waitForEmptyInbox(): Promise<void> { await this.page.getByText("Nothing staged.", { exact: false }).waitFor(); }
}
