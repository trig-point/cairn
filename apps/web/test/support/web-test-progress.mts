import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TestEvent } from "node:test/reporters";
import { recordTestFileEvent } from "../../../../scripts/test-file-progress.mts";

/** The progress file in RUNNER_TEMP that ci.yml's "Report unfinished web test files" step reads. */
export const WEB_TEST_PROGRESS_FILE = "web-test-progress.txt";
const pendingHeader = "Unfinished or failed web test files:\n";
export default async function* reportWebTestProgress(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const runnerTemp = process.env.RUNNER_TEMP;
  const progressFile = runnerTemp === undefined ? undefined : join(runnerTemp, WEB_TEST_PROGRESS_FILE);
  const pending = readPendingFiles(progressFile);
  for await (const event of source) {
    if (event.type !== "test:dequeue" && event.type !== "test:complete") continue;
    const { file, name } = event.data;
    if (file === undefined || resolve(name) !== resolve(file)) continue;
    if (event.type === "test:dequeue") pending.add(file);
    else if (event.data.details.passed) pending.delete(file);
    const unrecorded = recordTestFileEvent(runnerTemp, event);
    if (unrecorded !== undefined) yield unrecorded;
    if (progressFile !== undefined) writeFileSync(progressFile, formatPendingFiles(pending));
    yield event.type === "test:dequeue"
      ? `WEB_TEST_FILE_STARTED ${file}\n`
      : `WEB_TEST_FILE_FINISHED ${file} ms=${String(event.data.details.duration_ms)}\n`;
  }
}

function readPendingFiles(progressFile: string | undefined): Set<string> {
  const resume = Number(process.env.CAIRN_WEB_TEST_BATCH) > 1;
  const saved = progressFile !== undefined && resume && existsSync(progressFile) ? readFileSync(progressFile, "utf8") : "";
  if (progressFile !== undefined && (!resume || saved.length === 0)) writeFileSync(progressFile, "No web test files have started.\n");
  return new Set(saved.startsWith(pendingHeader) ? saved.split("\n").slice(1, -1) : []);
}

function formatPendingFiles(pending: Set<string>): string {
  return pending.size === 0 ? "No web test files are running.\n" : pendingHeader + [...pending].sort().join("\n") + "\n";
}
