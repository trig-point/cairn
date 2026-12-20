import assert from "node:assert/strict";
import test from "node:test";


import { isMouseReport } from "../src/features/terminal/userInput.ts";

const ESCAPE = "\u001b";

// What xterm's keyboard map sends for keys a person presses, written out by hand.
const KEY_SEQUENCES: readonly string[] = [
  "a", "Z", "7", " ", "\r", "\u007f", "\t", "\u001b",
  `${ESCAPE}[A`, `${ESCAPE}[B`, `${ESCAPE}[C`, `${ESCAPE}[D`,
  `${ESCAPE}OA`, `${ESCAPE}OB`, `${ESCAPE}OC`, `${ESCAPE}OD`,
  `${ESCAPE}[H`, `${ESCAPE}[F`, `${ESCAPE}OH`, `${ESCAPE}OF`,
  `${ESCAPE}[1;5A`, `${ESCAPE}[1;3D`, `${ESCAPE}[1;2C`,
  `${ESCAPE}OP`, `${ESCAPE}OQ`, `${ESCAPE}OR`, `${ESCAPE}OS`,
  `${ESCAPE}[15~`, `${ESCAPE}[17~`, `${ESCAPE}[18~`, `${ESCAPE}[19~`, `${ESCAPE}[20~`,
  `${ESCAPE}[21~`, `${ESCAPE}[23~`, `${ESCAPE}[24~`,
  `${ESCAPE}[2~`, `${ESCAPE}[3~`, `${ESCAPE}[5~`, `${ESCAPE}[6~`, `${ESCAPE}[Z`,
  "\u0003", "\u0004", "\u001a", `${ESCAPE}m`, `${ESCAPE}M`, `${ESCAPE}[`, `${ESCAPE}<`,
];

void test("an SGR mouse report is recognised, pressed and released", () => {
  assert.equal(isMouseReport(`${ESCAPE}[<0;12;5M`), true);
  assert.equal(isMouseReport(`${ESCAPE}[<0;12;5m`), true);
  assert.equal(isMouseReport(`${ESCAPE}[<35;140;48M`), true);
});

void test("an X10 mouse report is recognised: ESC [ M and exactly three bytes", () => {
  assert.equal(isMouseReport(`${ESCAPE}[M !!`), true);
  assert.equal(isMouseReport(`${ESCAPE}[M#ÿÿ`), true);
  assert.equal(isMouseReport(`${ESCAPE}[M !`), false);
  assert.equal(isMouseReport(`${ESCAPE}[M !!!`), false);
});

void test("no key sequence xterm sends for a pressed key is a mouse report", () => {
  for (const keySequence of KEY_SEQUENCES) {
    assert.equal(isMouseReport(keySequence), false, JSON.stringify(keySequence));
  }
});

void test("a report followed by more text is not one report", () => {
  assert.equal(isMouseReport(`${ESCAPE}[<0;12;5Mx`), false);
  assert.equal(isMouseReport(`x${ESCAPE}[<0;12;5M`), false);
});
