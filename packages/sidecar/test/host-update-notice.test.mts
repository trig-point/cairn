import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { UPDATE_NOTICE_FILE_NAME } from "@cairn/contract/host-state-list";

import { HostUpdateNotice } from "../src/host-update-notice.ts";

const STARTED = Date.parse("2026-01-02T00:00:00.000Z");

void test("a notice written since the sidecar started reaches pages, late ones included, and its removal ends it", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-update-notice-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, UPDATE_NOTICE_FILE_NAME);
  const write = (body: string) => writeFileSync(file, body);
  const notice = new HostUpdateNotice(directory, (error) => problems.push(error), STARTED);
  const first: unknown[] = [], late: unknown[] = [], problems: unknown[] = [];
  notice.subscribe((message) => first.push(message));

  write(JSON.stringify({ writtenAt: "2026-01-01T23:59:59.000Z", usualSeconds: 60 }));
  notice.refresh();
  assert.deepEqual(first, [], "the update that started this sidecar is over");

  write(JSON.stringify({ writtenAt: "2026-01-02T01:00:00.000Z", usualSeconds: 90 }));
  notice.refresh();
  write("{");
  notice.refresh();
  notice.subscribe((message) => late.push(message));
  const begins = { type: "update.notice", state: "begins", usualSeconds: 90 };
  assert.deepEqual([first, late], [[begins], [begins]]);
  assert.equal(problems.length, 1, "the half-written file is reported");

  rmSync(file);
  notice.refresh();
  notice.refresh();
  assert.deepEqual(first, [begins, { type: "update.notice", state: "ended" }]);
});
