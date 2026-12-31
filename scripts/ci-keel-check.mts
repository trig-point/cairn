#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { KeelRead } from "../packages/contract/src/keel.ts";
import { changedPaths, ciBase, ciEvent, isQueuePush, type CiEvent } from "./ci-package-selection.mts";

function formatKeelFinding(path: string, result: Exclude<KeelRead, { status: "read" }>): string {
  if (result.status === "unavailable") return `${path}: no keel block; convert this file to a json keel block first`;
  const where = [result.line === null ? "" : `line ${result.line}`, result.task === null ? "" : `task ${result.task}`].filter(Boolean).join(", ");
  return `${path}: ${result.reason}${where === "" ? "" : ` at ${where}`}: ${result.detail}`.replace(/[\n\r\u2028\u2029\u0085\v\f]+/gu, " ");
}

export async function checkChangedKeels(paths: readonly string[], read: (path: string) => string | undefined): Promise<string[]> {
  const plans = paths.filter((path) => /^openspec\/changes\/(?!archive\/)[^/]+\/tasks\.md$/u.test(path));
  if (plans.length === 0) return [];
  const { readKeel } = await import("../packages/contract/src/keel.ts");
  const findings: string[] = [];
  for (const path of plans) {
    let document: string | undefined;
    try { document = read(path); }
    catch (error) {
      findings.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (document === undefined) continue;
    const result = readKeel(document, null);
    if (result.status !== "read") findings.push(formatKeelFinding(path, result));
  }
  return findings;
}

export type KeelCheckIO = Readonly<{
  readDiff?: (root: string, event: CiEvent) => string[] | null;
  read?: (path: string) => string | undefined;
}>;

export async function checkCiKeels(root: string, environment = process.env, io: KeelCheckIO = {}): Promise<string[]> {
  const event = ciEvent(environment);
  if (event.eventName !== "pull_request" && !isQueuePush(event)) return [];
  const readDiff = io.readDiff ?? ((directory: string, ciEventValue: CiEvent) => {
    const base = ciBase(directory, ciEventValue);
    return base === undefined ? null : changedPaths(directory, undefined, base);
  });
  const paths = readDiff(root, event);
  if (paths === null) throw new Error("Cannot read the CI diff for keel checks");
  return checkChangedKeels(paths, io.read ?? ((path) => {
    const file = resolve(root, path);
    if (statSync(file, { throwIfNoEntry: false }) === undefined) return undefined;
    return readFileSync(file, "utf8");
  }));
}
