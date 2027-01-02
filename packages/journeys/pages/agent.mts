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

type ButtonSnapshot = Readonly<{
  text: string | undefined;
  disabled: boolean | undefined;
}>;

type QuestionSnapshot = Readonly<{
  id: string | null | undefined;
  text: string | undefined;
  extraText: string | undefined;
  fieldPresent: boolean | undefined;
  placeholder: string | null | undefined;
  fieldDisabled: boolean | undefined;
  buttons: readonly ButtonSnapshot[] | undefined;
  notices: readonly string[] | undefined;
  alerts: readonly string[] | undefined;
  viewport: string;
  terminal: string | null | undefined;
}>;

const redact = (value: string) => value
  .replace(AUTH_HEADER_VALUE, "$1[redacted]")
  .replace(ACCESS_TOKEN_URL, "$1[redacted]")
  .replace(TOKEN_PATTERNS, "[redacted]");
// Redact before cutting so a secret across the cut boundary cannot leave a partial value.
const cleanText = (value: string, max: number, keep: "start" | "end" = "start") => {
  const cleaned = redact(value.replace(/\s+/gu, " ").trim());
  if (cleaned.length <= max) return cleaned;
  return keep === "end" ? cleaned.slice(-max) : cleaned.slice(0, max);
};

function formatFieldSnapshot(snapshot: QuestionSnapshot): string {
  if (snapshot.fieldPresent === undefined) return "unknown";
  if (!snapshot.fieldPresent) return "missing";
  const placeholder = snapshot.placeholder === undefined ? "unknown" : JSON.stringify(snapshot.placeholder ?? "");
  return `placeholder=${placeholder} disabled=${snapshot.fieldDisabled ?? "unknown"}`;
}

function formatButtonsSnapshot(buttons: readonly ButtonSnapshot[] | undefined): string {
  if (buttons === undefined) return "unknown";
  if (buttons.length === 0) return "none";
  return buttons.map(button => `${button.text ?? "unknown"} (disabled=${button.disabled ?? "unknown"})`).join(" | ");
}

function formatListEntry(label: string, items: readonly string[] | undefined): string | undefined {
  if (items === undefined) return `${label}: unknown`;
  return items.length > 0 ? `${label}: ${items.join(" | ")}` : undefined;
}

function formatQuestionSnapshot(snapshot: QuestionSnapshot, previousId?: string): string {
  const parts = [`id: ${snapshot.id === undefined ? "unknown" : snapshot.id ?? "none"}`];
  if (previousId !== undefined) {
    const change = !previousId || !snapshot.id ? "unknown" : snapshot.id === previousId ? "same-question" : "new-question";
    parts.push(`change: ${change}`);
  }
  parts.push(
    `question: ${snapshot.text === undefined ? "unknown" : JSON.stringify(snapshot.text)}`,
    `field: ${formatFieldSnapshot(snapshot)}`,
    `buttons: ${formatButtonsSnapshot(snapshot.buttons)}`,
  );
  const notice = formatListEntry("notice", snapshot.notices);
  const alert = formatListEntry("alert", snapshot.alerts);
  if (notice !== undefined) parts.push(notice);
  if (alert !== undefined) parts.push(alert);
  parts.push(`viewport: ${snapshot.viewport}`);
  if (snapshot.terminal === undefined) parts.push("terminal: unknown");
  else if (snapshot.terminal !== null) parts.push(`terminal: ${snapshot.terminal}`);
  return parts.join("; ");
}

function formatSnapshotItem(rawLabel: string | undefined, rawTitle: string | null | undefined, max: number): string | undefined {
  const label = rawLabel === undefined ? undefined : cleanText(rawLabel, max, "end");
  const title = rawTitle === undefined ? undefined : rawTitle === null ? "" : cleanText(rawTitle, max, "end");
  if (label === undefined && title === undefined) return "unknown";
  if (label === undefined) return title ? `unknown (${title})` : "unknown";
  if (title === undefined) return label ? `${label} (unknown)` : "unknown";
  const combined = title && title !== label ? `${label} (${title})` : label || title;
  return combined || undefined;
}

function readIdAttribute(rawId: string | null | undefined): string | null | undefined {
  if (rawId === undefined) return undefined;
  if (rawId === null || rawId === "") return null;
  return rawId.startsWith("answer-") ? redact(rawId.slice("answer-".length)) : redact(rawId);
}

function unexpectedQuestionReason(snapshot: QuestionSnapshot): string | undefined {
  if (snapshot.fieldPresent === false) return "missing Answer question field";
  if (snapshot.buttons !== undefined
    && snapshot.buttons.every(button => button.text !== undefined)
    && !snapshot.buttons.some(button => button.text === "Answer")) {
    return "missing Answer button";
  }
  if (snapshot.placeholder === "Type an answer") return "free-text question";
  if (snapshot.extraText !== undefined && snapshot.extraText.length > 0 && snapshot.extraText !== "Do you want to proceed?") {
    return "unexpected question text";
  }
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

  private async questionSnapshot(previousId?: string, timer: AnswerTimer = answerTimer): Promise<string> {
    let cancel = () => {};
    const deadline = Date.now() + SNAPSHOT_TIMEOUT_MS;
    const expired = new Promise<undefined>((resolve) => {
      cancel = timer(() => resolve(undefined), SNAPSHOT_TIMEOUT_MS);
    });
    const read = this.readQuestionSnapshot(deadline).catch(() => undefined);
    try {
      const raw = await Promise.race([read, expired]);
      return raw === undefined ? "snapshot unavailable" : formatQuestionSnapshot(raw, previousId);
    } finally {
      cancel();
    }
  }

  private async readQuestionSnapshot(deadline = Date.now() + SNAPSHOT_TIMEOUT_MS): Promise<QuestionSnapshot> {
    const question = this.page.getByRole("region", { name: "Question", exact: true }).first();
    const timeout = () => Math.max(1, deadline - Date.now());
    const rawText = await question.innerText({ timeout: timeout() }).catch(() => undefined);
    const text = rawText === undefined ? undefined : cleanText(rawText, 300);
    const rawExtra = await question.evaluate(root => {
      const ignored = new Set(["question", "Answer question", "Answer"]);
      const out: string[] = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const value = (node.textContent ?? "").replace(/\s+/gu, " ").trim();
        if (value && !ignored.has(value)) out.push(value);
      }
      return out.join(" ");
    }, undefined, { timeout: timeout() }).catch(() => undefined);
    const extraText = rawExtra === undefined ? undefined : cleanText(rawExtra, 300);
    const field = question.getByRole("textbox", { name: "Answer question", exact: true }).first();
    const fieldCount = await field.count().catch(() => undefined);
    const fieldPresent = fieldCount === undefined ? undefined : fieldCount > 0;
    // Never read the field's value; only its id, placeholder and disabled state.
    const rawId = fieldPresent === true ? await field.getAttribute("id", { timeout: timeout() }).catch(() => undefined) : null;
    const id = readIdAttribute(rawId);
    const rawPlaceholder = fieldPresent === true ? await field.getAttribute("placeholder", { timeout: timeout() }).catch(() => undefined) : null;
    const placeholder = rawPlaceholder === undefined ? undefined : rawPlaceholder === null ? null : cleanText(rawPlaceholder, 120);
    const fieldDisabled = fieldPresent === true ? await field.isDisabled({ timeout: timeout() }).catch(() => undefined) : undefined;
    const buttons = await this.readQuestionButtons(question, timeout);
    const notices = await this.readSnapshotItems('[data-outcome], [role="status"]', 250, timeout);
    const alerts = await this.readSnapshotItems('[role="alert"]', 200, timeout);
    const size = this.page.viewportSize();
    const viewport = size === null ? "unknown" : `${size.width}x${size.height}`;
    const terminal = await this.readTerminalDimensions(timeout);
    return { id, text, extraText, fieldPresent, placeholder, fieldDisabled, buttons, notices, alerts, viewport, terminal };
  }

  private async readQuestionButtons(question: ReturnType<Page["getByRole"]>, timeout: () => number): Promise<ButtonSnapshot[] | undefined> {
    const buttonLocators = await question.getByRole("button").all().catch(() => undefined);
    if (buttonLocators === undefined) return undefined;
    const buttons: ButtonSnapshot[] = [];
    for (const button of buttonLocators) {
      const rawLabel = await button.innerText({ timeout: timeout() }).catch(() => undefined);
      const disabled = await button.isDisabled({ timeout: timeout() }).catch(() => undefined);
      buttons.push({ text: rawLabel === undefined ? undefined : cleanText(rawLabel, 80), disabled });
    }
    return buttons;
  }

  private async readSnapshotItems(selector: string, max: number, timeout: () => number): Promise<string[] | undefined> {
    const elements = await this.page.locator(selector).all().catch(() => undefined);
    if (elements === undefined) return undefined;
    const items: string[] = [];
    for (const element of elements) {
      const rawLabel = await element.innerText({ timeout: timeout() }).catch(() => undefined);
      const rawTitle = await element.getAttribute("title", { timeout: timeout() }).catch(() => undefined);
      const formatted = formatSnapshotItem(rawLabel, rawTitle, max);
      if (formatted !== undefined) items.push(formatted);
    }
    return items;
  }

  private async readTerminalDimensions(timeout: () => number): Promise<string | null | undefined> {
    const xterm = this.page.locator(".xterm-rows").first();
    const xtermCount = await xterm.count().catch(() => undefined);
    if (xtermCount === undefined) return undefined;
    if (xtermCount === 0) return null;
    return await xterm.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return `${Math.round(rect.width)}x${Math.round(rect.height)}px rows=${element.children.length}`;
    }, undefined, { timeout: timeout() }).catch(() => undefined);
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
    let cancel = () => {}, timedOut = false, closing: Promise<void> | undefined, timeoutError: Error | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      cancel = timer(() => {
        timedOut = true;
        closing = (async () => {
          const snapshot = await this.questionSnapshot(beforeId, timer);
          timeoutError = new Error(waiting(snapshot));
          try {
            await this.page.close();
          } catch (closeError) {
            timeoutError = new Error(waiting(snapshot), { cause: closeError });
          }
          reject(timeoutError);
        })();
      }, ANSWER_CEILING_MS);
    });
    try {
      await Promise.race([this.answerQuestion("Yes", { timeout: 0 }), limit]);
    } catch (error) {
      if (!timedOut) throw error;
    } finally {
      cancel();
    }
    if (timedOut) {
      if (closing !== undefined) await closing.catch(() => undefined);
      throw timeoutError ?? new Error(waiting());
    }
    await reply.or(question).first().waitFor({ timeout: 0 });
    if (await question.isVisible()) throw new Error(waiting(await this.questionSnapshot(beforeId, timer)));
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
