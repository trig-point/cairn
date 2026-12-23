import { stripVTControlCharacters } from "node:util";
import { AccessFailure, safeAccessError } from "./install-access.mts";
import { redactKnownText } from "./install-helper-diagnostic.mts";

const LIMIT = 320;
const stepRow = /^\[timing\] \S+ exit=(\S+) ms=\d+ setup (\S+)$/u;
const noise = /^(?:\s*$|\[timing\] |cairn: |Log: |\d{4}-\d\d-\d\dT[\d:.]+Z )/u;
const prerequisites = /^(?:cairn: )?(Install these prerequisites, then rerun:)$/u;
// curl from install.sh; the rest from bootstrap-checkout.mts and setup-runner.ts.
const refusal = /^(?:curl: \(\d+\) |setup: |Cannot run setup\.$|cairn: (?:No (?:Cairn )?archive for this commit|Cannot (?:download |check the Cairn archive|unpack the Cairn archive|run setup from )|Cairn archive |Download (?:redirect|exceeded) ))/u;
// Unlike the shared pattern, anchored so that a word such as "task-runner" is not read as a key.
const credential = new RegExp(`(?<![A-Za-z0-9])(?:eyJ[A-Za-z0-9_-]+\\.|(?:gh[pousr]_|${["github", "pat_"].join("_")}|${["s", "k-"].join("")})[A-Za-z0-9_-]+)`, "u");

/** The first error a Mac install log names, uncleaned, or nothing when no known shape is in it. */
export function firstInstallError(log: string): string | undefined {
  const lines = stripVTControlCharacters(log).split(/\r?\n/u);
  let started = 0;
  for (const [index, line] of lines.entries()) {
    const row = stepRow.exec(line);
    if (!row) continue;
    const [, exit, step] = row;
    if (exit === "0") { started = index + 1; continue; }
    const reason = lines.slice(index + 1).find(next => next.startsWith(`${step}: `))?.split(" Log: ", 1)[0];
    if (!reason?.startsWith(`${step}: Step action failed.`)) return reason;
    const cause = lines.slice(started, index).findLast(earlier => !noise.test(earlier));
    return cause ? `${cause.trim()}; ${reason}` : reason;
  }
  for (const [index, line] of lines.entries()) {
    const heading = prerequisites.exec(line)?.[1];
    if (heading) return `${heading} ${lines[index + 1]?.trim() ?? ""}`.trim();
    if (refusal.test(line)) return line.split(" Log: ", 1)[0];
  }
  return undefined;
}

/** Keeps hosts, paths and commits; returns nothing for a line that cannot be shown. */
export function cleanInstallLine(text: string, secrets: readonly string[]): string | undefined {
  const line = redactKnownText(stripVTControlCharacters(text).replaceAll("\t", " ").trim(), secrets);
  if ([...line].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) || credential.test(line)) return undefined;
  const mask = (part: string) => part.replace(/[A-Za-z0-9+/_=-]{32,}/gu, run => /^(?:[a-z]+-)?[a-f0-9]{40}$/u.test(run) ? run : "[redacted]");
  // A path or address is masked part by part; anywhere else "/" can belong to a base64 secret.
  return line.replace(/\S+/gu, word => /^["'(<]*(?:~|\.{0,2})\/|:\/\//u.test(word) ? word.split("/").map(mask).join("/") : mask(word))
    .replaceAll("`", "'").slice(0, LIMIT);
}

export type BootstrapFailure = { exit: number; log: string | undefined; secrets: readonly string[] };

/** The one summary line for a failed Mac install or health stage. */
export function installErrorSummary(stage: string, error: unknown, secrets: readonly string[], attempt: string): string {
  const bootstrap = (error as { bootstrap?: BootstrapFailure } | null)?.bootstrap;
  let text: string | undefined;
  if (bootstrap?.log !== undefined) text = firstInstallError(bootstrap.log);
  else if (error instanceof AccessFailure) text = safeAccessError(error);
  else if (error instanceof Error) text = [error.message, error.cause instanceof Error ? error.cause.message : ""].filter(Boolean).join(": ").split(/\r?\n/u, 1)[0];
  else text = String(error);
  const shown = text ? cleanInstallLine(text, [...secrets, ...bootstrap?.secrets ?? []]) : undefined;
  const pointer = bootstrap && !shown ? `; see install-bootstrap.log in macos-guest-evidence-${attempt}` : "";
  return `\nMac ${stage} error${bootstrap ? ` (bootstrap exit ${bootstrap.exit})` : ""}: ${shown ? `\`${shown}\`` : text ? "[withheld]" : "No error line"}${pointer}\n`;
}
