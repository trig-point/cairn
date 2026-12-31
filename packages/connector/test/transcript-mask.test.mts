import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { machineSubprotocols } from "@cairn/contract/fleet";
import { SECRET_PATTERNS } from "@cairn/corpus-core/secret-shapes";
import { generatedGatewayKey } from "../src/model-gateway/client-key.ts";
import { maskedJson, transcriptMask } from "../src/transcript/mask.ts";

const WORD = "‹redacted›";
const mask = transcriptMask([])();
// Every key is made up and joined here, so no literal in this file has a key's shape.
const made = (length: number): string => "aB3dE6gH9k".repeat(Math.ceil(length / 10)).slice(0, length);
const jwt = `${"ey"}J${made(20)}.${"ey"}J${made(30)}.${made(43)}`;
const keyLines = [made(64), made(64), `${made(22)}==`];
const block = (label: string, lines = keyLines): string => [`-----BEGIN ${label}-----`, ...lines, `-----END ${label}-----`].join("\n");
const pkcs = "PRIVATE KEY";
const [begin, end] = [`-----BEGIN ${pkcs}-----`, `-----END ${pkcs}-----`];
const color = (code: string): string => `${String.fromCodePoint(0x1b)}[${code}m`;

void test("a key of every known shape is masked whole and the text around it stays", () => {
  const keys = {
    harborwall: ["hwapp", "v1", "k1", made(32)].join("_"),
    "GitHub personal": `gh${"p_"}${made(36)}`,
    "GitHub fine-grained": `github${"_pat_"}${made(82)}`,
    "GitHub app": `gh${"s_"}${made(36)}`,
    "GitHub refresh": `gh${"r_"}${made(76)}`,
    "GitHub installation": `gh${"s_"}123456_${jwt}`,
    Linear: `lin${"_api_"}${made(40)}`,
    AWS: `AK${"IA"}${"Q7X2".repeat(4)}`,
    Slack: `xo${"xb-"}${made(12)}-${made(24)}`,
    Atlassian: `ATA${"TT"}${made(40)}`,
    Stripe: `sk${"_live_"}${made(24)}`,
    OpenRouter: `sk${"-or-v1-"}${"0a1b".repeat(16)}`,
    OpenAI: `sk${"-"}${made(48)}`,
    "OpenAI project": `sk${"-proj-"}${made(30)}-${made(30)}_x`,
    Anthropic: `sk${"-ant-"}api03-${made(40)}`,
    "Google ending in a hyphen": `AI${"za"}${made(34)}-`,
    JWT: jwt,
    passphrase: `Sidecar passphrase: ${made(43)}`,
    gateway: generatedGatewayKey(),
  };
  for (const [name, key] of Object.entries(keys)) {
    assert.equal(mask(`use ${key} here`), `use ${WORD} here`, name);
    assert.equal(mask(`{"out":"done\\n${key}\\n"}`), `{"out":"done\\n${WORD}\\n"}`, `${name} after a written line break`);
    assert.equal(mask(`${color("32")}${key}${color("0")}`), `${color("32")}${WORD}${color("0")}`, `${name} after a color code`);
    assert.equal(mask(`"\\u001b[1;32m${key}"`), `"\\u001b[1;32m${WORD}"`, `${name} after a written color code`);
  }
  const missing = SECRET_PATTERNS.filter(({ re }) => !Object.values(keys).some((key) => re.test(key)));
  assert.deepEqual(missing.map(({ kind }) => kind), ["PEM private key block", "credential assignment"], "each shared shape has a key above");
});

void test("a private key block is masked to its own END line, or for its own lines when it has none", () => {
  const cases: ReadonlyArray<readonly [name: string, text: string, shown: string]> = [
    ["plain", `a\n${block(pkcs)}\nb`, `a\n${WORD}\nb`],
    ["encrypted", block(`ENCRYPTED ${pkcs}`), WORD],
    ["PGP", block(`PGP ${pkcs} BLOCK`), WORD],
    ["line numbers", block(pkcs).split("\n").map((line, index) => `${String(index + 1)}\t${line}`).join("\n"), `1\t${WORD}`],
    ["written line breaks", `"${block(pkcs).replaceAll("\n", "\\n")}\\n"`, `"${WORD}\\n"`],
    ["another BEGIN", `-----BEGIN ${pkcs}-----\nkept\n${block(pkcs)}`, `-----BEGIN ${pkcs}-----\nkept\n${WORD}`],
    ...[64, 32, 20].map((width) => [`wrapped at ${String(width)} characters`, [begin, made(width), made(width), made(8), end].join("\n"), WORD] as const),
    ["prose between the markers", `${begin}\nplain words that are longer than forty characters in all\n${end}`, `${begin}\nplain words that are longer than forty characters in all\n${end}`],
    ["a long run that is no key line", `${begin}\n${made(64)}\nid-${made(200_000)}-`, `${WORD}\nid-${made(200_000)}-`],
    ["a cut key before a whole one", `${begin}\n${made(64)}\nplain words here\n${block(pkcs)}`, `${WORD}\nplain words here\n${WORD}`],
    ["no END", `-----BEGIN RSA ${pkcs}-----\nProc-Type: 4,ENCRYPTED\n\n${keyLines.join("\n")}\nnext line`, `${WORD}\nnext line`],
    ["no END, numbered", `1→-----BEGIN ${pkcs}-----\n2→${made(64)}\n3→plain words`, `1→${WORD}\n3→plain words`],
    ["one line", `KEY="${begin}${made(120)}${end}"`, `KEY="${WORD}"`],
    ["one line, no END", `KEY="${begin} ${made(120)}`, `KEY="${WORD}`],
    ...["key.pem", "C:\\new\\key.pem", "packages/connector/test/fixtures/transcript/key.pem"].map((file) => [
      `search result in ${file}, no END`,
      [`${file}:9:${begin}`, ...keyLines.map((line, index) => `${file}-${String(index + 10)}-${line}`), "notes.txt-1-kept line"].join("\n"),
      `${file}:9:${WORD}\nnotes.txt-1-kept line`,
    ] as const),
    ["colored search result, no END", `${color("35")}key.pem${color("0")}:1:${begin}\n${color("35")}key.pem${color("0")}-2-${made(64)}`, `${color("35")}key.pem${color("0")}:1:${WORD}`],
    ...[
      `pem.replace("${begin}", "").replace("${end}", "")`,
      `const HEADER = "${begin}";\nimport "src/features/agent/components/AgentSurfacePhoneTouch";\nconst FOOTER = "${end}";`,
      `It starts with ${begin}\nsee src/features/agent/components/AgentSurfacePhoneTouch`,
    ].map((text) => ["markers without a key", text, text] as const),
    ["a header alone", `The file starts with -----BEGIN ${pkcs}-----\nand then the body.`, `The file starts with -----BEGIN ${pkcs}-----\nand then the body.`],
    ["a header and 39 characters", `-----BEGIN ${pkcs}-----\n${made(39)}`, `-----BEGIN ${pkcs}-----\n${made(39)}`],
  ];
  assert.deepEqual(cases.map(([name, text]) => [name, mask(text)]), cases.map(([name, , shown]) => [name, shown]));
});

void test("ordinary text stays identical", () => {
  for (const text of [
    '"token_type":"Bearer"', '"max_tokens":"4096"', `sk${"-learn"}-contrib-packages-list`, "password = correct-horse-battery-staple",
    "9491f34a1b2c3d4e5f60718293a4b5c6d7e8f901", "C:\\new\\readme.txt", "eyJhbGciOi is how a JWT starts", "cairn-gw-smoke-20261225",
  ]) {
    assert.equal(mask(text), text);
  }
});

void test("overlapping keys become one mask, and a tool's input is masked before its JSON escapes", () => {
  const secret = `machine "${made(12)}"`;
  assert.equal(transcriptMask(["", secret, `${secret}-longer`])()(`x ${secret}-longer y`), `x ${WORD} y`);
  assert.equal(maskedJson({ note: secret, limit: 3 }, transcriptMask([secret])()), `{"note":"${WORD}","limit":3}`);
});

void test("the machine's own secrets are masked by value, a replaced gateway key too, and an unreadable key file is one log line", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-transcript-mask-"));
  try {
    const path = join(directory, "client-key");
    const [first, second, machine] = [`first.${made(20)}`, `second.${made(20)}`, `machine secret ${made(20)}`];
    const lines: string[] = [];
    const openMask = transcriptMask([machine], { path, onDiagnostic: (line) => lines.push(line) });
    assert.equal(openMask()("chat without a key file"), "chat without a key file");
    openMask();
    assert.deepEqual(lines, ["transcript mask: no gateway key to mask by value (gateway-key-missing)"]);
    await writeFile(path, first, { mode: 0o600 });
    openMask();
    await writeFile(path, second, { mode: 0o600 });
    const sent = machineSubprotocols(machine).at(-1) ?? "";
    assert.equal(openMask()(`${first} ${second} ${machine} ${sent}`), `${WORD} ${WORD} ${WORD} cairn-machine.${WORD}`);
    assert.equal(lines.length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
