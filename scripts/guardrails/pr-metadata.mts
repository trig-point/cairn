#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { emitHelperRun } from "../../packages/cli/src/command-telemetry.ts";
import { LINEAR_WEB_ORIGIN } from "../../packages/contract/src/linear-team-keys.ts";
import { isMainModule } from "../main-module.mts";

const titlePattern = /^(?:feat|fix|refactor|perf|test|docs|chore|ci|build|style|revert)(?:\([a-z0-9][a-z0-9._/-]*\))?!?: (\S(?:[^\r\n]*\S)?) \((CAI-[1-9]\d*)\)$/u;
const ticketPattern = /\(CAI-\d+\)/gu;
const linearOriginPattern = LINEAR_WEB_ORIGIN.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const linearLinkPattern = new RegExp(String.raw`(?:^|[\s([<>*":])${linearOriginPattern}/[a-z0-9][a-z0-9-]*/issue/(CAI-[1-9]\d*)(?=$|[/?#\s)>]|[.,;!:](?=$|[\s)>]))`, "gu");

export function checkPrTitle(title: string): string | undefined {
  const match = titlePattern.exec(title);
  if (!match || [...title.matchAll(ticketPattern)].length !== 1) return undefined;
  return match[2];
}

function withoutFencedCode(body: string): string {
  let fence = "";
  return body.split(/\r?\n/u).map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line.replace(/^(?: {0,3}>[ \t]?)+/u, ""));
    if (fence) {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && /^\s*$/u.test(marker[2]!)) fence = "";
      return "";
    }
    if (marker && (marker[1]![0] !== "`" || !marker[2]!.includes("`"))) { fence = marker[1]!; return ""; }
    return line;
  }).join("\n").replace(/(?<!`)(`+)(?!`)[^\r\n]*?(?<!`)\1(?!`)|<!--[\s\S]*?(?:-->|$)/gu, "");
}

export function checkPrMetadata(title: string, body: string): string[] {
  const ticket = checkPrTitle(title);
  const errors: string[] = [];
  if (!ticket) errors.push("PR title must use type(scope): summary (CAI-123), with an allowed type and exactly one ticket key");
  const links = [...withoutFencedCode(body).matchAll(linearLinkPattern)].map((match) => match[1]);
  if (ticket ? !links.includes(ticket) : links.length === 0) {
    errors.push(`PR body must link to ${LINEAR_WEB_ORIGIN}/<workspace>/issue/${ticket ?? "CAI-123"}${ticket ? " matching the title" : " with the ticket key"}`);
  }
  return errors;
}

export function runPrMetadata(options: { eventPath?: string | undefined; eventName?: string | undefined; read: (path: string) => string }): string[] | null {
  if (!options.eventPath || (options.eventName && !options.eventName.startsWith("pull_request"))) return null;
  const event: unknown = JSON.parse(options.read(options.eventPath));
  if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error("Invalid GitHub event");
  if (!("pull_request" in event)) {
    if (options.eventName?.startsWith("pull_request")) throw new Error("PR event has no pull_request");
    return null;
  }
  const request = event.pull_request;
  if (!request || typeof request !== "object" || Array.isArray(request) || !("title" in request) || typeof request.title !== "string") throw new Error("PR event needs a title string");
  if (!("body" in request) || (request.body !== null && typeof request.body !== "string")) throw new Error("PR event needs a string or null body");
  return checkPrMetadata(request.title, request.body ?? "");
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const startedAt = process.hrtime.bigint();
  try {
    const errors = runPrMetadata({ eventPath: process.env.GITHUB_EVENT_PATH, eventName: process.env.GITHUB_EVENT_NAME, read: (path) => readFileSync(path, "utf8") });
    if (errors?.length) throw new Error(errors.join("\n"));
    process.stdout.write(errors === null ? "PR metadata skipped: no PR event\n" : "PR metadata checked\n");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  } finally {
    await emitHelperRun("pr-metadata.mts", startedAt, Number(process.exitCode ?? 0), process.env);
  }
}
