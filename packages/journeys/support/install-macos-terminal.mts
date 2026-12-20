import { chmod, lstat, mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { safeDiagnosticLine } from "./install-helper-diagnostic.mts";

type Terminal = {
  runGuest: (shell: string, args?: string[]) => Promise<string>;
  typeLine: (line: string) => Promise<void>;
  sendKeys: (keys: string) => Promise<void>;
  report: (message: string) => Promise<void>;
};

const frontWindow = `/usr/bin/osascript -l JavaScript -e '
ObjC.import("AppKit"); ObjC.import("CoreGraphics");
const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
const windows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0)));
const front = windows.find(window => window.kCGWindowLayer === 0 && window.kCGWindowOwnerPID === app.processIdentifier);
JSON.stringify({app: app.bundleIdentifier.js, id: front?.kCGWindowNumber, title: front?.kCGWindowName});
'`;

// What a person sees once login has finished: the Dock, Finder and the menu bar running for the console user. Terminal's
// windows are listed so the caller can tell when the ones it restores at login have stopped changing.
const desktopState = `user=$(/usr/bin/stat -f %Su /dev/console)
missing=()
for name in Dock Finder SystemUIServer; do /usr/bin/pgrep -qx -u "$user" "$name" || missing+=("$name"); done
windows=$(/usr/bin/osascript -l JavaScript -e '
ObjC.import("CoreGraphics");
const windows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(0, 0)));
if (!Array.isArray(windows)) throw new Error("no window list");
JSON.stringify(windows.filter(window => window.kCGWindowLayer === 0 && window.kCGWindowOwnerName === "Terminal").map(window => [window.kCGWindowNumber, window.kCGWindowName ?? "", Boolean(window.kCGWindowIsOnscreen)]));
') || windows=unreadable
/bin/echo "missing: \${missing[*]}"
/bin/echo "terminal: $windows"`;

// Window titles are set by guest processes, so the per-poll log line screens them like the focus errors do.
function shownWindows(windows: string): string {
  try {
    const rows = JSON.parse(windows) as [number, string, boolean][];
    return JSON.stringify(rows.map(([id, title, onScreen]) => [id, title ? safeDiagnosticLine(title.slice(0, 120), []) ?? "[withheld]" : "", onScreen]));
  } catch { return windows === "unreadable" ? "unreadable" : "[unparsed]"; }
}

type DesktopWait = { runGuest: Terminal["runGuest"]; pause: () => Promise<void>; now?: () => number };

type DesktopRead = { problem?: string; windows?: string };

/** Reads one desktop state and names what is not ready; `windows` is set only when it may count toward stability. */
async function readDesktop(runGuest: Terminal["runGuest"], previous: string | undefined, at: number): Promise<DesktopRead> {
  try {
    const [missingLine = "", terminalLine = ""] = (await runGuest(desktopState)).trim().split("\n");
    const missing = missingLine.replace(/^missing:\s*/u, "").trim().split(/\s+/u).filter(Boolean), windows = terminalLine.replace(/^terminal:\s*/u, "");
    console.log(`Desktop check at ${new Date(at).toISOString()}: missing ${missing.join(", ") || "none"}; Terminal windows ${shownWindows(windows)}`);
    if (missing.length) return { problem: `${missing.join(", ")} not running for the console user` };
    if (windows === "unreadable") return { problem: "Terminal's windows could not be read" };
    return windows === previous ? { windows } : { problem: "Terminal's restored windows were still changing", windows };
  } catch (error) { return { problem: `the desktop check failed: ${error instanceof Error ? error.message : String(error)}` }; }
}

/** Polls until the guest desktop has finished starting, so the task window never opens into a login still in progress. */
export async function waitForDesktop({ runGuest, pause, now = Date.now }: DesktopWait, deadline: number): Promise<void> {
  let previous: string | undefined;
  for (;;) {
    const read = await readDesktop(runGuest, previous, now());
    previous = read.windows;
    // A desktop that settles only after the deadline still fails here, so the error names the desktop, not a later started.json wait.
    if (now() >= deadline) throw new Error(read.problem ? `The guest desktop did not finish starting: ${read.problem}` : "The guest desktop finished starting only after the start deadline");
    if (!read.problem) return;
    await pause();
  }
}

// Zsh disables canonical input and kernel echo when its foreground line editor owns the terminal.
const waitForShell = `
deadline=$((SECONDS + 10))
while (( SECONDS < deadline )); do
  for pid in $(/usr/sbin/lsof -a -d cwd -c zsh -t -- "$1" 2>/dev/null); do
    read -r device group foreground command < <(/bin/ps -p "$pid" -o tty=,pgid=,tpgid=,comm=)
    [[ "$command" == "-zsh" && "$group" == "$foreground" && -c "/dev/$device" ]] || continue
    flags=$(/bin/stty -a -f "/dev/$device")
    [[ "$flags" == *" -icanon "* && "$flags" == *" -echo "* ]] || continue
    /usr/bin/printf '%s\\n' "$pid:/dev/$device" > "$1/shell" || exit 1
    /usr/bin/printf '\\033]0;%s\\007' "Cairn task \${1:t}" > "/dev/$device" || exit 1
    echo ready; exit 0
  done
  /bin/sleep 0.1
done
echo timeout`;

// A guest process can set any window title, and these errors reach the job log.
function shownWindow(front: { id?: number; title?: string }): string {
  const title = front.title ? safeDiagnosticLine(front.title.slice(0, 120), []) ?? "[withheld]" : "";
  return `id ${front.id ?? "none"}, title ${JSON.stringify(title)}`;
}

async function requireWindow(terminal: Terminal, expected: string | number, phase: "before typing" | "after typing"): Promise<number> {
  const front = JSON.parse(await terminal.runGuest(frontWindow)) as { app: string; id?: number; title?: string };
  if (front.app !== "com.apple.Terminal") throw new Error(`Guest Terminal is not frontmost ${phase} (frontmost: ${front.app || "unknown"}, ${shownWindow(front)})`);
  // Terminal can replace the custom title with the launch folder name once the shell is ready.
  const titleTag = front.title?.replace(/^Cairn task /u, "").split(" ", 1)[0];
  if (!front.id || (typeof expected === "number" ? front.id !== expected : titleTag !== expected)) {
    throw new Error(`The intended guest Terminal window is not frontmost ${phase} (front: ${shownWindow(front)})`);
  }
  return front.id;
}

// Window order is front to back, off-screen windows included. Titles come from the same no-permission listing as the focus check;
// ttys and start times come from ps, because Terminal's own scripting needs an Automation grant. Each section records its exit status.
const terminalWindows = `/usr/bin/osascript -l JavaScript -e '
ObjC.import("AppKit"); ObjC.import("CoreGraphics");
const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
const windows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(0, 0))).filter(window => window.kCGWindowLayer === 0);
const front = windows.find(window => window.kCGWindowIsOnscreen && window.kCGWindowOwnerPID === app.processIdentifier);
const row = window => ({owner: window.kCGWindowOwnerName, id: window.kCGWindowNumber, title: window.kCGWindowName, onScreen: Boolean(window.kCGWindowIsOnscreen)});
JSON.stringify({frontApp: app.bundleIdentifier.js, front: front ? row(front) : null, windows: windows.filter(window => window.kCGWindowOwnerName === "Terminal").map(row)});
'
/bin/echo "windows exit: $?"
/bin/echo "accepted shell: $(/bin/cat "$1/shell" 2>/dev/null)"
/bin/echo "processes attached to Terminal ttys:"
/bin/ps -axo tty=,pid=,ppid=,lstart=,comm= | /usr/bin/awk '$1 ~ /^ttys/'
/bin/echo "processes exit: \${pipestatus[1]}"`;

async function recordWindows(terminal: Terminal, directory: string, folder: string): Promise<void> {
  try {
    await mkdir(folder, { mode: 0o700, recursive: true });
    await writeFile(join(folder, "terminal-windows.txt"), await terminal.runGuest(terminalWindows, [directory]), { mode: 0o600 });
  } catch { console.log("Missing record: guest Terminal windows"); }
}

const prepare = `set -e
/usr/bin/defaults write com.apple.WindowManager EnableStandardClickToShowDesktop -bool false
folder=$(/usr/bin/mktemp -d "$1/terminal.XXXXXX")
/bin/cat > "$folder/start-\${folder:t}.zsh" <<'GUEST'
[[ "$$:$TTY" == "$(<./shell)" ]] || return 1
/usr/bin/printf '%s\\n' "$$:$TTY" > ./accepted || return 1
GUEST
/usr/bin/printf '%s\\n' "$2" >> "$folder/start-\${folder:t}.zsh"
/usr/bin/open -b com.apple.Terminal "$folder"
/bin/echo "$folder"`;

const acknowledged = `deadline=$((SECONDS + 3))
while [[ ! -s "$1/accepted" ]] && (( SECONDS < deadline )); do /bin/sleep 0.1; done
[[ -s "$1/accepted" && "$(<"$1/accepted")" == "$(<"$1/shell")" ]] && echo accepted || echo missing`;

async function captureDesktop(terminal: Terminal, folder: string): Promise<void> {
  const screenshot = join(folder, "terminal.png");
  try {
    await mkdir(folder, { mode: 0o700, recursive: true });
    await terminal.sendKeys(`capture '${screenshot.replaceAll("'", "'\\''")}'\n`);
    if (!(await lstat(screenshot)).size) throw new Error("Empty capture");
    await chmod(screenshot, 0o600);
    await terminal.report(`Private macOS boot desktop: ${screenshot}`);
  } catch { console.log("Missing capture: macOS boot desktop"); }
}

export async function typeTerminalTask(terminal: Terminal, workDirectory: string, line: string, folder: string, deadline = Number.POSITIVE_INFINITY): Promise<void> {
  let directory: string;
  let window: number;
  try {
    directory = (await terminal.runGuest(prepare, [workDirectory, line])).trim();
    const tag = basename(directory);
    if (!/^terminal\.[a-zA-Z0-9]{6}$/u.test(tag)) throw new Error("Missing guest Terminal run directory");
    let shell: string;
    try { shell = (await terminal.runGuest(waitForShell, [directory])).trim(); }
    finally { await recordWindows(terminal, directory, folder); }
    if (shell !== "ready") throw new Error("Guest Terminal shell did not become ready");
    window = await requireWindow(terminal, tag, "before typing");
    if (Date.now() >= deadline) throw new Error("The guest task start deadline passed before typing");
    await terminal.typeLine(`source ./start-${tag}.zsh`);
  } finally { await captureDesktop(terminal, folder); }
  await requireWindow(terminal, window, "after typing");
  if ((await terminal.runGuest(acknowledged, [directory])).trim() !== "accepted") throw new Error("The intended guest Terminal shell did not acknowledge the task");
}
