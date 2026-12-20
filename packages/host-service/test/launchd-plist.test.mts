import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { launchdPlistDifferences, launchdProgramArguments, readLaunchdPlist } from "../src/launchd-plist.ts";
import { CONNECTOR_PROGRAM_ARGUMENTS, PLUTIL_DOCTYPE, PLUTIL_SHIM_FIRST_CONNECTOR_PLIST as plutil, RECORDED_CONNECTOR_PLIST as recorded } from "./support/connector-plists.mts";

void test("a plutil-reformatted connector plist reads the same as the recorded one except its PATH", () => {
  assert.deepEqual(launchdPlistDifferences(recorded, plutil), ["EnvironmentVariables.PATH"]);
  assert.deepEqual(launchdPlistDifferences(recorded, recorded), []);
  assert.deepEqual(launchdProgramArguments(plutil), CONNECTOR_PROGRAM_ARGUMENTS);
  assert.deepEqual(launchdProgramArguments(plutil), launchdProgramArguments(recorded));
});

void test("a malformed or non-plist definition reads as nothing", () => {
  const programArguments = "<key>ProgramArguments</key><array><string>/opt/node</string></array>";
  for (const text of [
    "",
    "not xml",
    `<plist version="1.0"><dict>${programArguments}</plist>`,
    `<plist version="1.0"><dict>${programArguments}${programArguments}</dict></plist>`,
    `<plist version="1.0"><dict><key>Label</key></dict></plist>`,
    `<plist version="1.0"><dict><key>Label</key><string>a &bogus; b</string></dict></plist>`,
    `<plist version="1.0"><dict><key>Label</key><unknown/></dict></plist>`,
    `<plist version="1.0"><dict></dict><dict></dict></plist>`,
    `<plist version="1.0"><array></array></plist>`,
    recorded.replace("<integer>10</integer>", "<integer>ten</integer>"),
    `<plist version="1.0"><dict><key>When</key><date>yesterday</date><key>Rate</key><real>1.5</real></dict></plist>`,
    `<plist version="1.0"><dict><key>Rate</key><real>fast</real></dict></plist>`,
  ]) {
    assert.equal(readLaunchdPlist(text), undefined, text);
    assert.equal(launchdPlistDifferences(text, recorded), undefined, text);
  }
  assert.equal(launchdProgramArguments(`<plist version="1.0"><dict><key>ProgramArguments</key><array><string>/opt/node</string><true/></array></dict></plist>`), undefined);
  assert.equal(launchdProgramArguments(`<plist version="1.0"><dict><key>Label</key><string>x</string></dict></plist>`), undefined);
});

type Value = { kind: "string" | "integer"; value: string } | { kind: "boolean"; value: boolean } | { kind: "array"; items: Value[] } | { kind: "dict"; entries: [string, Value][] };

const keyName = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,7}$/u);
const text = fc.string({ maxLength: 12 }).filter(value => !/[\p{Cc}]/u.test(value) && value.trim() === value);
const { value: valueArbitrary } = fc.letrec<{ value: Value }>(tie => ({
  value: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    text.map((value): Value => ({ kind: "string", value })),
    fc.integer().map((value): Value => ({ kind: "integer", value: String(value) })),
    fc.boolean().map((value): Value => ({ kind: "boolean", value })),
    fc.array(tie("value"), { maxLength: 3 }).map((items): Value => ({ kind: "array", items })),
    fc.uniqueArray(fc.tuple(keyName, tie("value")), { maxLength: 4, selector: ([key]) => key }).map((entries): Value => ({ kind: "dict", entries })),
  ),
}));
const topDict = fc.uniqueArray(fc.tuple(keyName, valueArbitrary), { minLength: 1, maxLength: 5, selector: ([key]) => key });

const escaped = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The compact form this package writes: insertion order, no whitespace. */
function compact(value: Value): string {
  switch (value.kind) {
    case "string": case "integer": return `<${value.kind}>${escaped(value.value)}</${value.kind}>`;
    case "boolean": return value.value ? "<true/>" : "<false/>";
    case "array": return `<array>${value.items.map(compact).join("")}</array>`;
    case "dict": return `<dict>${value.entries.map(([key, item]) => `<key>${key}</key>${compact(item)}`).join("")}</dict>`;
  }
}

/** The form plutil writes: sorted keys, one element per line, tab indents, empty containers self-closed. */
function indented(value: Value, depth: number): string {
  const pad = "\t".repeat(depth);
  switch (value.kind) {
    case "string": case "integer": case "boolean": return `${pad}${compact(value)}\n`;
    case "array": return value.items.length === 0 ? `${pad}<array/>\n`
      : `${pad}<array>\n${value.items.map(item => indented(item, depth + 1)).join("")}${pad}</array>\n`;
    case "dict": {
      if (value.entries.length === 0) return `${pad}<dict/>\n`;
      const sorted = [...value.entries].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
      return `${pad}<dict>\n${sorted.map(([key, item]) => `${pad}\t<key>${key}</key>\n${indented(item, depth + 1)}`).join("")}${pad}</dict>\n`;
    }
  }
}

const compactPlist = (entries: [string, Value][]): string => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">${compact({ kind: "dict", entries })}</plist>\n`;
const plutilPlist = (entries: [string, Value][]): string => "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
  + `${PLUTIL_DOCTYPE}\n`
  + `<plist version="1.0">\n${indented({ kind: "dict", entries }, 0)}</plist>\n`;

void test("property: one value written compact and written as plutil does reads the same, and one changed top-level value shows as exactly its key", () => {
  fc.assert(fc.property(topDict, fc.nat(), (entries, pick) => {
    assert.deepEqual(launchdPlistDifferences(compactPlist(entries), plutilPlist(entries)), []);
    const index = pick % entries.length;
    const [key] = entries[index]!;
    const changed = entries.map(([name, value], position): [string, Value] => position === index ? [name, { kind: "string", value: `${compact(value)}-changed` }] : [name, value]);
    assert.deepEqual(launchdPlistDifferences(compactPlist(entries), plutilPlist(changed)), [key]);
  }));
});
