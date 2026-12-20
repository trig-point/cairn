import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createDashboardBrowser, printBrowserAddress, showBrowserPage, type BrowserLaunch, type DashboardBrowser } from "../src/dashboard-browser.ts";
import type { ToolClock } from "../src/herdr-signing/mac-tools.ts";

const ADDRESS = "http://127.0.0.1:2455";

class FakeLaunch extends EventEmitter {
  public unrefs = 0;
  public unref(): void { this.unrefs++; }
}

class ManualClock implements ToolClock {
  public readonly delays: number[] = [];
  private readonly timers = new Map<number, () => void>();
  private nextHandle = 0;
  public set(callback: () => void, milliseconds: number): unknown {
    this.nextHandle++;
    this.timers.set(this.nextHandle, callback);
    this.delays.push(milliseconds);
    return this.nextHandle;
  }
  public clear(handle: unknown): void { this.timers.delete(handle as number); }
  public pending(): number { return this.timers.size; }
  public fireAll(): void {
    for (const [handle, callback] of [...this.timers]) { this.timers.delete(handle); callback(); }
  }
}

type Launched = Readonly<{ program: string; argumentsList: readonly string[]; platform: NodeJS.Platform }>;

function harness(options: Readonly<{ platform: NodeJS.Platform; environment?: Readonly<Record<string, string | undefined>>; isTerminal?: boolean;
  settle?: (child: FakeLaunch) => void; startThrows?: boolean }>) {
  const launches: Launched[] = [];
  const children: FakeLaunch[] = [];
  const clock = new ManualClock();
  const browser = createDashboardBrowser({ platform: options.platform, environment: options.environment ?? {}, isTerminal: options.isTerminal ?? true, clock,
    start: (program, argumentsList, platform): BrowserLaunch => {
      launches.push({ program, argumentsList: [...argumentsList], platform });
      if (options.startThrows === true) throw new Error("spawn fixture failure");
      const child = new FakeLaunch();
      children.push(child);
      // Listeners attach after start returns, so the outcome is emitted once they are in place.
      queueMicrotask(() => { (options.settle ?? ((launched) => launched.emit("exit", 0)))(child); });
      return child;
    } });
  return { browser, launches, children, clock };
}

void test("CAI-3134 each desktop platform opens the address with its own opener and nothing else", async () => {
  const cases = [
    { platform: "darwin", environment: {}, expected: { program: "open", argumentsList: [ADDRESS] } },
    { platform: "win32", environment: {}, expected: { program: "rundll32.exe", argumentsList: ["url.dll,FileProtocolHandler", ADDRESS] } },
    { platform: "linux", environment: { DISPLAY: ":0" }, expected: { program: "xdg-open", argumentsList: [ADDRESS] } },
    { platform: "linux", environment: { WAYLAND_DISPLAY: "wayland-0" }, expected: { program: "xdg-open", argumentsList: [ADDRESS] } },
    { platform: "darwin", environment: { SSH_CONNECTION: "", SSH_CLIENT: "", SSH_TTY: "" }, expected: { program: "open", argumentsList: [ADDRESS] } },
  ] as const;
  for (const entry of cases) {
    const { browser, launches, children, clock } = harness({ platform: entry.platform, environment: entry.environment });
    assert.equal(await browser.open(ADDRESS, new AbortController().signal), true, entry.platform);
    assert.deepEqual(launches, [{ ...entry.expected, platform: entry.platform }], entry.platform);
    assert.equal(children[0]?.unrefs, 1);
    assert.equal(clock.pending(), 0, "the ceiling timer is cleared once the opener exits");
  }
});

void test("CAI-3134 no terminal, an ssh session, a Linux box without a display or an unknown platform never launches an opener", async () => {
  const cases: readonly Readonly<{ name: string; platform: NodeJS.Platform; environment: Readonly<Record<string, string>>; isTerminal: boolean }>[] = [
    { name: "redirected output", platform: "darwin", environment: {}, isTerminal: false },
    { name: "SSH_CONNECTION", platform: "darwin", environment: { SSH_CONNECTION: "127.0.0.1 50000 127.0.0.1 22" }, isTerminal: true },
    { name: "SSH_CLIENT", platform: "win32", environment: { SSH_CLIENT: "127.0.0.1 50000 22" }, isTerminal: true },
    { name: "SSH_TTY", platform: "linux", environment: { SSH_TTY: "/dev/pts/1", DISPLAY: ":0" }, isTerminal: true },
    { name: "no display", platform: "linux", environment: {}, isTerminal: true },
    { name: "empty display", platform: "linux", environment: { DISPLAY: "", WAYLAND_DISPLAY: "" }, isTerminal: true },
    { name: "unknown platform", platform: "freebsd", environment: { DISPLAY: ":0" }, isTerminal: true },
  ];
  for (const entry of cases) {
    const { browser, launches } = harness(entry);
    assert.equal(await browser.open(ADDRESS, new AbortController().signal), false, entry.name);
    assert.deepEqual(launches, [], entry.name);
  }
});

await test("CAI-3134 a page opens only when asked and confirmed, and otherwise prints its address alone", async () => {
  const opens: string[] = [];
  const browser = (opened: boolean): DashboardBrowser => ({ open: (url) => { opens.push(url); return Promise.resolve(opened); }, highlight: (text) => `[[${text}]]` });
  const signal = new AbortController().signal;
  const cases: readonly (readonly [Parameters<typeof showBrowserPage>[0], DashboardBrowser | undefined, readonly string[]])[] = [
    [{ address: ADDRESS, name: "codex-lb", local: true, open: true }, browser(true), [`Opened codex-lb in your browser: ${ADDRESS}`]],
    [{ address: ADDRESS, name: "codex-lb", local: true, open: true }, browser(false), ["Open codex-lb in a browser on this machine:", `[[${ADDRESS}]]`]],
    [{ address: ADDRESS, open: true }, undefined, ["Open in a browser:", ADDRESS]],
    [{ address: ADDRESS }, browser(true), ["Open in a browser:", `[[${ADDRESS}]]`]],
  ];
  for (const [page, candidate, expected] of cases) {
    const lines: string[] = [];
    await showBrowserPage(page, candidate, (line) => lines.push(line), signal);
    assert.deepEqual(lines, expected);
  }
  assert.deepEqual(opens, [ADDRESS, ADDRESS], "a page without open never reaches the opener");
  const lines: string[] = [];
  printBrowserAddress({ address: ADDRESS, name: "Cairn" }, browser(true), (line) => lines.push(line));
  assert.deepEqual(lines, ["Open Cairn in a browser:", `[[${ADDRESS}]]`]);
});
