import assert from "node:assert/strict";
import test from "node:test";
import { scanForSecrets } from "@cairn/corpus-core/backup-inputs";
import fc from "fast-check";
import { scanBytesForSecrets } from "../src/backup/secret-readings.ts";

const TOKEN_CHARACTERS = [
  ["A", "Z"],
  ["a", "z"],
  ["0", "9"],
].flatMap(([first = "", last = ""]) => Array.from(Array(last.charCodeAt(0) - first.charCodeAt(0) + 1).keys(), (offset) => String.fromCharCode(first.charCodeAt(0) + offset)));
const ENCODINGS = ["utf8", "utf16le", "utf16be"] as const;

function encode(text: string, encoding: (typeof ENCODINGS)[number]): Buffer {
  if (encoding === "utf16be") return Buffer.from(text, "utf16le").swap16();
  return Buffer.from(text, encoding);
}

void test("property: a GitHub token in UTF-8, UTF-16LE or UTF-16BE is found after any binary prefix of 0 to 7 high bytes and before any such suffix", () => {
  fc.assert(
    fc.property(
      fc.uint8Array({ min: 0x80, max: 0xff, maxLength: 7 }),
      fc.uint8Array({ min: 0x80, max: 0xff, maxLength: 7 }),
      fc.constantFrom(...ENCODINGS),
      fc.string({ unit: fc.constantFrom(...TOKEN_CHARACTERS), minLength: 36, maxLength: 36 }),
      (prefix, suffix, encoding, body) => {
        const credential = ["gh", "p_"].join("") + body;
        const oracle = scanForSecrets(credential).map((match) => match.kind);
        assert.deepEqual(oracle, ["GitHub personal access token"], "control: the unencoded credential is a match");
        // Bytes of 0x80 and up never decode to an ASCII word character, so the pattern's \b holds at both edges without a
        // delimiter, which would give a misaligned reading a spare character to swallow in place of the token's first one.
        const bytes = Buffer.concat([prefix, encode(credential, encoding), suffix]);

        const found = scanBytesForSecrets(bytes).map((match) => match.kind);

        for (const kind of oracle) assert.ok(found.includes(kind), `${kind} not found in ${encoding} after a ${String(prefix.length)}-byte prefix`);
      },
    ),
    { seed: 20260929, numRuns: 200 },
  );
});
