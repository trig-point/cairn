#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { changedPaths, ciBase, ciEvent, isQueuePush } from "./ci-package-selection.mts";

export async function checkChangedKeels(paths: readonly string[], read: (path: string) => string | undefined): Promise<void> {
  const plans = paths.filter((path) => /^openspec\/changes\/(?!archive\/)[^/]+\/tasks\.md$/u.test(path));
  if (plans.length === 0) return;
  const { readKeel } = await import("../packages/contract/src/keel.ts");
  for (const path of plans) {
    const document = read(path);
    if (document === undefined) continue;
    const result = readKeel(document, null);
    if (result.status !== "read") {
      throw new Error(`${path}: keel ${result.status === "rejected" ? `${result.reason}: ${result.detail}` : result.status}`);
    }
  }
}

export async function checkCiKeels(root: string, environment = process.env): Promise<void> {
  const event = ciEvent(environment);
  if (event.eventName !== "pull_request" && !isQueuePush(event)) return;
  const base = ciBase(root, event);
  const paths = base === undefined ? null : changedPaths(root, undefined, base);
  if (paths === null) throw new Error("Cannot read the CI diff for keel checks");
  await checkChangedKeels(paths, (path) => {
    const file = resolve(root, path);
    if (statSync(file, { throwIfNoEntry: false }) === undefined) return undefined;
    return readFileSync(file, "utf8");
  });
}
