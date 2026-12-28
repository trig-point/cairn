import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { appendFile, lstat, mkdtemp, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { isInstallMachine, parseReceiptJson, parseStageReceipt, sameInstallMachine, writeReceiptFile, type InstallMachine, type ReadyCheck, type StageResult } from "../packages/journeys/support/install-stage-receipts.mts";

type ReceiptRow = { stage: string; json: string };
type Publish = (directory: string, machine: InstallMachine, rows: ReceiptRow[]) => Promise<unknown>;
type Upload = (name: string, file: string, root: string) => Promise<unknown>;

export async function scanMacReceiptRows(run: (command: string, args: string[]) => Promise<string>, directory: string, stages: readonly string[]) {
  const rows = await run('directory=$1; shift; for stage in "$@"; do file="$directory/$stage.json"; if [ -f "$file" ] && [ "$(/usr/bin/stat -f %z "$file")" -le 4096 ]; then /usr/bin/printf "%s\\t" "$stage"; /usr/bin/base64 -i "$file" | /usr/bin/tr -d "\\n"; /usr/bin/printf "\\n"; fi; done', [
    directory, ...stages,
  ]);
  return rows.trimEnd().split("\n").flatMap(line => {
    const [stage, encoded] = line.split("\t");
    return stage && encoded ? [{ stage, json: Buffer.from(encoded, "base64").toString() }] : [];
  });
}

export async function publishInstallStages(directory: string, machine: InstallMachine, rows: readonly ReceiptRow[], upload: Upload): Promise<void> {
  const root = join(directory, "upload"), failed: string[] = [];
  for (const row of rows) {
    const receipt = parseStageReceipt(parseReceiptJson(row.json));
    if (receipt?.stage !== row.stage || !sameInstallMachine(receipt, machine)) continue;
    const filename = `${receipt.stage}.json`;
    const published = join(directory, `published-${filename}`);
    const exists = await lstat(published).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    });
    if (exists) continue;
    await writeReceiptFile(root, filename, receipt);
    const file = join(root, filename);
    try {
      await upload(`install-stage-receipts-${machine.run}-${machine.attempt}-${machine.platform}-${receipt.stage}`, file, root);
      await rename(file, published);
    } catch { failed.push(receipt.stage); }
  }
  if (failed.length) console.error(`::warning::Install receipts unavailable: ${failed.join(", ")}`);
}

const RECEIPT_UPLOAD_MS = 3 * 60_000;

async function waitForReceiptFlush(flush: Promise<unknown>, signal: AbortSignal): Promise<void> {
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  try {
    await Promise.race([
      flush,
      new Promise<void>(resolve => {
        subscription = addAbortListener(signal, () => {
          console.error("::warning::Install stage receipt flush timed out");
          resolve();
        });
      }),
    ]);
  } finally { subscription?.[Symbol.dispose](); }
}

export async function duringReceiptPublication(
  publish: () => Promise<void>,
  operation: (flush: () => Promise<void>) => Promise<void>,
  pause = (signal: AbortSignal) => wait(5_000, undefined, { signal }),
  deadline = () => AbortSignal.timeout(RECEIPT_UPLOAD_MS),
): Promise<void> {
  const stop = new AbortController();
  const publishOnce = () => publish().catch(() => { console.error("::warning::Install stage receipt publication interrupted"); });
  const poll = (async () => {
    while (!stop.signal.aborted) {
      await publishOnce();
      if (!stop.signal.aborted) await pause(stop.signal);
    }
  })().catch((error: unknown) => { if (!stop.signal.aborted) throw error; });

  let final: Promise<void> | undefined;
  const flush = () => final ??= (async () => {
    const signal = deadline();
    stop.abort();
    await waitForReceiptFlush(poll.then(() => signal.aborted ? undefined : publishOnce()), signal);
  })();
  try { await operation(flush); }
  finally { await flush(); }
}

type ControllerRequest =
  | { kind: "receipts"; directory: string; machine: InstallMachine; rows: ReceiptRow[] }
  | { kind: "member-hold" | "member-job" | "member-handoff" | "handoff-key" };
type ControllerMessage = { id: number; request: ControllerRequest };
type ControllerReply = { id: number; value?: string | undefined; failed?: true };

const controllerVariables = [
  "PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "RUNNER_TEMP", "RUNNER_NAME",
  "GITHUB_WORKSPACE", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "GITHUB_SHA", "GITHUB_REPOSITORY", "GITHUB_API_URL",
  "GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY", "CAIRN_INSTALL_MODE", "CAIRN_INSTALL_REINSTALL",
  "CAIRN_INSTALL_BUILD", "CAIRN_INSTALL_DOWNLOADS", "CAIRN_REPLICA_INPUT", "CAIRN_MACOS_GUEST_CONFIG",
  "CAIRN_REPLICA_ACCESS_FILE", "CAIRN_MEMBER_MACHINE", "CAIRN_PAIR_STARTED", "CAIRN_INSTALL_CONTROLLER_RECEIPTS",
  "CAIRN_GUEST_NOT_TESTED", "CAIRN_MEMBER_JOIN_UPLOAD_OUTCOME", "CAIRN_DEPLOYED_JOURNEY_SIGN_IN",
  "CAIRN_TEST_SELECTION", "CAIRN_TELEMETRY_HELPER", "ONNXRUNTIME_NODE_INSTALL_CUDA",
  "CAIRN_PRODUCT_BROWSER_FAILURE", "CAIRN_ONE_COMPUTER_ACCOUNT", "CAIRN_ONE_COMPUTER_REPOSITORY", "CAIRN_ONE_COMPUTER_REPOSITORY_ID",
  "CAIRN_ONE_COMPUTER_GITHUB_KEY",
];

export function launchReceiptController(args: string[], handle: (request: ControllerRequest) => Promise<string | undefined>,
  source = process.env): Promise<void> {
  const env: NodeJS.ProcessEnv = {
    CAIRN_REPLICA_ACCESS_ID: source.CAIRN_REPLICA_ACCESS_TOKEN_ID,
    CAIRN_CLOUDFLARE_FILE: source.NIGHTLY_M1_CLOUDFLARE_TOKEN_FILE,
  };
  for (const variable of controllerVariables) if (source[variable] !== undefined) env[variable] = source[variable];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "inherit", "inherit", "ipc"], windowsHide: true });
    const reply = (message: ControllerReply) => { if (child.connected) child.send(message, () => {}); };
    let publishing: Promise<void> | undefined;
    child.on("message", ({ id, request }: ControllerMessage) => {
      const handled = handle(request).then(value => reply({ id, value }), () => reply({ id, failed: true }));
      if (request.kind === "receipts") publishing = handled;
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      const drained = publishing ? waitForReceiptFlush(publishing, AbortSignal.timeout(RECEIPT_UPLOAD_MS)) : Promise.resolve();
      void drained.then(() => {
        if (code === 0) resolve();
        else reject(new Error(`Mac install controller stopped (${code ?? signal})`));
      }, reject);
    });
  });
}

export function runReceiptAction(args: string[], upload: Upload, actions: Record<Exclude<ControllerRequest["kind"], "receipts">, () => Promise<string | void>>) {
  return launchReceiptController(args, async request => {
    if (request.kind === "receipts") await publishInstallStages(request.directory, request.machine, request.rows, upload);
    else {
      const value = await actions[request.kind]();
      if (typeof value === "string") return value;
    }
    return undefined;
  });
}

let messageId = 0;
export function requestInstallAction(request: ControllerRequest): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const id = ++messageId;
    const unavailable = () => { process.off("message", receive); reject(new Error(`Install action unavailable: ${request.kind}`)); };
    const receive = (reply: ControllerReply) => {
      if (reply.id !== id) return;
      process.off("disconnect", unavailable);
      process.off("message", receive);
      if (reply.failed) reject(new Error(`Install action failed: ${request.kind}`));
      else resolve(reply.value);
    };
    process.on("message", receive);
    process.once("disconnect", unavailable);
    if (process.send) process.send({ id, request }, error => { if (error) { process.off("disconnect", unavailable); unavailable(); } });
    else { process.off("disconnect", unavailable); unavailable(); }
  });
}

export async function readControllerMachine(directory: string, expected: Pick<InstallMachine, "platform" | "run" | "attempt">) {
  const machine = parseReceiptJson(await readFile(join(directory, "machine.json"), "utf8"));
  return isInstallMachine(machine) && machine.platform === expected.platform && machine.run === expected.run && machine.attempt === expected.attempt ? machine : undefined;
}

export async function recordMacReadiness(directory: string, machine: InstallMachine, launch: (phase: (check: ReadyCheck) => void) => Promise<void>) {
  let check: ReadyCheck = "fresh-clone";
  let receipt: StageResult = { stage: "machine-ready", outcome: "passed" };
  try { await launch(phase => { check = phase; }); }
  catch (error) {
    if (error instanceof Error && error.cause === "desktop-session") check = "desktop-session";
    receipt = { stage: "machine-ready", outcome: "blocked", check };
    throw error;
  } finally { await writeReceiptFile(directory, "machine-ready.json", { ...machine, ...receipt }); }
}

export async function withInstallReceiptDirectory(directory: string | undefined, expected: Pick<InstallMachine, "platform" | "run" | "attempt">,
  readGuestRows: () => Promise<ReceiptRow[]>, publish: Publish, operation: (flush: () => Promise<void>) => Promise<void>,
): Promise<void> {
  if (!directory) return operation(async () => {});
  const machine = await readControllerMachine(directory, expected).catch(() => undefined);
  if (!machine) {
    console.error("::warning::Invalid Install receipt identity");
    return operation(async () => {});
  }
  await duringReceiptPublication(async () => {
    const local = await readFile(join(directory, "machine-ready.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    const guestRows = await readGuestRows().catch(() => {
      console.error("::warning::Mac guest stage receipts unavailable");
      return [];
    });
    const rows = guestRows.filter(row => row.stage !== "machine-ready");
    if (local) rows.unshift({ stage: "machine-ready", json: local });
    if (rows.length) await publish(directory, machine, rows);
  }, operation);
}

export async function prepareInstallReceipts(temp: string, output: string, machine: InstallMachine) {
  if (!isInstallMachine(machine)) throw new Error("Invalid Install receipt identity");
  const directory = await mkdtemp(join(temp, "cairn-stage-receipts-"));
  await writeReceiptFile(directory, "machine.json", machine);
  await appendFile(output, `receipt_directory=${directory}\nreceipt_machine=${JSON.stringify(machine)}\n`);
  return { machine, directory };
}
