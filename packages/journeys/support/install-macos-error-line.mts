import { stripVTControlCharacters } from "node:util";
import { AccessFailure, safeAccessError } from "./install-access.mts";
import { redactKnownText } from "./install-helper-diagnostic.mts";

const LIMIT = 320;
const stepRow = /^\[timing\] \S+ exit=(\S+) ms=\d+ setup (\S+)$/u;
const noise = /^(?:\s*$|\[timing\] |cairn: |Log: |\d{4}-\d\d-\d\dT[\d:.]+Z )/u;
const prerequisites = /^(?:cairn: )?Install these prerequisites, then rerun:$/u;
// The process the bootstrap starts setup in: its row ends that process's output.
const setupProcess = /^\[timing\] \S+ exit=(\S+) ms=\d+ node --disable-warning=ExperimentalWarning$/u;
const bootstrapError = /^cairn: /u;
// Tools install.sh runs that write their own errors.
const toolError = /^(?:curl: \(\d+\) |(?:shasum|tar|mkdir|mktemp|mv|cp|chmod): )/u;
const setupError = /^(?:setup: |Cannot run setup\.$|\w*Error(?: \[\w+\])?: )/u;
// Unlike the shared pattern, anchored so that a word such as "task-runner" is not read as a key.
const credential = new RegExp(`(?<![A-Za-z0-9])(?:eyJ[A-Za-z0-9_-]+\\.|(?:gh[pousr]_|${["github", "pat_"].join("_")}|${["s", "k-"].join("")})[A-Za-z0-9_-]+)`, "u");

/** Every line install.sh can write to stderr itself, read from its own `echo ... >&2` commands. */
function scriptErrors(script: string): RegExp[] {
  return [...script.matchAll(/echo (['"])(.*?)\1 >&2/gu)].map(([, , text]) =>
    new RegExp(`^${text!.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\\\$\w+/gu, ".+")}$`, "u"));
}

/** The first line a writer of errors wrote; a heading that ends in ":" takes its first item. */
function errorAt(lines: string[], index: number): string | undefined {
  const line = lines[index]?.split(" Log: ", 1)[0];
  return line?.endsWith(":") ? `${line} ${lines[index + 1]?.trim() ?? ""}`.trim() : line;
}

function stepError(lines: string[]): { reason: string | undefined } | undefined {
  let started = 0;
  for (const [index, line] of lines.entries()) {
    const row = stepRow.exec(line);
    if (!row) continue;
    const [, exit, step] = row;
    if (exit === "0") { started = index + 1; continue; }
    const reason = lines.slice(index + 1).find(next => next.startsWith(`${step}: `))?.split(" Log: ", 1)[0];
    // A step that threw prints no reason of its own; setup prints the error further down.
    if (!reason && exit === "error") continue;
    if (!reason?.startsWith(`${step}: Step action failed.`)) return { reason };
    const cause = lines.slice(started, index).findLast(earlier => !noise.test(earlier));
    return { reason: cause ? `${cause.trim()}; ${reason}` : reason };
  }
  return undefined;
}

/** The first error a Mac install log names, uncleaned, or nothing when nobody wrote one. */
function firstInstallError(log: string, script: string): string | undefined {
  const lines = stripVTControlCharacters(log).split(/\r?\n/u);
  const step = stepError(lines);
  if (step) return step.reason;
  const rows = lines.flatMap((line, index) => setupProcess.test(line) ? [index] : []);
  const last = rows.at(-1);
  if (last === undefined) {
    const shell = scriptErrors(script);
    const found = lines.findIndex(line => bootstrapError.test(line) || toolError.test(line) || shell.some(shape => shape.test(line)));
    return found < 0 ? undefined : errorAt(lines, found);
  }
  // After setup's process only the bootstrap writes, so its printer's line needs no list.
  const after = lines.findIndex((line, index) => index > last && bootstrapError.test(line));
  if (after >= 0) return errorAt(lines, after);
  if (setupProcess.exec(lines[last]!)![1] === "0") return undefined;
  const output = lines.slice((rows.at(-2) ?? -1) + 1, last);
  const found = output.findIndex(line => prerequisites.test(line) || setupError.test(line));
  if (found >= 0) return errorAt(output, found);
  // Setup prints a thrown error's bare message as the last thing its process writes.
  return output.findLast(line => !noise.test(line) && !/^(?:Bootstrap log: |\S+: Checked$)/u.test(line))?.split(" Log: ", 1)[0];
}

/** Keeps hosts, paths and commits; returns nothing for a line that cannot be shown. */
function cleanInstallLine(text: string, secrets: readonly string[]): string | undefined {
  const line = redactKnownText(stripVTControlCharacters(text).replaceAll("\t", " ").trim(), secrets);
  if ([...line].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) || credential.test(line)) return undefined;
  const mask = (part: string) => part.replace(/[A-Za-z0-9+/_=-]{32,}/gu, run => /^(?:[a-z]+-)?[a-f0-9]{40}$/u.test(run) ? run : "[redacted]");
  // A path or address is masked part by part; anywhere else "/" can belong to a base64 secret.
  return line.replace(/\S+/gu, word => /^["'(<]*(?:~|\.{0,2})\/|:\/\//u.test(word) ? word.split("/").map(mask).join("/") : mask(word))
    .replaceAll("`", "'").slice(0, LIMIT);
}

/** `read` is absent when the log, the token or the script could not be read. */
export type BootstrapFailure = { exit: number; read?: { log: string; secrets: readonly string[]; script: string } };

/** The one summary line for a failed Mac install or health stage. */
export function installErrorSummary(stage: string, error: unknown, secrets: readonly string[], evidence: { log: string; attempt: string }): string {
  const bootstrap = (error as { bootstrap?: BootstrapFailure } | null)?.bootstrap;
  let text: string | undefined;
  if (bootstrap) text = bootstrap.read && firstInstallError(bootstrap.read.log, bootstrap.read.script);
  else if (error instanceof AccessFailure) text = safeAccessError(error);
  else if (error instanceof Error) text = [error.message, error.cause instanceof Error ? error.cause.message : ""].filter(Boolean).join(": ").split(/\r?\n/u, 1)[0];
  else text = String(error);
  const shown = text ? cleanInstallLine(text, [...secrets, ...bootstrap?.read?.secrets ?? []]) : undefined;
  const pointer = bootstrap && !shown ? `; see ${evidence.log} in macos-guest-evidence-${evidence.attempt}` : "";
  const missing = bootstrap && !bootstrap.read ? "Error line unavailable" : "No error line";
  return `\nMac ${stage} error${bootstrap ? ` (bootstrap exit ${bootstrap.exit})` : ""}: ${shown ? `\`${shown}\`` : text ? "[withheld]" : missing}${pointer}\n`;
}
