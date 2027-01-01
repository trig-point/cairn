import type { Page } from "playwright";

const ANSWER_CEILING_MS = 45_000;

export class AgentPage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async waitForName(name: string): Promise<void> {
    await this.page.getByRole("heading", { name, exact: true }).waitFor();
  }

  async waitForIdle(): Promise<void> {
    await this.page.locator('[data-agent-status="idle"]').first().waitFor();
  }

  async waitForComposer(): Promise<void> {
    await this.page.getByRole("combobox", { name: "Message to the agent" }).waitFor();
  }

  url(): string {
    return this.page.url();
  }

  async open(url: string, name: string): Promise<void> {
    await this.page.goto(url);
    await this.waitForName(name);
  }

  async reload(name: string): Promise<void> {
    await this.page.reload();
    await this.waitForName(name);
  }

  async showChat(): Promise<void> {
    await this.page.locator('[data-view-tab="chat"]').click();
  }

  async showTerminal(): Promise<void> {
    await this.page.locator('[data-view-tab="terminal"]').click();
  }

  async sendPrompt(prompt: string): Promise<void> {
    await this.page.getByRole("combobox", { name: "Message to the agent" }).fill(prompt);
    await this.page.locator('[data-walk="agent-send"]').click();
  }

  async waitForChatText(text: string | RegExp): Promise<void> {
    await this.page.getByRole("tabpanel").getByText(text, { exact: true }).waitFor();
  }

  async waitForAgentReply(text: string): Promise<void> {
    await this.page.locator('[data-chat-kind="agent"][data-chat-side="left"]').filter({ hasText: text }).first().waitFor();
  }

  async chatText(text: RegExp): Promise<string> {
    const reply = this.page.getByRole("tabpanel").getByText(text);
    await reply.waitFor();
    return reply.innerText();
  }

  async waitForTerminalText(text: string): Promise<void> {
    await this.page.locator(".xterm-rows").filter({ hasText: text }).waitFor();
  }

  async waitForTerminalTextGone(text: string): Promise<void> {
    await this.page.locator(".xterm-rows").filter({ hasText: text }).waitFor({ state: "detached" });
  }

  async pressTerminalKey(key: string): Promise<void> {
    await this.page.getByRole("region", { name: "Terminal", exact: true }).locator(".xterm").click();
    await this.page.keyboard.press(key);
  }

  async terminalText(): Promise<string> {
    return this.page.locator(".xterm-rows").innerText();
  }

  async answerQuestion(answer: string, ceiling?: number): Promise<void> {
    const deadline = ceiling === undefined ? undefined : Date.now() + ceiling;
    const timeout = () => deadline === undefined ? undefined : Math.max(1, deadline - Date.now());
    const question = this.page.getByRole("region", { name: "Question", exact: true });
    await question.getByRole("textbox", { name: "Answer question", exact: true }).fill(answer, { timeout: timeout() });
    await question.getByRole("button", { name: "Answer", exact: true }).click({ timeout: timeout() });
    await question.waitFor({ state: "detached", timeout: timeout() });
  }

  async askWork(wanted: { done: string; failed: string }, prompt: string): Promise<string> {
    await this.sendPrompt(prompt);
    const said = (text: string) => this.page.locator('[data-chat-kind="agent"][data-chat-side="left"]').filter({ hasText: text });
    const reply = said(wanted.done).or(said(wanted.failed)).first();
    const question = this.page.getByRole("region", { name: "Question", exact: true });
    await reply.or(question).first().waitFor();
    if (await question.isVisible()) {
      try {
        await this.answerQuestion("Yes", ANSWER_CEILING_MS);
      } catch (error) {
        throw new Error(await this.waitingQuestion(), { cause: error });
      }
      await reply.or(question).first().waitFor();
      if (await question.isVisible()) throw new Error(await this.waitingQuestion());
    }
    return (await reply.innerText()).includes(wanted.done) ? wanted.done : wanted.failed;
  }

  private async waitingQuestion(): Promise<string> {
    try {
      await this.page.locator('[data-view-tab="terminal"]').click({ timeout: 3_000 });
      const screen = await this.page.locator(".xterm-rows").innerText({ timeout: 3_000 });
      return `Agent is waiting for an answer: ${screen.replaceAll("?", "")}`;
    } catch (error) {
      throw new Error("Agent is waiting for an answer; terminal text unavailable", { cause: error });
    }
  }

  async rename(name: string): Promise<void> {
    await this.page.getByRole("button", { name: "Rename", exact: true }).click();
    const field = this.page.getByRole("textbox", { name: "Agent name", exact: true });
    await field.fill(name);
    await field.press("Enter");
    await this.waitForName(name);
  }

  async kill(): Promise<void> {
    await this.page.locator('[data-walk="agent-kill"]').click();
    await this.page.getByRole("alertdialog", { name: "Kill confirmation" }).getByRole("button", { name: "Confirm", exact: true }).click();
  }
}
