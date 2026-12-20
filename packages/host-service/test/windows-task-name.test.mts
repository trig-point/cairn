import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWindowsTaskName } from "../src/windows-task-name.ts";

function asciiNameOracle(raw: string): string | undefined {
  if (raw.length === 0) return undefined;
  let identity = "";
  for (const character of raw) {
    const code = character.codePointAt(0)!;
    const uppercase = code >= 65 && code <= 90;
    const lowercase = code >= 97 && code <= 122;
    const digit = code >= 48 && code <= 57;
    if (!uppercase && !lowercase && !digit && ![45, 46, 95].includes(code)) return undefined;
    identity += String.fromCodePoint(uppercase ? code + 32 : code);
  }
  return identity;
}

void test("task-name parser accepts exactly ASCII names, folds independently and is idempotent", (context) => {
  let checked = 0;
  function check(raw: string): void {
    const expected = asciiNameOracle(raw);
    const parsed = parseWindowsTaskName(raw);
    assert.equal(typeof parsed === "string", expected !== undefined, `acceptance for ${JSON.stringify(raw)}`);
    if (typeof parsed === "string") {
      assert.equal(parsed, expected, `identity for ${JSON.stringify(raw)}`);
      assert.equal(parseWindowsTaskName(parsed), parsed, `idempotence for ${JSON.stringify(raw)}`);
    }
    checked += 1;
  }
  for (let codePoint = 0; codePoint <= 0xffff; codePoint += 1) {
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue;
    check(String.fromCodePoint(codePoint));
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-";
  const foreign = [0, 32, 47, 92, 0x130, 0x212a, 0xff2b, 0x1f600];
  for (let sample = 0; sample < 512; sample += 1) {
    let raw = "Cairn-";
    for (let position = 0; position < 2 + sample % 19; position += 1) {
      raw += alphabet[(sample * 17 + position * 23) % alphabet.length];
    }
    if (sample % 2 === 1) raw += String.fromCodePoint(foreign[sample % foreign.length]!);
    check(raw);
  }
  check("");
  assert.equal(checked, 64001);
  context.diagnostic("63488 non-surrogate BMP code points, 512 fixed multi-character names and one empty name checked");
});
