import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { ASK_RECEIPT_EXIT, askReceiptDirectory, paneFolderName, parseSince, readAskReceipts, writeAskReceipt } from "../src/ask-receipts.ts";

const DAY = 24 * 60 * 60 * 1000;
const ASK = "6f1d2c3b-4a59-4e6d-8c7b-0a1b2c3d4e5f";

async function scratch(context: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cairn-ask-receipts-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

void test("CAI-6083: the receipt folder is CAIRN_ASK_RECEIPT_DIR when set, else ask-receipts under the Cairn state folder", () => {
  const home = resolve("/fixture/profile");
  const winProfile = resolve("/fixture/win-profile");
  assert.deepEqual([
    askReceiptDirectory({ CAIRN_ASK_RECEIPT_DIR: resolve("/fixture/receipts"), HOME: home }),
    askReceiptDirectory({ CAIRN_ASK_RECEIPT_DIR: " ", HOME: home }),
    askReceiptDirectory({ USERPROFILE: winProfile }),
    askReceiptDirectory({ HOME: home, XDG_STATE_HOME: resolve("/fixture/state") }),
  ], [resolve("/fixture/receipts"), join(home, ".local", "state", "cairn", "ask-receipts"), join(winProfile, ".local", "state", "cairn", "ask-receipts"), join(resolve("/fixture/state"), "cairn", "ask-receipts")]);
});

void test("CAI-6083: pane folder names are lowercase hex, so Windows-illegal and case-only differences stay distinct", () => {
  const panes = ["wJ0:p1", "wj0:p1", "w1VS:p1", "a/b\\c", "é"];
  const names = panes.map(paneFolderName);
  assert.deepEqual(names, ["pane-774a303a7031", "pane-776a303a7031", "pane-773156533a7031", "pane-612f625c63", "pane-c3a9"]);
  assert.equal(new Set(names.map(name => name?.toLowerCase())).size, panes.length);
  assert.deepEqual([paneFolderName(""), paneFolderName("x".repeat(101)), paneFolderName("x".repeat(100))?.length], [undefined, undefined, 205]);
});

void test("CAI-6083: --since takes epoch milliseconds or an ISO date-time with a zone, and nothing else", () => {
  const cases: readonly [string, number | undefined][] = [
    ["0", 0], ["1765000000000", 1_765_000_000_000], ["2026-12-16T04:00:00Z", Date.UTC(2026, 11, 16, 4)],
    ["2026-12-16T04:00:00.250-05:00", Date.UTC(2026, 11, 16, 9, 0, 0, 250)], ["2026-12-16", undefined], ["-1", undefined],
    ["1.5", undefined], ["yesterday", undefined], ["", undefined], ["2026-13-40T00:00:00Z", undefined],
  ];
  assert.deepEqual(cases.map(([raw]) => [raw, parseSince(raw)]), cases);
});

void test("CAI-6083: a write leaves one complete receipt and no temp file, and reads filter by pane and time", async context => {
  const root = await scratch(context);
  const first = await writeAskReceipt(root, "post", ASK, "wJ0:p1", () => 1_000);
  const second = await writeAskReceipt(root, "update", ASK, "wJ0:p1", () => 2_000);
  await writeAskReceipt(root, "post", ASK, "w1VS:p1", () => 3_000);
  assert.deepEqual(await readdir(join(root, "pane-774a303a7031")), [`000000000001000-${first.receiptId}.json`, `000000000002000-${second.receiptId}.json`]);
  assert.deepEqual(JSON.parse(await readFile(join(root, "pane-774a303a7031", `000000000001000-${first.receiptId}.json`), "utf8")), first);
  const read = await readAskReceipts(root, "wJ0:p1", 1_500);
  assert.deepEqual(read, { version: 1, pane: "wJ0:p1", sinceMs: 1_500, status: "found", receipts: [second] });
  assert.deepEqual(second, { version: 1, receiptId: second.receiptId, action: "update", askId: ASK, deliveryPane: "wJ0:p1", writtenAt: new Date(2_000).toISOString(), writtenAtMs: 2_000 });
  assert.equal((await readAskReceipts(root, "wJ0:p1", 2_001)).status, "none");
});

void test("CAI-6083: writes keep the newest 20 receipts per pane, drop week-old receipts in other panes and remove their emptied folders", async context => {
  const root = await scratch(context);
  const now = 30 * DAY;
  await writeAskReceipt(root, "post", ASK, "old:p1", () => now - 8 * DAY);
  await writeAskReceipt(root, "post", ASK, "recent:p1", () => now - DAY);
  for (let index = 0; index < 25; index += 1) await writeAskReceipt(root, "post", ASK, "wJ0:p1", () => now + index);
  const kept = await readAskReceipts(root, "wJ0:p1", 0);
  assert.deepEqual([kept.receipts.length, kept.receipts[0]?.writtenAtMs, (await readdir(root)).sort()],
    [20, now + 5, [paneFolderName("recent:p1"), paneFolderName("wJ0:p1")].sort()]);
});

void test("CAI-6083: a corrupt, foreign or mismatched receipt makes the read cannot-read, while temp files are skipped", async context => {
  const root = await scratch(context);
  const receipt = await writeAskReceipt(root, "post", ASK, "wJ0:p1", () => 1_000);
  const folder = join(root, "pane-774a303a7031");
  const name = `000000000001000-${receipt.receiptId}.json`;
  await writeFile(join(folder, `.${ASK}.tmp`), "{partial");
  assert.equal((await readAskReceipts(root, "wJ0:p1", 0)).status, "found");
  const variants: readonly [string, string, string][] = [
    ["corrupt JSON", name, "{not json"],
    ["an extra field", name, JSON.stringify({ ...receipt, extra: true })],
    ["another pane", name, JSON.stringify({ ...receipt, deliveryPane: "w1VS:p1" })],
    ["a newer version", name, JSON.stringify({ ...receipt, version: 2 })],
    ["a renamed time", name, JSON.stringify({ ...receipt, writtenAtMs: 1_001 })],
    ["a foreign file", "notes.txt", "hello"],
  ];
  const statuses = [];
  for (const [label, file, text] of variants) {
    const original = await readFile(join(folder, name), "utf8");
    await writeFile(join(folder, file), text);
    const read = await readAskReceipts(root, "wJ0:p1", 0);
    statuses.push([label, read.status, read.receipts.length, typeof read.error]);
    await writeFile(join(folder, name), original);
    if (file !== name) await rm(join(folder, file));
  }
  assert.deepEqual(statuses, variants.map(([label]) => [label, "cannot-read", 0, "string"]));
  const blocked = join(root, "file-not-folder");
  await writeFile(blocked, "x");
  assert.deepEqual([(await readAskReceipts(blocked, "wJ0:p1", 0)).status, (await readAskReceipts(join(root, "absent"), "wJ0:p1", 0)).status], ["cannot-read", "none"]);
});

void test("CAI-6083: the receipt exit table holds exactly the documented codes, none of them 1, the old unknown-verb usage code being 2", () => {
  const documented = [["found", 0], ["none", 10], ["cannotRead", 11], ["usage", 2]];
  assert.deepEqual(Object.entries(ASK_RECEIPT_EXIT), documented);
});
