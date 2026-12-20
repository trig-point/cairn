import { claudeStatePath } from "./stand-in-model.mts";
import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { helperFailureLine } from "./install-helper-diagnostic.mts";
import { HERDR_CAPTURE_CEILING_MS } from "../../../ci/install-screens.mts";
import { captureVisibleHerdrPanes } from "./install-run-files.mts";

const execute = promisify(execFile);
export const failureReceipt = "failure-captures.jsonl";
type Capture = (file: string) => Promise<void>;
type Targets = Record<string, Capture>;
type Schedule = (tick: () => Promise<void>) => () => void;
type CaptureError = Error & { code?: number | string; signal?: string | null; stderr?: unknown };

async function captureCommand(program: string, args: string[], env = process.env, target = basename(program)): Promise<string> {
  const began = performance.now(), signal = AbortSignal.timeout(4_500);
  const report = (code: number | string | null | undefined, exitSignal: string | null | undefined, stderr: unknown) => console.error(helperFailureLine({ operation: `capture ${target}`,
    fileClass: "output-directory", code, signal: exitSignal, ceilingHit: signal.aborted, elapsedMs: performance.now() - began, stderr: typeof stderr === "string" ? stderr : "" }));
  const { stdout, stderr } = await execute(program, args, { env, signal, windowsHide: true })
    .catch((error: CaptureError) => { report(error.code, error.signal, error.stderr); throw error; });
  if (!stdout.trim()) { report(0, null, stderr); throw new Error("Capture returned no output"); }
  return stdout;
}

const windowsDesktop = String.raw`
$ErrorActionPreference = 'Stop'
if ((Get-Process -Id $PID).SessionId -ne 1 -or $env:USERNAME -ine 'person' -or
    -not @(Get-Process explorer | Where-Object SessionId -eq 1).Count) { throw 'Desktop session 1 is unavailable' }
`;

function windowsCapture(target: string, source: string, env = process.env): Promise<string> {
  return captureCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(windowsDesktop + source, "utf16le").toString("base64")], env, target);
}

export function captureTargets(lanes: string[], configHome?: string, tools?: string, stateHome = process.env.XDG_STATE_HOME): { readiness: Targets; failure: Targets } {
  const windows = process.platform === "win32";
  const herdrEnv: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: stateHome };
  for (const key of ["HERDR_SESSION", "HERDR_SOCKET_PATH", "HERDR_CLIENT_SOCKET_PATH", "HERDR_PANE_ID"]) delete herdrEnv[key];
  let sessionCheck: Promise<string> | undefined;
  const verifySession = () => windows ? sessionCheck ??= windowsCapture("session-check", "Write-Output verified") : undefined;
  const fileText = (file: string, value: string) => writeFile(file, value, { mode: 0o600, flag: "wx" });
  const readiness: Targets = {
    "desktop.png": async file => {
      if (windows) {
        await windowsCapture("desktop.png", String.raw`
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$screen = [Windows.Forms.SystemInformation]::VirtualScreen
if ($screen.Width -lt 1 -or $screen.Height -lt 1) { throw 'Desktop size missing' }
$bitmap = New-Object Drawing.Bitmap($screen.Width,$screen.Height)
try {
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  try {
    $graphics.CopyFromScreen($screen.Left,$screen.Top,0,0,$screen.Size)
    $bitmap.Save($env:CAIRN_CAPTURE_PNG,[Drawing.Imaging.ImageFormat]::Png)
  } finally { $graphics.Dispose() }
} finally { $bitmap.Dispose() }
Write-Output saved
`, { ...process.env, CAIRN_CAPTURE_PNG: file });
      } else {
        await execute("/usr/sbin/screencapture", ["-x", "-m", "-t", "png", file], { signal: AbortSignal.timeout(4_500), windowsHide: true });
      }
    },
    "panes.txt": async file => {
      if (!configHome || !tools) throw new Error("Installed Herdr location unavailable");
      const signal = AbortSignal.timeout(HERDR_CAPTURE_CEILING_MS);
      await verifySession();
      const result = await captureVisibleHerdrPanes(tools, herdrEnv, signal);
      await fileText(file, result.text);
      if (!result.complete) throw new Error("One or more panes unavailable");
    },
  };
  return { readiness, failure: {
    ...readiness,
    "trust.json": async file => {
      await verifySession();
      const { projects } = JSON.parse(await readFile(claudeStatePath(homedir()), "utf8")) as { projects?: Record<string, Record<string, unknown>> };
      const normalize = (path: string) => windows ? path.replaceAll("\\", "/") : path;
      const entries = Object.entries(projects ?? {});
      if (lanes.length === 0) throw new Error("Lane folder unavailable");
      const trust = Object.fromEntries(lanes.map(lane => {
        const entry = entries.find(([key]) => normalize(key) === normalize(lane))?.[1];
        return [basename(lane), Object.fromEntries(Object.entries(entry ?? {}).filter(([key, value]) => key === "hasTrustDialogAccepted" && typeof value === "boolean"))];
      }));
      await fileText(file, JSON.stringify(trust));
      if (Object.values(trust).some(entry => Object.keys(entry).length === 0)) throw new Error("One or more trust entries unavailable");
    },
    "cpu.txt": async file => {
      const rows = windows
        ? await windowsCapture("cpu.txt", "$desktopIds = @(Get-Process | Where-Object SessionId -eq 1 | Select-Object -ExpandProperty Id); Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { $desktopIds -contains $_.IDProcess } | Sort-Object PercentProcessorTime -Descending | Select-Object -First 20 IDProcess,Name,PercentProcessorTime | Format-Table -AutoSize | Out-String")
        : await captureCommand("/bin/ps", ["-axo", "pid,pcpu,ucomm", "-r"]).then(output => output.split("\n").slice(0, 21).join("\n"));
      await fileText(file, rows);
    },
  } };
}

export async function saveCapture(folder: string, label: string, targets: Targets, now = () => new Date()): Promise<void> {
  const timestamp = now().toISOString();
  const safeLabel = label.replace(/[^a-z0-9-]/giu, "-");
  const stem = `${safeLabel.toLowerCase()}-${timestamp.toLowerCase().replace(/[:.]/gu, "-")}-${randomUUID()}`;
  const results = await Promise.all(Object.entries(targets).map(async ([target, capture]) => {
    const name = `${stem}-${target}`, file = join(folder, name);
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await capture(file);
      if ((await stat(file)).size === 0) throw new Error("Empty capture");
      return { target, status: "saved", file: name };
    } catch {
      console.log(`Missing capture: ${safeLabel} ${target}`);
      return { target, status: "missing" };
    }
  }));
  await writeCaptureReceipt(folder, safeLabel, timestamp, results);
}

const receiptWriteFailure = (label: string) => `Could not write ${failureReceipt}: ${label.replace(/[^a-z0-9-]/giu, "-")}`;
const writeCaptureReceipt = (folder: string, label: string, timestamp: string, results: { target: string; status: string }[]): Promise<void> =>
  appendFile(join(folder, failureReceipt), JSON.stringify({ label, timestamp, results }) + "\n", { mode: 0o600 })
    .catch(() => { throw new Error(receiptWriteFailure(label)); });

export async function captureOnFailure<Result>(work: () => Promise<Result>, folder: string, label: string, targets: Targets): Promise<Result> {
  try { return await work(); }
  catch (error) {
    await keepFailureCapture(label, () => saveCapture(folder, label, targets));
    throw error;
  }
}
export async function keepFailureCapture(label: string, capture: () => Promise<void>): Promise<void> {
  try { await capture(); }
  catch (error) { console.log(error instanceof Error && error.message === receiptWriteFailure(label)
    ? error.message : `Missing capture: ${label} desktop.png, panes.txt, trust.json, cpu.txt`); }
}

const everyFiveSeconds: Schedule = tick => {
  const timer = setInterval(() => { void tick(); }, 5_000);
  return () => clearInterval(timer);
};

export function startReadinessCapture(folder: string, targets: Targets, schedule = everyFiveSeconds, now?: () => Date): () => Promise<void> {
  let pending: Promise<void> | undefined;
  const skipped: Promise<void>[] = [], failures: unknown[] = [];
  const rememberFailure = (error: unknown) => { failures.push(error); };
  const tick = () => {
    if (pending) {
      const timestamp = (now?.() ?? new Date()).toISOString();
      const missing = Object.keys(targets).map(target => ({ target, status: "missing" }));
      console.log("Missing readiness sample: previous capture still running");
      skipped.push(pending.then(() => writeCaptureReceipt(folder, "readiness", timestamp, missing)).catch(rememberFailure));
      return pending;
    }
    pending = saveCapture(folder, "readiness", targets, now).catch(rememberFailure).finally(() => { pending = undefined; });
    return pending;
  };
  void tick();
  const stop = schedule(tick);
  return async () => { stop(); await Promise.all([pending, ...skipped]); if (failures.length) throw failures[0]; };
}
