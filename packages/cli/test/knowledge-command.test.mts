import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { runKnowledgeCommand } from "../src/knowledge-command.ts";

async function host(context: TestContext, reads?: string) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-knowledge-cli-")));
  context.after(() => rm(scratch, { recursive: true, force: true }));
  const config = join(scratch, "publisher.json");
  await writeFile(config, JSON.stringify({
    corpusHome: join(scratch, "corpus-home"), fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
    canonical: { host: shortHostname(), authoringRoot: scratch },
  }));
  if (reads !== undefined) {
    await mkdir(join(scratch, "_knowledge"));
    await writeFile(join(scratch, "_knowledge", "identity.jsonl"), "");
    await writeFile(join(scratch, "_knowledge", "reads.jsonl"), reads);
  }
  return async (...args: string[]) => {
    const output: string[] = [];
    const errors: string[] = [];
    const code = await runKnowledgeCommand(args, {
      environment: { AIDB_CORPUS_CONFIG: config }, print: line => { output.push(line); }, warn: line => { errors.push(line); },
    });
    return { code, output: output.join("\n"), errors: errors.join("\n") };
  };
}

const line = (status: string) => `${JSON.stringify({ time: new Date().toISOString(), subject: {}, status })}\n`;
const FLOOR = "The number of explanations is unknown, so this is a floor, not a rate.";

void test("knowledge reads prints the count by status and that the total is unknown", async context => {
  const run = await host(context, line("measured") + line("no-data") + line("measured"));
  const text = await run("reads", "--days", "7");
  assert.equal(text.code, 0);
  assert.equal(text.output, `Knowledge reads recorded in the last 7 days: 3\n  measured: 2\n  no-data: 1\n${FLOOR}`);
  const json = await run("reads", "--json");
  assert.deepEqual(JSON.parse(json.output), {
    days: null, reads: 3, byStatus: { measured: 2, "no-data": 1 }, damagedLines: 0, explanations: "unknown", note: FLOOR,
  });
  assert.doesNotMatch(`${text.output}\n${json.output}`, /%|percent|ratio\b|coverage/iu);
});

void test("knowledge reads says an empty period does not show that none were needed", async context => {
  const run = await host(context, "");
  assert.deepEqual(await run("reads", "--days", "1"), {
    code: 0, errors: "",
    output: `No knowledge reads were recorded in the last day. This does not show that none were needed.\n${FLOOR}`,
  });
});

void test("knowledge reads exits non-zero without a log, with an unreadable file, or with bad arguments", async context => {
  const missing = await (await host(context))("reads");
  assert.equal(missing.code, 1);
  assert.match(missing.errors, /\[no-knowledge-log\].*Run this on the corpus host/u);
  const damaged = await (await host(context, "not a record\n"))("reads");
  assert.equal(damaged.code, 1);
  assert.match(damaged.errors, /\[knowledge-reads-unreadable\]/u);
  assert.equal(damaged.output, "");
  const run = await host(context, "");
  for (const args of [[], ["writes"], ["reads", "--days", "0"], ["reads", "--weeks", "1"]]) {
    assert.equal((await run(...args)).code, 2, args.join(" "));
  }
});
