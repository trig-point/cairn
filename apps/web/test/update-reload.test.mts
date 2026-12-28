import assert from "node:assert/strict";
import test from "node:test";

import { noteTypedField, reloadForBuild, typedTextWouldBeLost, type UpdateReload } from "../src/app/updateReload.ts";
import { keepDraftTexts, takeDraftTexts } from "../src/features/agent/keptDrafts.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import { formatTransportNotice } from "../src/shared/fleet/transport.ts";

function memory() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

void test("an update notice replaces the lost connection words until the host answers again", () => {
  const timers: { milliseconds: number; run: () => void }[] = [];
  const source = new LiveFleetSource({ after: (milliseconds, run) => { timers.push({ milliseconds, run }); return () => undefined; } });
  const said = () => formatTransportNotice(source.snapshot().transport);
  source.setTransportState("live");
  source.receive({ type: "update.notice", state: "begins", usualSeconds: 150 });
  assert.equal(said(), "Updating, back in about 3 minutes");
  source.setTransportState("down", "socket closed");
  assert.equal(said(), "Updating, back in about 3 minutes");
  assert.equal(timers[0]?.milliseconds, 225_000);
  timers[0]?.run();
  assert.equal(said(), "Updating, taking longer than usual");
  source.setTransportState("live");
  assert.equal(said(), null);
  source.setTransportState("down");
  assert.match(said() ?? "", /^transport down since/u, "a loss without an update reads as before");

  source.receive({ type: "update.notice", state: "begins", usualSeconds: 20 });
  assert.equal(said(), "Updating, back in about 1 minute");
  source.receive({ type: "update.notice", state: "begins" });
  assert.equal(said(), "Updating");
  source.receive({ type: "update.notice", state: "ended" });
  assert.match(said() ?? "", /^transport down since/u);
});

const field = (value: string, ...matching: string[]) => ({ value, matches: (selector: string) => matching.some((each) => selector.includes(each)) });

void test("the page reloads itself once for a build, and never over something typed or attached", () => {
  const storage = memory();
  let reloads = 0, kept = 0, uncarried = false;
  const page: UpdateReload = { storage, draftsHoldUncarried: () => uncarried, keepDrafts: () => { kept += 1; }, reload: () => { reloads += 1; } };
  noteTypedField(field("half a message", "[data-carried-draft]"));
  const answer = field("half an ans");
  noteTypedField(answer);
  assert.equal(reloadForBuild("b", page), false, "a half-written answer stays");
  answer.value = "";
  assert.equal(typedTextWouldBeLost(), false);
  uncarried = true;
  assert.equal(reloadForBuild("b", page), false, "an attached image stays");
  uncarried = false;
  assert.equal(reloadForBuild("b", page), true);
  assert.equal(reloadForBuild("b", page), false, "the same build again does not loop");
  assert.equal(reloadForBuild("c", page), true);
  assert.deepEqual([reloads, kept], [2, 2]);
});

void test("half-written composer text and its terminal are kept for the page that loads next, and read once", () => {
  const storage = memory();
  keepDraftTexts(storage, [{ paneKey: "m p", text: "not sent yet", route: "claude" }, { paneKey: "m q", text: "", route: null }],
    new Map([["m p", { terminalId: "terminal", occurrenceIds: new Set(["one"]) }]]));
  assert.deepEqual(takeDraftTexts(storage), [{ paneKey: "m p", text: "not sent yet", route: "claude", terminalId: "terminal", occurrenceIds: ["one"] }]);
  assert.deepEqual(takeDraftTexts(storage), []);
});
