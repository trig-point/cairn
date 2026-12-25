import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runGeminiStarter } from "../src/gemini-starter.ts";
import { argvDigest } from "../src/managed-pane-launch.ts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS } from "./support/await-with-deadline.mts";

const bounded = { timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS };
// Short and unquoted, so that a JSON parse error would repeat it whole.
const SECRET = "s3cret";

async function launchFile(context: { after(cleanup: () => Promise<void>): void }, body: unknown) {
  const root = await mkdtemp(join(tmpdir(), "cairn-starter-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "a.args.json");
  await writeFile(path, typeof body === "string" ? body : JSON.stringify(body));
  const reports: string[] = [];
  return { root, path, reports, run: (environment: NodeJS.ProcessEnv = process.env) =>
    runGeminiStarter(path, environment, message => reports.push(message)) };
}

void test("the starter gives the child its variables, passes its exit code on and records it", bounded, async context => {
  // The child answers with its exit code: 7 only when it sees the set value and not the unset one.
  const args = ["-e", "process.exit(process.env.CAIRN_SET === 'yes' && process.env.CAIRN_UNSET === undefined ? 7 : 8)"];
  const { root, reports, run } = await launchFile(context,
    { executable: process.execPath, args, set: { CAIRN_SET: "yes" }, unset: ["CAIRN_UNSET"] });
  const before = Date.now();
  assert.equal(await run({ ...process.env, CAIRN_UNSET: "own" }), 7);
  const record = JSON.parse(await readFile(join(root, "a.record.json"), "utf8")) as Record<string, number | string>;
  assert.equal(record.argvDigest, argvDigest([process.execPath, ...args]));
  assert.ok(Number(record.processId) > 0 && Number(record.processId) !== process.pid);
  assert.ok(before <= Number(record.clockBeforeStartMs) && Number(record.clockBeforeStartMs) <= Number(record.clockAfterStartMs));
  assert.deepEqual((await readdir(root)).sort(), [`a.claim-${process.pid}`, "a.go", "a.record.json", "a.taken"]);
  assert.deepEqual(reports, []);
  // Both names are one file, and neither keeps the values.
  for (const name of [`a.claim-${process.pid}`, "a.go", "a.taken"]) assert.equal((await stat(join(root, name))).size, 0);
});

void test("an arguments file that can't be emptied is reported without a value, and agy still runs", bounded, async context => {
  const { path, reports, run } = await launchFile(context,
    { executable: process.execPath, args: ["-e", ""], set: { KEY: SECRET }, unset: [] });
  await chmod(path, 0o400);
  assert.equal(await run(), 0);
  assert.equal(reports.length, 1);
  assert.match(reports[0]!, /could not be emptied/u);
  assert.ok(!reports[0]!.includes(SECRET));
});

void test("a used arguments file does not run again", bounded, async context => {
  const { root, reports, run } = await launchFile(context, { executable: process.execPath, args: ["-e", ""], set: {}, unset: [] });
  assert.equal(await run(), 0);
  await rm(join(root, "a.record.json"));
  assert.equal(await run(), 1);
  assert.deepEqual((await readdir(root)).sort(), [`a.claim-${process.pid}`, "a.go", "a.taken"]);
  assert.match(reports.join(), /already used or cancelled/u);
});

void test("a missing agy and an unreadable file are refused without printing a value", bounded, async context => {
  for (const body of [{ executable: join(tmpdir(), "no-such-agy"), args: [], set: { KEY: SECRET }, unset: [] },
    // Node refuses a NUL at once, with the value in its message.
    { executable: process.execPath, args: [], set: { KEY: `${SECRET}\0` }, unset: [] }, SECRET]) {
    const { root, reports, run } = await launchFile(context, body);
    assert.equal(await run(), 1);
    assert.equal(reports.length, 1);
    assert.ok(!reports[0]!.includes(SECRET));
    assert.ok(!(await readdir(root)).includes("a.record.json"));
  }
});

void test("the starter holds Ctrl+C and Ctrl+Break only from just before agy starts until it ends", bounded, async context => {
  const count = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGBREAK")];
  const before = count();
  const { root, run } = await launchFile(context, { executable: process.execPath, args: ["-e", ""], set: {}, unset: [] });
  const added: [string | symbol, boolean][] = [];
  const watch = (event: string | symbol) => {
    if (event === "SIGINT" || event === "SIGBREAK") added.push([event, readdirSync(root).includes(`a.claim-${process.pid}`)]);
  };
  process.on("newListener", watch);
  context.after(() => { process.off("newListener", watch); });
  await run();
  // Not before the file is taken: until then Ctrl+C ends the starter.
  assert.deepEqual(added, [["SIGINT", true], ["SIGBREAK", true]]);
  assert.deepEqual(count(), before);
});
