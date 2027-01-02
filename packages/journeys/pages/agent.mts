import type { Page } from "playwright";

const ANSWER_CEILING_MS = 45_000;
const SNAPSHOT_TIMEOUT_MS = 2_000;
// Built from parts so this file carries no literal token prefix.
const TOKEN_PATTERNS = new RegExp(`${["github", "pat", ""].join("_")}[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]+`, "gu");
const AUTH_HEADER_VALUE = /(Authorization:\s*(?:Basic|Bearer|Cairn)\s+)\S+/giu;
const ACCESS_TOKEN_URL = /(x-access-token:)[^\s@]+/giu;
type AnswerTimer = (expire: () => void, milliseconds: number) => () => void;
const answerTimer: AnswerTimer = (expire, milliseconds) => {
  const timer = setTimeout(expire, milliseconds);
  return () => clearTimeout(timer);
};

type QuestionSnapshot = Readonly<{
  id: string | undefined;
  text: string;
  extraText: string;
  fieldPresent: boolean;
  placeholder: string;
  fieldDisabled: boolean;
  buttons: readonly Readonly<{ text: string; disabled: boolean }>[];
  notices: readonly string[];
  alerts: readonly string[];
  viewport: string;
  terminal: string | undefined;
}>;

const normalize = (value: string, max: number) => value.replace(/\s+/gu, " ").trim().slice(0, max);
const redact = (value: string) => value
  .replace(AUTH_HEADER_VALUE, "$1[redacted]")
  .replace(ACCESS_TOKEN_URL, "$1[redacted]")
  .replace(TOKEN_PATTERNS, "[redacted]");

function formatQuestionSnapshot(snapshot: QuestionSnapshot, previousId?: string): string {
  const field = snapshot.fieldPresent ? `placeholder=${JSON.stringify(snapshot.placeholder)} disabled=${snapshot.fieldDisabled}` : "missing";
  const buttons = snapshot.buttons.length === 0 ? "none" : snapshot.buttons.map(button => `${button.text} (disabled=${button.disabled})`).join(" | ");
  const parts = [`id: ${snapshot.id ?? "none"}`];
  if (previousId !== undefined) parts.push(`change: ${snapshot.id === undefined ? "unknown" : snapshot.id === previousId ? "same-question" : "new-question"}`);
  parts.push(`question: ${JSON.stringify(snapshot.text)}`, `field: ${field}`, `buttons: ${buttons}`);
  if (snapshot.notices.length > 0) parts.push(`notice: ${snapshot.notices.join(" | ")}`);
  if (snapshot.alerts.length > 0) parts.push(`alert: ${snapshot.alerts.join(" | ")}`);
  parts.push(`viewport: ${snapshot.viewport}`);
  if (snapshot.terminal !== undefined) parts.push(`terminal: ${snapshot.terminal}`);
  return parts.join("; ");
}

function unexpectedQuestionReason(snapshot: QuestionSnapshot): string | undefined {
  if (!snapshot.fieldPresent) return "missing Answer question field";
  if (!snapshot.buttons.some(button => button.text === "Answer")) return "missing Answer button";
  if (snapshot.placeholder === "Type an answer") return "free-text question";
  if (snapshot.extraText.length > 0 && snapshot.extraText !== "Do you want to proceed?") return "unexpected question text";
  return undefined;
}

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

  async answerQuestion(answer: string, options: { timeout?: number } = {}): Promise<void> {
    const question = this.page.getByRole("region", { name: "Question", exact: true });
    await question.getByRole("textbox", { name: "Answer question", exact: true }).fill(answer, options);
    await question.getByRole("button", { name: "Answer", exact: true }).click(options);
    await question.waitFor({ ...options, state: "detached" });
  }

  private async questionSnapshot(previousId?: string): Promise<string> {
    const raw = await this.readQuestionSnapshot().catch(() => undefined);
    return raw === undefined ? "snapshot unavailable" : formatQuestionSnapshot(raw, previousId);
  }

  private async readQuestionSnapshot(): Promise<QuestionSnapshot> {
    const question = this.page.getByRole("region", { name: "Question", exact: true }).first();
    const timeout = SNAPSHOT_TIMEOUT_MS;
    const text = redact(normalize(await question.innerText({ timeout }).catch(() => ""), 300));
    const extraText = redact(normalize(await question.evaluate(root => {
      const ignored = new Set(["question", "Answer question", "Answer"]);
      const out: string[] = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const value = (node.textContent ?? "").replace(/\s+/gu, " ").trim();
        if (value && !ignored.has(value)) out.push(value);
      }
      return out.join(" ");
    }, undefined, { timeout }).catch(() => ""), 300));
    const field = question.getByRole("textbox", { name: "Answer question", exact: true }).first();
    const fieldPresent = await field.count() > 0;
    // Never read the field's value; only its id, placeholder and disabled state.
    const rawId = fieldPresent ? (await field.getAttribute("id", { timeout }).catch(() => null)) ?? "" : "";
    const id = rawId.startsWith("answer-") ? redact(rawId.slice("answer-".length)) : rawId ? redact(rawId) : undefined;
    const placeholder = fieldPresent ? redact(normalize((await field.getAttribute("placeholder", { timeout }).catch(() => null)) ?? "", 120)) : "";
    const fieldDisabled = fieldPresent ? await field.isDisabled({ timeout }).catch(() => false) : false;
    const buttons: { text: string; disabled: boolean }[] = [];
    for (const button of await question.getByRole("button").all()) {
      const label = redact(normalize(await button.innerText({ timeout }).catch(() => ""), 80));
      const disabled = await button.isDisabled({ timeout }).catch(() => false);
      buttons.push({ text: label, disabled });
    }
    const readItems = async (selector: string, max: number) => {
      const items: string[] = [];
      for (const element of await this.page.locator(selector).all()) {
        const label = redact(normalize(await element.innerText({ timeout }).catch(() => ""), max));
        const title = redact(normalize((await element.getAttribute("title", { timeout }).catch(() => null)) ?? "", max));
        const combined = title && title !== label ? `${label} (${title})` : label || title;
        if (combined) items.push(combined);
      }
      return items;
    };
    const notices = await readItems('[data-outcome], [role="status"]', 250);
    const alerts = await readItems('[role="alert"]', 200);
    const size = this.page.viewportSize();
    const viewport = size === null ? "unknown" : `${size.width}x${size.height}`;
    const xterm = this.page.locator(".xterm-rows").first();
    const terminal = await xterm.count() > 0
      ? await xterm.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return `${Math.round(rect.width)}x${Math.round(rect.height)}px rows=${element.children.length}`;
      }, undefined, { timeout }).catch(() => undefined)
      : undefined;
    return { id, text, extraText, fieldPresent, placeholder, fieldDisabled, buttons, notices, alerts, viewport, terminal };
  }

  async askWork(wanted: { ask: string; done: string; failed: string }, prompt: string, timer: AnswerTimer = answerTimer): Promise<string> {
    await this.sendPrompt(prompt);
    const said = (text: string) => this.page.locator('[data-chat-kind="agent"][data-chat-side="left"]').filter({ hasText: text });
    const reply = said(wanted.done).or(said(wanted.failed)).first();
    const question = this.page.getByRole("region", { name: "Question", exact: true });
    await reply.or(question).first().waitFor({ timeout: 0 });
    if (!await question.isVisible()) throw new Error(`Agent replied without a permission question during ${wanted.ask}`);
    const initial = await this.readQuestionSnapshot();
    const unexpected = unexpectedQuestionReason(initial);
    if (unexpected !== undefined) throw new Error(`Unexpected question during ${wanted.ask} (${unexpected}): ${formatQuestionSnapshot(initial)}`);
    const beforeId = initial.id ?? "";
    const waiting = (snapshot?: string) => `Agent waits for an answer on the page during ${wanted.ask}${snapshot ? ` ${snapshot}` : ""}`;
    let cancel = () => {}, closing: Promise<void> | undefined, timeoutError: Error | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      cancel = timer(() => {
        closing = (async () => {
          const snapshot = await this.questionSnapshot(beforeId);
          timeoutError = new Error(waiting(snapshot));
          await this.page.close();
          reject(timeoutError);
        })();
        void closing.catch(error => reject(new Error(waiting(), { cause: error })));
      }, ANSWER_CEILING_MS);
    });
    try {
      await Promise.race([this.answerQuestion("Yes", { timeout: 0 }), limit]);
    } catch (error) {
      if (closing !== undefined) {
        try { await closing; }
        catch (closeError) { throw new Error(waiting(), { cause: closeError }); }
        if (timeoutError !== undefined) throw timeoutError;
      }
      throw error;
    } finally {
      cancel();
    }
    await reply.or(question).first().waitFor({ timeout: 0 });
    if (await question.isVisible()) throw new Error(waiting(await this.questionSnapshot(beforeId)));
    return (await reply.innerText({ timeout: 0 })).includes(wanted.done) ? wanted.done : wanted.failed;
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
