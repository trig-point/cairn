import { spawn } from "node:child_process";
import { SETUP_MAC_BROWSER_PROGRAM, SETUP_WINDOWS_BROWSER_ARGUMENT, SETUP_WINDOWS_BROWSER_PROGRAM } from "@cairn/contract/config";
import { SYSTEM_TOOL_CLOCK, type ToolClock } from "./herdr-signing/mac-tools.ts";

export type DashboardBrowser = Readonly<{
  /** Resolves true only when the open command exited cleanly; never throws. */
  open: (url: string, signal: AbortSignal) => Promise<boolean>;
  highlight: (text: string) => string;
}>;
export type BrowserLaunch = Readonly<{
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "exit", listener: (code: number | null) => void): unknown;
  unref(): void;
}>;
export type BrowserStart = (program: string, argumentsList: readonly string[], platform: NodeJS.Platform) => BrowserLaunch;
type BrowserEnvironment = Readonly<Record<string, string | undefined>>;
type BrowserCommand = Readonly<{ program: string; argumentsList: readonly string[] }>;
export type BrowserPage = Readonly<{ address: string; name?: string; local?: boolean; open?: boolean }>;

export const BROWSER_OPEN_CEILING_MILLISECONDS = 5_000;

/** The one place setup shows a page: opened when `open` is set and the browser confirms, otherwise its address alone on a highlighted line. */
export async function showBrowserPage(page: BrowserPage, browser: DashboardBrowser | undefined, print: (line: string) => void, signal: AbortSignal): Promise<void> {
  if (page.open === true && browser !== undefined) {
    const opened = await browser.open(page.address, signal);
    signal.throwIfAborted();
    if (opened) {
      print(`Opened${page.name === undefined ? "" : ` ${page.name}`} in your browser: ${page.address}`);
      return;
    }
  }
  printBrowserAddress(page, browser, print);
}

export function printBrowserAddress(page: BrowserPage, browser: DashboardBrowser | undefined, print: (line: string) => void): void {
  print(`Open${page.name === undefined ? "" : ` ${page.name}`} in a browser${page.local === true ? " on this machine" : ""}:`);
  print(browser?.highlight(page.address) ?? page.address);
}

export function createDashboardBrowser(options: Readonly<{
  platform: NodeJS.Platform;
  environment: BrowserEnvironment;
  isTerminal: boolean;
  start?: BrowserStart;
  clock?: ToolClock;
  openCommand?: (program: string, argumentsList: readonly string[], signal: AbortSignal,
    launch: (signal: AbortSignal, record: (result: { exitCode: number | null; stderr: string }) => void) => Promise<boolean>) => Promise<boolean>;
}>): DashboardBrowser {
  const color = options.isTerminal && !present(options.environment.NO_COLOR) && options.environment.TERM !== "dumb";
  return {
    open: async (url, signal) => {
      const command = canOpenBrowser(options.platform, options.environment, options.isTerminal) ? browserOpenCommand(options.platform, url) : undefined;
      if (command === undefined || signal.aborted) return false;
      if (options.openCommand !== undefined) return options.openCommand(command.program, command.argumentsList, signal,
        (innerSignal, record) => launchBrowser(command, options.platform, options.start ?? startHiddenBrowser, options.clock ?? SYSTEM_TOOL_CLOCK, innerSignal, record));
      return launchBrowser(command, options.platform, options.start ?? startHiddenBrowser, options.clock ?? SYSTEM_TOOL_CLOCK, signal);
    },
    highlight: (text) => color ? `\u001b[1;36m${text}\u001b[0m` : text,
  };
}

function browserOpenCommand(platform: NodeJS.Platform, url: string): BrowserCommand | undefined {
  if (platform === "darwin") return { program: SETUP_MAC_BROWSER_PROGRAM, argumentsList: [url] };
  if (platform === "win32") return { program: SETUP_WINDOWS_BROWSER_PROGRAM, argumentsList: [SETUP_WINDOWS_BROWSER_ARGUMENT, url] };
  if (platform === "linux") return { program: "xdg-open", argumentsList: [url] };
  return undefined;
}

function canOpenBrowser(platform: NodeJS.Platform, environment: BrowserEnvironment, isTerminal: boolean): boolean {
  if (!isTerminal || overSsh(environment)) return false;
  if (platform === "linux") return present(environment.DISPLAY) || present(environment.WAYLAND_DISPLAY);
  return platform === "darwin" || platform === "win32";
}

/** Over SSH, a window would open on the remote screen, out of the user's sight. */
export function overSsh(environment: BrowserEnvironment): boolean {
  return present(environment.SSH_CONNECTION) || present(environment.SSH_CLIENT) || present(environment.SSH_TTY);
}

function present(value: string | undefined): boolean {
  return value !== undefined && value !== "";
}

function startHiddenBrowser(program: string, argumentsList: readonly string[]): BrowserLaunch {
  // A separate process group keeps Ctrl+C in setup from closing a browser that xdg-open runs in the foreground; on Windows,
  // detached keeps the opener and the browser it starts out of the job libuv kills when setup's Node exits (CAI-3292).
  return spawn(program, [...argumentsList], { detached: true, shell: false, stdio: "ignore", windowsHide: true });
}

function launchBrowser(command: BrowserCommand, platform: NodeJS.Platform, start: BrowserStart, clock: ToolClock, signal: AbortSignal,
  record?: (result: { exitCode: number | null; stderr: string }) => void): Promise<boolean> {
  return new Promise((resolve) => {
    let child: BrowserLaunch;
    try { child = start(command.program, command.argumentsList, platform); }
    catch (error) { record?.({ exitCode: null, stderr: error instanceof Error ? error.message : String(error) }); resolve(false); return; }
    let settled = false;
    const settle = (opened: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clock.clear(timer);
      signal.removeEventListener("abort", aborted);
      child.unref();
      resolve(opened);
    };
    const aborted = (): void => { settle(false); };
    // An opener still running at the ceiling is unconfirmed, so the address still prints.
    const timer = record === undefined ? clock.set(() => { settle(false); }, BROWSER_OPEN_CEILING_MILLISECONDS) : undefined;
    signal.addEventListener("abort", aborted, { once: true });
    child.once("error", error => { record?.({ exitCode: null, stderr: error.message }); settle(false); });
    child.once("exit", (code) => { record?.({ exitCode: code, stderr: code === 0 ? "" : "Browser opener failed" }); settle(code === 0); });
    if (signal.aborted) aborted();
  });
}
