import type { EventEmitter } from "node:events";
import type { Readable } from "node:stream";
import { createInterface } from "node:readline/promises";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { securePrivateDirectory, startWindowsScriptProcess } from "@cairn/host-service";
import { readHiddenPassword } from "./herdr-signing/password.ts";
import { SYSTEM_TOOL_CLOCK, type ToolClock } from "./herdr-signing/mac-tools.ts";
import { publicSetupFailureReason, SetupCancelled, type SetupCheck } from "./setup-types.ts";
import { overSsh, showBrowserPage, type DashboardBrowser } from "./dashboard-browser.ts";
import { discardTypedAhead } from "./terminal-typed-ahead.ts";

export interface SetupHandoffs {
  confirm?(instruction: string): Promise<boolean>;
  notice?(line: string): void;
  human(instruction: string, check: () => Promise<SetupCheck>, page?: string): Promise<void>;
  terminal(instruction: string, program: string, argumentsList: readonly string[]): Promise<void>;
  secret(instruction: string, use: (secret: Buffer) => Promise<void>, page?: string, value?: PastedValue, pageInstructions?: readonly string[]): Promise<void>;
  /** Waits for the person with the step deadline paused. */
  waitOnPerson?<Value>(operation: () => Promise<Value>): Promise<Value>;
}
export class HumanStepRequired extends Error {
  readonly page: string | undefined;
  readonly detailLines: readonly string[] | undefined;
  constructor(message: string, page?: string, detailLines?: readonly string[]) {
    super(message);
    this.page = page;
    this.detailLines = detailLines;
  }
}
interface HandoffOptions {
  readonly clock: ToolClock;
  readonly signal: AbortSignal;
  readonly print: (line: string) => void;
  readonly mode: "interactive" | "answers";
  readonly isTTY: boolean;
  readonly browser?: DashboardBrowser;
  readonly runProgram?: typeof runTerminalProgram;
  readonly readConfirmation?: (instruction: string, signal: AbortSignal) => Promise<string>;
  readonly readSecret?: (instruction: string, signal: AbortSignal) => Promise<Buffer>;
  readonly suspendQuestions?: () => () => void;
  readonly holdDeadline?: () => () => void;
  /** Without it, a secret is read from the hidden terminal prompt. */
  readonly pasteFiles?: PasteFiles | undefined;
}
/** The paste prompt label and the file name for an editor handoff. */
type PastedValue = Readonly<{ label: string; file: string }>;
export type PasteFiles = {
  readonly folder: string;
  readonly platform: NodeJS.Platform;
  readonly secure?: (directories: readonly string[]) => Promise<void>;
  readonly clock?: ToolClock;
} & ({
  readonly openEditor: (path: string) => Promise<boolean>;
  readonly readWindow?: never;
} | {
  readonly readWindow: typeof readWindowsPasteWindow;
  readonly openEditor?: never;
});

/**
 * Desktop prompts require a local terminal on Windows or macOS. Editor files stay outside Cairn's state.
 */
export function desktopPasteFiles(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform): PasteFiles | undefined {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true || overSsh(environment)) return undefined;
  if (platform !== "darwin" && platform !== "win32") return undefined;
  const folder = join(tmpdir(), `cairn-paste-${randomUUID()}`);
  return platform === "win32" ? { folder, platform, readWindow: readWindowsPasteWindow } : { folder, platform, openEditor: openDesktopEditor };
}

function openDesktopEditor(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("/usr/bin/open", ["-e", path], { shell: false, stdio: "ignore", windowsHide: true });
    child.once("error", () => { resolve(false); });
    child.once("close", (code) => { resolve(code === 0); });
  });
}

export class WindowsPasteCancelled extends SetupCancelled {}

type StartPasteWindow = (script: string, options: { readonly sta: boolean }) =>
  Pick<EventEmitter, "on" | "once"> & { stdout: Readable; stderr: Readable; kill: () => void };

export async function readWindowsPasteWindow(label: string, signal: AbortSignal, options: { readonly start?: StartPasteWindow } = {}): Promise<Buffer | undefined> {
  signal.throwIfAborted();
  const prompt = Buffer.from(`Paste the ${label}.`, "utf8").toString("base64");
  const script = `
$ErrorActionPreference = 'Stop'
if (-not [Environment]::UserInteractive -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { exit 3 }
Add-Type -AssemblyName System.Windows.Forms
$first = New-Object Windows.Forms.Form
try { $first.Show() } finally { $first.Dispose() }
$form = New-Object Windows.Forms.Form
try {
  $form.Text = 'Cairn setup'
  $form.StartPosition = 'CenterScreen'
  $form.FormBorderStyle = 'FixedDialog'
  $form.MaximizeBox = $false
  $form.MinimizeBox = $false
  $form.TopMost = $true
  $form.AutoSize = $true
  $form.AutoSizeMode = 'GrowAndShrink'
  $layout = New-Object Windows.Forms.FlowLayoutPanel
  $layout.FlowDirection = 'TopDown'
  $layout.AutoSize = $true
  $layout.Padding = New-Object Windows.Forms.Padding(12)
  $form.Controls.Add($layout)
  $instruction = New-Object Windows.Forms.Label
  $instruction.Text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${prompt}'))
  $instruction.AutoSize = $true
  $layout.Controls.Add($instruction)
  $box = New-Object Windows.Forms.TextBox
  $box.Width = 320
  $box.UseSystemPasswordChar = $true
  $layout.Controls.Add($box)
  $buttons = New-Object Windows.Forms.FlowLayoutPanel
  $buttons.AutoSize = $true
  $layout.Controls.Add($buttons)
  $continue = New-Object Windows.Forms.Button
  $continue.Text = 'Continue'
  $continue.DialogResult = 'OK'
  $buttons.Controls.Add($continue)
  $cancel = New-Object Windows.Forms.Button
  $cancel.Text = 'Cancel'
  $cancel.DialogResult = 'Cancel'
  $buttons.Controls.Add($cancel)
  $form.AcceptButton = $continue
  $form.CancelButton = $cancel
  $form.Add_Shown({ $form.Activate(); [void]$box.Focus() })
  if ($form.ShowDialog() -ne [Windows.Forms.DialogResult]::OK) { exit 2 }
  $bytes = [Text.Encoding]::UTF8.GetBytes($box.Text)
  try {
    [Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
  } finally { [Array]::Clear($bytes, 0, $bytes.Length) }
} finally { $form.Dispose() }
`;
  let child;
  try {
    // The process starts with SW_HIDE, which Windows applies to its first ShowWindow call, whatever that call asks.
    // The script's throwaway window takes that call, so the paste window is shown.
    child = options.start === undefined ? startWindowsScriptProcess(script, { sta: true }) : options.start(script, { sta: true });
  } catch (error) {
    if (signal.aborted) throw error;
    return undefined;
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const cancel = (): void => { child.kill(); };
    let failed = false;
    child.on("error", () => { failed = true; });
    child.stdout.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    child.stderr.resume();
    child.once("close", (code) => {
      signal.removeEventListener("abort", cancel);
      try {
        if (signal.aborted) reject(new SetupCancelled());
        else if (failed) resolve(undefined);
        else if (code === 2) reject(new WindowsPasteCancelled());
        else if (code !== 0) resolve(undefined);
        else resolve(Buffer.concat(chunks));
      } finally { for (const chunk of chunks) chunk.fill(0); }
    });
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

type PasteReadOptions = PastedValue & Readonly<{
  signal: AbortSignal;
  print: (line: string) => void;
  waitOnPerson?: <Value>(operation: () => Promise<Value>) => Promise<Value>;
  normalize?: (saved: string) => string | undefined;
  onInvalid?: () => void;
}>;

type PastedValueRead = PasteFiles & PasteReadOptions;
type UsePastedValue = (value: Buffer) => Promise<void>;

/**
 * Hands each pasted value to `use` until it is accepted. False means the desktop prompt was unavailable.
 */
export async function readPastedValue(options: PastedValueRead, use: UsePastedValue): Promise<boolean> {
  options.signal.throwIfAborted();
  const waitOnPerson = options.waitOnPerson ?? ((operation) => operation());
  return options.readWindow === undefined
    ? readEditorPaste(options, options.openEditor, waitOnPerson, use)
    : readWindowPaste(options, options.readWindow, waitOnPerson, use);
}

async function readWindowPaste(options: PasteReadOptions, readWindow: typeof readWindowsPasteWindow,
  waitOnPerson: NonNullable<PasteReadOptions["waitOnPerson"]>, use: UsePastedValue): Promise<boolean> {
  for (;;) {
    options.print(`Paste the ${options.label} in the setup window.`);
    const saved = await waitOnPerson(() => readWindow(options.label, options.signal));
    if (saved === undefined) {
      options.signal.throwIfAborted();
      options.print("The setup window closed or did not open.");
      return false;
    }
    const contents = saved.toString("utf8");
    saved.fill(0);
    options.signal.throwIfAborted();
    const text = options.normalize === undefined ? contents.trim() : options.normalize(contents);
    if (text === undefined || text === "") {
      options.onInvalid?.();
      options.print(contents.trim() === "" ? "Nothing pasted." : `The ${options.label} was not accepted.`);
      continue;
    }
    const value = Buffer.from(text);
    try { await use(value); return true; }
    catch (error) {
      if (options.signal.aborted) throw error;
      options.print(publicSetupFailureReason(error, `The ${options.label} was not accepted.`));
    } finally { value.fill(0); }
  }
}

async function readEditorPaste(options: PastedValueRead, openEditor: NonNullable<PasteFiles["openEditor"]>,
  waitOnPerson: NonNullable<PasteReadOptions["waitOnPerson"]>, use: UsePastedValue): Promise<boolean> {
  await securePrivateDirectory(options.folder, { platform: options.platform, ...(options.secure === undefined ? {} : { secure: options.secure }) });
  const path = join(options.folder, options.file);
  const fileStamp = (): Promise<string> => stat(path, { bigint: true }).then(
    (entry) => `${entry.ino}:${entry.size}:${entry.mtimeNs}`,
    (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return "missing"; throw error; });
  // The empty file's stamp is taken before the editor opens, so a quick save still reads as new.
  const reopen = async (line?: string): Promise<string | undefined> => {
    if (line !== undefined) options.print(line);
    await writeFile(path, "", { mode: 0o600 });
    const stamp = await fileStamp();
    if (!await openEditor(path)) return undefined;
    options.print(`Paste the ${options.label} into ${path}, then save.`);
    return stamp;
  };
  await rm(path, { force: true });
  try {
    let seen = await reopen();
    while (seen !== undefined) {
      await waitOnPerson(() => waitForPoll(options.clock ?? SYSTEM_TOOL_CLOCK, options.signal));
      const current = await fileStamp();
      if (current === seen) continue;
      const saved = current === "missing" ? Buffer.alloc(0) : await readFile(path);
      const contents = saved.toString("utf8");
      saved.fill(0);
      const text = options.normalize === undefined ? contents.trim() : options.normalize(contents);
      if (text === undefined || text === "") {
        options.onInvalid?.();
        seen = await reopen(contents.trim() === "" ? "The file is empty." : `The ${options.label} was not accepted.`);
        continue;
      }
      const value = Buffer.from(text);
      options.print(`Read the ${options.label} (${text.length} characters).`);
      try { await use(value); return true; }
      catch (error) {
        if (options.signal.aborted) throw error;
        seen = await reopen(publicSetupFailureReason(error, `The ${options.label} was not accepted.`));
      } finally { value.fill(0); }
    }
    return false;
  } finally {
    await rm(path, { force: true });
    // Each setup process has its own folder, so nothing else is in it.
    await rm(options.folder, { recursive: true, force: true });
  }
}

export function createSetupHandoffs(options: HandoffOptions): SetupHandoffs {
  const requireHuman = (instruction: string, page?: string, detailLines?: readonly string[]): void => {
    options.signal.throwIfAborted();
    if (options.mode === "answers" || !options.isTTY) throw new HumanStepRequired(instruction, page, detailLines);
    options.print(instruction);
  };
  const run = options.runProgram ?? ((program, argumentsList, signal) => runTerminalProgram(program, argumentsList, signal, { clock: options.clock }));
  const showPage = (page: string): Promise<void> => showBrowserPage({ address: page, open: true }, options.browser, options.print, options.signal);
  const waitOnPerson = async <Value>(operation: () => Promise<Value>): Promise<Value> => {
    const release = options.holdDeadline?.();
    try { return await operation(); } finally { release?.(); }
  };
  return {
    notice(line) { options.print(line); },
    waitOnPerson,
    async confirm(instruction) {
      requireHuman(instruction);
      const restoreQuestions = options.suspendQuestions?.();
      try {
        const read = options.readConfirmation ?? (async (prompt, signal) => {
          await discardTypedAhead(process.stdin);
          const terminal = createInterface({ input: process.stdin, output: process.stdout });
          const closed = new Promise<never>((_resolve, reject) => {
            terminal.once("close", () => reject(new HumanStepRequired(prompt)));
            terminal.once("SIGINT", () => reject(new HumanStepRequired(prompt)));
          });
          try { return await Promise.race([terminal.question(`${prompt} [y/n] `, { signal }), closed]); }
          finally { terminal.close(); }
        });
        for (;;) {
          const answer = (await waitOnPerson(() => read(instruction, options.signal))).trim().toLowerCase();
          options.signal.throwIfAborted();
          if (answer === "y" || answer === "yes") { options.print("Confirmed by person"); return true; }
          if (answer === "n" || answer === "no") return false;
        }
      } finally { restoreQuestions?.(); }
    },
    async human(instruction, check, page) {
      const address = setupPage(page);
      requireHuman(instruction, address);
      if (address !== undefined) await showPage(address);
      for (;;) {
        options.signal.throwIfAborted();
        const reading = await check();
        options.signal.throwIfAborted();
        if (reading.state === "done-and-ours") return;
        if (reading.state !== "absent") throw new Error("Human step could not be checked.");
        await waitOnPerson(() => waitForPoll(options.clock, options.signal));
      }
    },
    async terminal(instruction, program, argumentsList) {
      requireHuman(instruction);
      // A delegated program can prompt for a secret while it owns stdin.
      const restoreQuestions = options.suspendQuestions?.();
      try { await waitOnPerson(() => run(program, argumentsList, options.signal)); }
      finally { restoreQuestions?.(); }
    },
    async secret(instruction, use, page, value, pageInstructions) {
      const address = setupPage(page);
      requireHuman(instruction, address, pageInstructions);
      if (address !== undefined) await showPage(address);
      for (const line of pageInstructions ?? []) options.print(line);
      const restoreQuestions = options.suspendQuestions?.();
      try {
        if (options.pasteFiles !== undefined && value !== undefined
          && await readPastedValue({ clock: options.clock, ...options.pasteFiles, ...value, signal: options.signal, print: options.print, waitOnPerson }, use)) return;
        const read = options.readSecret ?? (async (prompt, signal) => {
          await discardTypedAhead(process.stdin);
          return readHiddenPassword(process.stdin, (text) => { process.stderr.write(text); }, options.clock, { prompt: `${prompt} (hidden): `, signal, ceilingMs: null });
        });
        const secret = await waitOnPerson(() => read(instruction, options.signal));
        try { options.signal.throwIfAborted(); await use(secret); }
        finally { secret.fill(0); }
      } finally { restoreQuestions?.(); }
    },
  };
}

function setupPage(page: string | undefined): string | undefined {
  if (page === undefined) return undefined;
  const url = new URL(page);
  if (!["https:", "http:"].includes(url.protocol) || url.username !== "" || url.password !== "") throw new Error("Unsupported setup page.");
  return url.href;
}

function waitForPoll(clock: ToolClock, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = (): void => { clock.clear(timer); signal.removeEventListener("abort", cancel); reject(new Error("Setup interrupted.")); };
    const timer = clock.set(() => { signal.removeEventListener("abort", cancel); resolve(); }, 1_000);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

export async function runTerminalProgram(program: string, argumentsList: readonly string[], signal: AbortSignal, options: { readonly clock?: ToolClock; readonly start?: typeof spawn } = {}): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const child = (options.start ?? spawn)(program, [...argumentsList], { shell: false, stdio: "inherit", windowsHide: false });
    let failed = false;
    const clock = options.clock ?? SYSTEM_TOOL_CLOCK;
    let grace: unknown;
    const cancel = (): void => { child.kill("SIGTERM"); grace = clock.set(() => { child.kill("SIGKILL"); }, 1_000); };
    child.on("error", () => { failed = true; });
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    child.once("close", (code) => {
      if (grace !== undefined) clock.clear(grace);
      signal.removeEventListener("abort", cancel);
      if (failed || signal.aborted || code !== 0) reject(new Error("Terminal step did not finish."));
      else resolve();
    });
  });
}
