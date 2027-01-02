import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import test from "node:test";
import { styledCharacters } from "@cairn/contract";
import {
  promptStandsInLine,
  readAgentInputLine,
  readDeliveryScreen,
  type DeliveryScreenReading,
  modelSwitchRefusal,
  readGeminiSwitchScreen,
  readIdleEmptyComposer,
  readInputLine,
  holdsFirstBrief,
  latestTextTurn,
  promptBaseline,
  readComposer,
  readPromptScreen,
  readTextPromptScreen,
  type ClaudeImagePrompt,
} from "../src/actions/claude-prompt-input.ts";

// Visible pane reads of a real Claude Code 2.1.293 agent from the CAI-2506 repro, and the sidecar's
// captured question screen. Hand-built screens below change only the lines they name.
function screen(name: string): string {
  return readFileSync(new URL(`fixtures/claude-input/${name}.txt`, import.meta.url), "utf8");
}

function sidecarPromptScreen(name: string): string {
  return readFileSync(new URL(`../../sidecar/test/fixtures/prompt/${name}.txt`, import.meta.url), "utf8");
}

void test("a Claude composer with an effort badge is ready and empty", () => {
  const visible = screen("idle-effort-badge");
  assert.deepEqual([readComposer(visible), promptBaseline(visible).composerEmpty], ["ready", true]);
});

void test("a dim suggestion is empty even with menu words in the history", () => {
  const visible = ["Esc to cancel", "❯ 1. Previous choice", "", RULE, "❯\u00a0\u001b[2mAsk about the build\u001b[0m", RULE, "esc to interrupt"].join("\n");
  assert.equal(promptBaseline(visible).composerEmpty, true);
});

void test("captured Claude effort badges leave the composer ready and empty", () => {
  const captures = ["onrule-medium-director", "onrule-high-cutorch", "effort-low", "effort-medium", "effort-high", "effort-xhigh", "effort-max"];
  const readings = captures.map((capture) => {
    const visible = screen(capture);
    return [capture, readComposer(visible), promptBaseline(visible).composerEmpty];
  });
  assert.deepEqual(readings, captures.map((capture) => [capture, "ready", true]));
});

void test("a Claude composer with bare rules is ready", () => {
  assert.equal(readComposer(screen("bare-composer-rules")), "ready");
});

void test("a menu below a Claude composer with an effort badge takes precedence", () => {
  assert.equal(readComposer(`${screen("idle-effort-badge")}\n❯ 1. Yes`), "menu");
});

const RULE = "─".repeat(60);

void test("strict Muse delivery permits only a proven tip or a bare prompt", () => {
  const tip = sidecarPromptScreen("muse-1.5.5-mac-tip-ansi");
  const draft = sidecarPromptScreen("muse-1.5.5-mac-draft-ansi");
  const partial = sidecarPromptScreen("muse-1.5.5-mac-partial-ansi");
  const [upper, composer, lower, footer] = tip.trimEnd().split(/\r?\n/u);
  assert.ok(upper && composer && lower && footer);
  const colors = [...composer.matchAll(/\[38;2;\d+;\d+;\d+m/gu)].map(([paint]) => `\u001b${paint}`);
  const [markerColor, hintColor] = colors;
  assert.ok(markerColor && hintColor && markerColor !== hintColor && lower.includes(hintColor));
  const frame = (input: string) => [upper, input, lower, footer].join("\n");
  const mixed = composer.replace(`${hintColor}T`, `${markerColor}T${hintColor}`);
  const recolored = tip.replaceAll(hintColor, "\u001b[38;5;245m");
  assert.deepEqual(Object.fromEntries(Object.entries({
    tip, recolored, draft, partial, mixed: frame(mixed), multiline: frame(`${composer}\ncontinued`),
    malformed: frame(`${composer}\u001b[38;2;`), plain: stripVTControlCharacters(tip), missing: "",
    windowsEmpty: sidecarPromptScreen("muse-1.5.5-windows-empty-ansi"),
    windowsDraft: sidecarPromptScreen("muse-1.5.5-windows-draft-ansi"),
  }).map(([name, visible]) => [name, readDeliveryScreen("muse", visible).state])), {
    tip: "empty", recolored: "empty", draft: "unclear", partial: "unclear", mixed: "unclear", multiline: "unclear",
    malformed: "unclear", plain: "unclear", missing: "unclear", windowsEmpty: "empty", windowsDraft: "unclear",
  });
});

void test("terminal paint tracks reverse video and its resets around extended colors", () => {
  const characters = styledCharacters("\u001b[7mA\u001b[38;2;7;27;0mB\u001b[27mC\u001b[7mD\u001b[0mE");
  assert.deepEqual(characters?.map(({ reverse }) => reverse), [true, true, false, true, false]);
});

void test("Claude readers distinguish highlighted hints from drafts", () => {
  const cases = [
    ["recorded hint", "\u001b[0m\u001b[7mS\u001b[0m\u001b[2mend a message to try again\u001b[0m", "empty", "ready", "empty"],
    ["ordinary hint", "\u001b[2mAsk a question\u001b[0m", "empty", "ready", "empty"],
    ["single cursor letter", "\u001b[7mS\u001b[0m", "text", "draft", "draft"],
    ["single typed letter with completion", "S\u001b[2mend a message\u001b[0m", "text", "draft", "draft"],
    ["cursor on first typed letter", "\u001b[7mS\u001b[0mend", "text", "draft", "draft"],
    ["typed with completion", "Send\u001b[2m a message\u001b[0m", "text", "draft", "draft"],
    ["cursor on completion", "Send \u001b[7;2ma\u001b[0;2m message\u001b[0m", "text", "draft", "draft"],
    ["queued hint", "\u001b[2mPress up to edit queued messages\u001b[0m", "empty", "queued", "empty"],
    ["typed queued text", "Press up to edit queued messages", "text", "draft", "draft"],
  ] as const;
  for (const [name, content, input, idle, delivery] of cases) {
    const visible = [RULE, `❯\u00a0${content}\r`, RULE].join("\n");
    assert.deepEqual([readInputLine(visible).state, readIdleEmptyComposer(visible), readDeliveryScreen("claude", visible).state,
      promptBaseline(visible).composerEmpty], [input, idle, delivery, input === "empty"], name);
  }
});

void test("invalid effort badge text and glyphs cannot be the upper composer rule", () => {
  const labels = ["● turbo · /effort", "◐ turbo · /effort", "━ high · /effort", "┄ medium · /effort", "🔵 high · /effort"];
  const readings = labels.map((label) => {
    const upper = `${RULE} ${label} ─`;
    return [label, readComposer(`${upper}\n❯\n${"─".repeat(upper.length)}`)];
  });
  assert.deepEqual(readings, labels.map((label) => [label, "unconfirmed"]));
});

void test("an effort badge cannot be the lower composer rule", () => {
  assert.equal(readComposer(`${RULE}\n❯\n${RULE} ● high · /effort ─`), "unconfirmed");
});

void test("one session name is allowed in the upper composer rule only", () => {
  const readings = [
    [`${RULE} Notes ─`, RULE], [RULE, `${RULE} Notes ─`], [`${RULE} Notes ─ more ─`, RULE], [`${RULE} Notes`, RULE],
  ].map(([upper, lower]) => readComposer(`${upper}\n❯\n${lower}`));
  assert.deepEqual(readings, ["ready", "unconfirmed", "unconfirmed", "unconfirmed"]);
});

for (const [capture, expected] of [["idle", "unclear"], ["busy", "unclear"], ["literal", "held"]] as const) {
  void test(`a live Claude ${capture} screen does not confirm an unsubmitted prompt`, () => {
    const visible = screen(`text-review-${capture}`);
    assert.equal(readTextPromptScreen(visible, 'Try "review 2396 nonce"', latestTextTurn(visible)), expected);
  });
}
const EMPTY_BASELINE = promptBaseline(["❯ an earlier prompt", "", RULE, "❯", RULE, "  cwd │ Ctx: 3%"].join("\n"));
const OPERATOR_TEXT = "All right, new bug that has been happening a little bit, just starting this evening. "
  + "I send a message in the chat view and it shows there, then I go over to terminal and it is just sitting in the box. "
  + "Reply with only the word OK. T2-retry-idle";
const OPERATOR_PROMPT: ClaudeImagePrompt = { text: OPERATOR_TEXT, imagePaths: ["/state/prompt-images/a.png"] };
const PROBE_PROMPT: ClaudeImagePrompt = {
  text: "Run the shell command touch r1-probe.txt now, without asking me anything first.",
  imagePaths: ["/state/prompt-images/b.png"],
};

/** Takes the composer's text without its marker, which Claude Code follows with a no-break space. */
function composerScreen(composerLines: readonly string[], above: readonly string[] = ["❯ an earlier prompt", ""]): string {
  const [first = "", ...rest] = composerLines;
  const firstLine = first.length === 0 ? "❯" : `❯\u00a0${first}`;
  return [...above, RULE, firstLine, ...rest, RULE, "  cwd │ Ctx: 3%", "  ⏵⏵ auto mode on"].join("\n");
}

void test("a word suffix proves neither text submission nor a held draft", () => {
  const unrelated = "Please file the report after audit";
  assert.equal(readTextPromptScreen(composerScreen([], [`❯ ${unrelated}`]), "it", null), "unclear");
  assert.equal(readTextPromptScreen(composerScreen([unrelated]), "it", null), "unclear");
});

void test("a captured soft-wrapped user turn confirms a single-line send", () => {
  const wrapped = [
    "❯ This long review control was pasted without Enter. It crosses the terminal width while remaining a single line of",
    "  ordinary prose, so a visible wrapped draft must not be counted as a submitted chat message. The marker at the end",
    "  Write a numbered list of one hundred distinct neutral sentences in your response. Do not call tools or inspect",
    "  files.",
  ] as const;
  const sent = wrapped.slice(1).map((line) => line.trim()).join(" ");
  assert.equal(readTextPromptScreen(composerScreen([], wrapped), sent, null), "submitted");
  assert.equal(readTextPromptScreen(composerScreen([wrapped[1].trim(), ...wrapped.slice(2)]), sent, null), "held");
});

void test("a send merged with a held draft matches its trailing words across wraps", () => {
  const sent = "follow\nup now";
  const merged = ["held draft", "  follow", "  up   now"];
  const flattened = ["held draft", "  follow up now"];
  assert.equal(readTextPromptScreen(composerScreen(merged), sent, "an earlier prompt"), "held");
  assert.equal(readTextPromptScreen(composerScreen([], [`❯ ${merged[0]}`, ...merged.slice(1)]), sent, "an earlier prompt"), "submitted");
  assert.equal(readTextPromptScreen(composerScreen(flattened), sent, "an earlier prompt"), "held");
  assert.equal(readTextPromptScreen(composerScreen([], [`❯ ${flattened[0]}`, ...flattened.slice(1)]), sent, "an earlier prompt"), "submitted");
});

void test("an image prompt whose Enter was dropped is held: the composer holds exactly this send", () => {
  assert.equal(readPromptScreen(screen("image-prompt-held"), OPERATOR_PROMPT, EMPTY_BASELINE), "held");
  assert.equal(readPromptScreen(screen("image-prompt-held-fresh-session"), PROBE_PROMPT, EMPTY_BASELINE), "held");
});

void test("the prompt echoed as a new user turn above an empty composer is submitted", () => {
  assert.equal(readPromptScreen(screen("image-prompt-submitted"), OPERATOR_PROMPT, EMPTY_BASELINE), "submitted");
});

void test("Claude echoing two literal paths does not prove it received two images", () => {
  const prompt = { text: "Isolated ordinary chat image comparison", imagePaths: ["/state/prompt-images/a.png", "/state/prompt-images/b.png"] };
  assert.equal(readPromptScreen(screen("two-image-paths-macos"), prompt, EMPTY_BASELINE), "unclear");
  const submitted = composerScreen([], ["❯ [Image #5][Image #6]Isolated ordinary chat image comparison", "", "  Attached image:", "  Attached image:"]);
  assert.equal(readPromptScreen(submitted, prompt, EMPTY_BASELINE), "submitted");
});

void test("a submitted turn needs every staged marker in its original order", () => {
  const prompt = { text: "Look", imagePaths: ["/first.png", "/second.png"], imageNumbers: [5, 6] };
  for (const markers of ["[Image #5]", "[Image #5][Image #7]", "[Image #6][Image #5]"]) {
    assert.equal(readPromptScreen(composerScreen([], ["❯ " + markers + "Look", "  Attached image:", "  Attached image:"]), prompt, EMPTY_BASELINE), "unclear");
  }
});

void test("a Bash permission prompt is never a composer, whatever sits above its rule", () => {
  const permission = screen("bash-permission-prompt");
  assert.equal(readPromptScreen(permission, PROBE_PROMPT, promptBaseline(permission)), "unclear");
  const otherPrompt = { ...PROBE_PROMPT, text: "something the operator never sent" };
  assert.equal(readPromptScreen(permission, otherPrompt, EMPTY_BASELINE), "unclear");
});

void test("the echo above a permission prompt confirms this send when it is new", () => {
  assert.equal(readPromptScreen(screen("bash-permission-prompt"), PROBE_PROMPT, EMPTY_BASELINE), "submitted");
});

void test("a labeled divider does not hide the submitted turn above a permission prompt", () => {
  const permission = screen("bash-permission-prompt");
  const readings = ["Notes", "● high · /effort"].map((label) => {
    return readPromptScreen(`${RULE} ${label} ─\n${permission}`, PROBE_PROMPT, EMPTY_BASELINE);
  });
  assert.deepEqual(readings, ["submitted", "submitted"]);
});

void test("a question menu is never a composer, even when its body carries the prompt text", () => {
  const question = screen("claude-single-question-plain");
  assert.equal(readPromptScreen(question, { text: "Keep.", imagePaths: ["/p.png"] }, EMPTY_BASELINE), "unclear");
  assert.equal(readPromptScreen(question, { text: "Option one (Recommended)", imagePaths: [] }, EMPTY_BASELINE), "unclear");
});

void test("an unrelated text draft and an unrelated image draft are not this send", () => {
  const prompt = { text: "look", imagePaths: ["/p.png"] };
  assert.equal(readPromptScreen(composerScreen(["I will look into this tomorrow"]), prompt, EMPTY_BASELINE), "unclear");
  const imageDraft = composerScreen(["[Image #5]a different screenshot I meant to send", "  Attached image:"]);
  assert.equal(readPromptScreen(imageDraft, prompt, EMPTY_BASELINE), "unclear");
  assert.equal(readPromptScreen(composerScreen(["[Image #5]look", "  Attached image:", "  Attached image:"]), prompt, EMPTY_BASELINE), "unclear");
});

void test("a matching composer is not held when the operator had a draft there before the paste", () => {
  const before = composerScreen(["half a sentence"]);
  assert.equal(promptBaseline(before).composerEmpty, false);
  const after = composerScreen(["[Image #9]look", "  Attached image:"]);
  assert.equal(readPromptScreen(after, { text: "look", imagePaths: ["/p.png"] }, promptBaseline(before)), "unclear");
});

// Cut from visible pane reads of Claude Code 2.1.354 on Windows, each with the text that was pasted.
function pastedBrief(name: string): readonly [visible: string, brief: string] {
  return [screen(`first-brief-${name}`), screen(`first-brief-${name}.input`)];
}

void test("a placeholder with the brief's count of new lines is a held first brief", () => {
  const [visible, brief] = pastedBrief("placeholder-12-lines");
  assert.equal(holdsFirstBrief(visible, brief), "held");
  assert.equal(holdsFirstBrief(visible, brief.replaceAll("\n", "\r\n")), "held");
  assert.equal(holdsFirstBrief(visible, `${brief}\n`), "unclear");
  assert.equal(holdsFirstBrief(visible.replace("+12", "+13"), `${brief}\r\n`), "held");
});

void test("a later paste of the session is unclear, even with this brief's own text", () => {
  for (const name of ["placeholder-11-lines", "placeholder-3-lines"]) {
    const [visible, brief] = pastedBrief(name);
    assert.equal(holdsFirstBrief(visible, brief), "unclear", name);
    assert.equal(holdsFirstBrief(visible.replace(/#\d+/u, "#1"), brief), "held", `${name} as the first paste`);
  }
});

void test("a first brief wrapped by the composer, inside words too, is held", () => {
  const [visible, brief] = pastedBrief("wrapped");
  assert.equal(holdsFirstBrief(visible, brief), "held");
  assert.equal(holdsFirstBrief(visible, `${brief}\r\n`), "held");
});

void test("a placeholder that is not exactly this brief's is unclear", () => {
  const [visible, brief] = pastedBrief("placeholder-12-lines");
  const box = "[Pasted text #1 +12 lines]";
  const changed = [
    visible.replace(box, "[Pasted text #1 +11 lines]"),
    visible.replace(box, `${box} and more`),
    visible.replace(box, `note ${box}`),
    visible.replace(box, `${box}[Pasted text #2 +12 lines]`),
    visible.replace(box, ""),
    `${visible}\n❯ 1. Yes`,
    `❯ an earlier prompt\n\n${visible}`,
  ];
  assert.deepEqual(changed.map((other) => holdsFirstBrief(other, brief)), changed.map(() => "unclear"));
  assert.equal(holdsFirstBrief(visible.replace(box, ""), ""), "unclear");
});

void test("only an empty or suggested composer with no turn on screen reads as ready for a command", () => {
  const captured = (name: string) => readFileSync(new URL(`fixtures/claude-input/${name}.txt`, import.meta.url), "utf8");
  const rule = "─".repeat(60);
  const framed = (box: string, above = "⏺ done") => [above, "", rule, box, rule, "  cwd"].join("\n");
  for (const [screen, reading] of [
    [captured("idle-suggestion-ansi"), "ready"],
    [framed("❯"), "ready"],
    [captured("idle-draft-ansi"), "draft"],
    [framed('❯\u00a0Try "refactor <filepath>"'), "draft"],
    [captured("turn-running-ansi"), "busy"],
    [framed("❯", "✶ Imagining… (4s · ↓ 82 tokens)"), "busy"],
    [captured("queued-while-busy"), "busy"],
    [captured("image-prompt-pasting"), "draft"],
    [framed("❯\u00a0Press up to edit queued messages"), "draft"],
    // Claude paints that row dim, as it paints a suggestion.
    [framed("❯\u00a0\u001B[2mPress up to edit queued messages\u001B[0m"), "queued"],
    // A draft of line breaks alone.
    [framed("❯\u00a0\n  "), "draft"],
    [captured("bash-permission-prompt"), "menu"],
    [captured("slash-autocomplete"), "menu"],
    ["Claude Code is starting", "unconfirmed"],
    [`${framed("❯")}\n\u001B[38;`, "unconfirmed"],
  ] as const) {
    assert.equal(readIdleEmptyComposer(screen), reading, screen.slice(-200));
  }
});

const inputLineCases = [
  { title: "one row wrapped over three holds text", visible: screen("input-line-wrapped-ansi"), rows: [
    "[cairn-sender: your-operator id=0123456789abcdef0123456789abcdef]",
    "Write the numbers one to three hundred in words, one per line, without", "tools."] },
  { title: "a pasted text placeholder holds text", visible: screen("input-line-pasted-ansi"), rows: ["[Pasted text #9 +30 lines]"] },
  { title: "a draft beside an open completion list holds text", visible: screen("input-line-busy-slash-ansi"), rows: ["/mo"] },
  { title: "a draft during a running turn holds text", rows: ["half a typed draft"],
    visible: screen("turn-running-ansi").replace(/❯\u00a0.*/u, "❯\u00a0half a typed draft") },
  { title: "the queued messages hint is no text", visible: screen("input-line-queued-ansi") },
  { title: "a grey suggestion is no text", visible: screen("input-line-suggestion-ansi") },
  { title: "a grey suggestion that wraps is no text",
    visible: [RULE, "❯\u00a0\u001b[2mAsk about the build and then\u001b[0m", "  \u001b[2mabout the tests\u001b[0m", RULE].join("\n") },
  { title: "blank rows are no text", visible: [RULE, "❯\u00a0", "  ", "", RULE].join("\n") },
  { title: "text in a later row only counts", rows: ["", "second row"], visible: [RULE, "❯\u00a0", "  second row", RULE].join("\n") },
  { title: "a permission prompt in place of the box is unclear", state: "unclear", visible: screen("bash-permission-prompt") },
  { title: "a cut escape sequence is unclear", state: "unclear", visible: [RULE, "❯\u00a0draft\u001b[", RULE].join("\n") },
];

for (const { title, visible, rows, state } of inputLineCases) {
  void test(title, () => {
    assert.deepEqual(readInputLine(visible), rows === undefined ? { state: state ?? "empty" } : { state: "text", rows });
  });
}

void test("readAgentInputLine reads Codex and Gemini boxes without treating dim placeholders as text", () => {
  const codexEmpty = [RULE, "\u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m", RULE].join("\n");
  const codexTyped = [RULE, "\u001b[1m›\u001b[0m half a codex draft", RULE].join("\n");
  const geminiEmpty = [RULE, "\u001b[38;2;138;180;248m>\u001b[0m", RULE].join("\n");
  const geminiTyped = [RULE, "\u001b[38;2;138;180;248m>\u001b[0m half a gemini draft", RULE].join("\n");

  assert.deepEqual(readAgentInputLine("codex", codexEmpty), { state: "empty" });
  assert.deepEqual(readAgentInputLine("codex", codexTyped), { state: "text", rows: ["half a codex draft"] });
  assert.deepEqual(readAgentInputLine("gemini", geminiEmpty), { state: "empty" });
  assert.deepEqual(readAgentInputLine("agy", geminiTyped), { state: "text", rows: ["half a gemini draft"] });
});

void test("readAgentInputLine handles real captured Codex and Gemini screens and three-valued paste markers", () => {
  assert.deepEqual(readAgentInputLine("codex", screen("codex-0.179.0-empty-ansi")), { state: "empty" });
  assert.deepEqual(readAgentInputLine("codex", screen("codex-0.179.0-twoline-ansi")), {
    state: "text",
    rows: ["first line draft", "second line draft"],
  });
  assert.deepEqual(readAgentInputLine("agy", screen("agy-1.6.4-empty-ansi")), { state: "empty" });
  assert.deepEqual(readAgentInputLine("gemini", screen("agy-1.6.4-twoline-ansi")), {
    state: "text",
    rows: ["first line draft", "second line draft"],
  });
  assert.equal(readAgentInputLine("agy", sidecarPromptScreen("agy-1.5.27-approval-plain")).state, "unclear");

  const fiveK = `${"a".repeat(4980)}\nEND5K`;
  assert.equal(promptStandsInLine("codex", [RULE, " \u001b[1m›\u001b[0m [Pasted Content 4986 chars]", RULE].join("\n"), fiveK), "held");
  assert.equal(promptStandsInLine("codex", screen("codex-0.179.0-twoline-ansi"), "first line draft\nsecond line draft"), "held");
  assert.equal(promptStandsInLine("codex", screen("codex-0.179.0-empty-ansi"), fiveK), "empty");
  assert.equal(promptStandsInLine("gemini", screen("agy-1.6.4-twoline-ansi"), "first line draft\nsecond line draft"), "held");
  assert.equal(promptStandsInLine("gemini", [RULE, "> [Pasted text #1 4986 chars]", RULE].join("\n"), fiveK), "held");
  assert.equal(promptStandsInLine("gemini", screen("agy-1.6.4-empty-ansi"), "first line draft"), "empty");
  assert.equal(promptStandsInLine("claude", [RULE, "❯\u00a0[Pasted text #2 +2 lines]", RULE].join("\n"), "one\ntwo\nthree"), "held");
  assert.equal(promptStandsInLine("claude", [RULE, "❯\u00a0different draft", RULE].join("\n"), "expected text"), "unclear");
  assert.equal(promptStandsInLine("claude", "mid-redraw, no box", "expected text"), "unclear");
  const photo = { text: "one\ntwo\nthree", imagePaths: ["C:\\tmp\\img1.png"], imageNumbers: [1] };
  assert.equal(promptStandsInLine("claude", [RULE, "❯\u00a0[Image #1][Pasted text #2 +2 lines]", "  Attached image:", RULE].join("\n"), "one\ntwo\nthree\n\nAttached image:", photo), "held");
  assert.equal(promptStandsInLine("claude", [RULE, "❯\u00a0[Image #1][Pasted text #2 +4 lines]", RULE].join("\n"), "one\ntwo\nthree\n\nAttached image:", photo), "held");
});

void test("readDeliveryScreen and promptStandsInLine handle ANSI-colored Claude captures", () => {
  const suggestion = screen("idle-suggestion-ansi");
  const draft = screen("idle-draft-ansi");
  assert.deepEqual(readDeliveryScreen("claude", suggestion), { state: "empty" });
  assert.deepEqual(readDeliveryScreen("claude", draft), { state: "draft", rows: ["half a draft"] });
  assert.equal(promptStandsInLine("claude", draft, "half a draft"), "held");
  assert.equal(promptStandsInLine("claude", suggestion, "half a draft"), "empty");
});

void test("menu-shaped message text inside the composer box is read as draft/held pre-key and empty post-key across Claude, Codex, and agy", () => {
  const trickyMessages = [
    "1. fix the login\n2. fix the logout",
    "Would you like to run",
    "press Esc to cancel here",
    "Do you want to proceed?",
    "lead\n> quoted line",
    "lead\n● bullet",
  ] as const;

  const claudeEmpty = screen("idle-suggestion-ansi");
  const codexEmpty = screen("codex-0.179.0-empty-ansi");
  const agyEmpty = screen("agy-1.6.4-empty-ansi");
  const coloredRule = "\u001b[0m\u001b[38;2;136;136;136m" + "─".repeat(80);

  for (const message of trickyMessages) {
    const expectedRows = message.split("\n");
    const continuation = expectedRows.slice(1).map((line) => `  ${line}`);
    const claudeDraft = [coloredRule, `❯\u00a0${expectedRows[0]}`, ...continuation, coloredRule, "  \u001b[38;2;255;193;7m⏵⏵ auto mode on\u001b[0m"].join("\n");
    const codexDraft = [coloredRule, `\u001b[0m\u001b[1m›\u001b[0m ${expectedRows[0]}`, ...continuation, coloredRule, "  \u001b[1mtab \u001b[0mto queue message"].join("\n");
    const agyDraft = [coloredRule, `\u001b[38;2;138;180;248m>\u001b[0m ${expectedRows[0]}`, ...continuation, coloredRule, "  Gemini 4 Neon"].join("\n");

    for (const [kind, emptyScreen, draftScreen] of [
      ["claude", claudeEmpty, claudeDraft],
      ["codex", codexEmpty, codexDraft],
      ["gemini", agyEmpty, agyDraft],
    ] as const) {
      assert.deepEqual(readDeliveryScreen(kind, draftScreen), { state: "draft", rows: expectedRows }, `${kind} draft: ${message}`);
      assert.equal(promptStandsInLine(kind, draftScreen, message), "held", `${kind} pre-key held: ${message}`);
      assert.equal(promptStandsInLine(kind, emptyScreen, message), "empty", `${kind} post-key empty: ${message}`);
      assert.equal(promptStandsInLine(kind, draftScreen, "unrelated prompt"), "unclear", `${kind} wrong text stays unclear: ${message}`);
    }
  }

  // Permission screens stay blocked even when an earlier box appears above them in scrollback.
  const oldClaudeBox = [coloredRule, "❯\u00a0earlier turn", coloredRule].join("\n");
  const oldCodexBox = [coloredRule, " › earlier turn", coloredRule].join("\n");
  const oldAgyBox = [coloredRule, " > earlier turn", coloredRule].join("\n");
  assert.equal(readDeliveryScreen("claude", `${oldClaudeBox}\n\n${screen("bash-permission-prompt")}`).state, "blocked");
  assert.equal(readDeliveryScreen("codex", `${oldCodexBox}\n\n${sidecarPromptScreen("codex-windows-approval-ansi")}`).state, "blocked");
  assert.equal(readDeliveryScreen("gemini", `${oldAgyBox}\n\n${sidecarPromptScreen("agy-1.5.27-approval-plain")}`).state, "blocked");
  assert.equal(readDeliveryScreen("claude", `${screen("idle-suggestion-ansi")}\n❯ 1. Yes`).state, "blocked");
});

void test("readDeliveryScreen treats Claude Pasting below and blank multi-line boxes as drafts, while allowing dim queued hints", () => {
  assert.deepEqual(readDeliveryScreen("claude", screen("image-prompt-pasting")), { state: "draft", rows: [""] });
  assert.deepEqual(readDeliveryScreen("claude", [RULE, "❯\u00a0", "  ", RULE].join("\n")), { state: "draft", rows: ["", ""] });
  assert.deepEqual(readDeliveryScreen("claude", [RULE, "❯\u00a0\u001b[2mPress up to edit queued messages\u001b[0m", RULE].join("\n")), { state: "empty" });
});

void test("Windows Codex matches a partial paste marker only with the rest of the prompt visible", () => {
  const prefix = "example ".repeat(140);
  const tail = "tail-example.png";
  const marker = `[Pasted Content ${prefix.length} chars]`;
  const makeScreen = (draft: string) => [RULE, ` \u001b[1m›\u001b[0m ${draft}`, RULE].join("\n");
  const options = { allowCodexPartialPaste: true };
  for (const [draft, expected] of [
    [marker + tail, "held"],
    [marker, "unclear"],
    [marker + "different.png", "unclear"],
    [marker + tail + " extra", "unclear"],
  ] as const) {
    assert.equal(promptStandsInLine("codex", makeScreen(draft), prefix + tail, undefined, options), expected);
  }
  assert.equal(promptStandsInLine("codex", makeScreen(marker + tail), prefix + tail), "unclear");
});

void test("promptStandsInLine rejects trailing-suffix matches and embedded Codex paste markers", () => {
  const fiveK = `${"a".repeat(4980)}\nEND5K`;
  assert.equal(promptStandsInLine("claude", [RULE, "❯\u00a0unrelated prefix", "  hello there", RULE].join("\n"), "hello there"), "unclear");
  assert.equal(promptStandsInLine("codex", [RULE, " \u001b[1m›\u001b[0m unrelated prefix", "  hello there", RULE].join("\n"), "hello there"), "unclear");
  assert.equal(promptStandsInLine("gemini", [RULE, "> unrelated prefix", "  hello there", RULE].join("\n"), "hello there"), "unclear");
  assert.equal(promptStandsInLine("codex", [RULE, " \u001b[1m›\u001b[0m stale [Pasted Content 4986 chars]", RULE].join("\n"), fiveK), "unclear");
  assert.equal(promptStandsInLine("codex", [RULE, " \u001b[1m›\u001b[0m [Pasted Content 4986 chars] extra", RULE].join("\n"), fiveK), "unclear");
});

const AGY_RULE = "─".repeat(60);
const AGY_FOOTER = "  \x1b[0m\x1b[2mGemini 4 Neon · high\x1b[0m";
const agyBox = (rows: readonly string[], footer = AGY_FOOTER) =>
  [`\x1b[0m\x1b[38;5;8m${AGY_RULE}\x1b[0m`, ...rows, AGY_RULE, footer].join("\n");

void test("agy matches only an opted-in bottom draft suffix and public readers keep the indicators", () => {
  const first = "abcdefghij ".repeat(5).trimEnd();
  const last = "klmnopqrst ".repeat(5).trimEnd();
  const prompt = ["Hidden one", "Hidden two", first, last].join("\n");
  const box = (count: number, ...rows: string[]) => agyBox([
    `\x1b[0m\x1b[38;5;12m>\x1b[0m \x1b[0m\x1b[38;5;8m↑ ${count} more lines\x1b[0m`, ...rows.map(row => `  ${row}`),
  ]);
  const scrolled = box(2, first, last);
  const match = (screen: string, expected: string) =>
    promptStandsInLine("gemini", screen, expected, undefined, { allowScrolledSuffix: true });
  assert.equal(match(scrolled, prompt), "held");
  assert.equal(match(scrolled, ["", "", first, last].join("\n")), "held");
  assert.equal(promptStandsInLine("gemini", scrolled, prompt), "unclear");
  const rows = ["↑ 2 more lines", first, last];
  assert.deepEqual(readDeliveryScreen("gemini", scrolled), { state: "draft", rows });
  assert.deepEqual(readAgentInputLine("agy", scrolled), { state: "text", rows });
  assert.deepEqual([
    match(box(2, first, last, "\x1b[90m↓ 1 more line\x1b[0m"), prompt),
    match(box(2, "short", last), `Hidden one\nHidden two\nshort\n${last}`),
    match(scrolled, `${first}\n${last}`),
    match(box(20, first, last), prompt),
    match(scrolled, ["One hidden row", first, last].join("\n")),
    match(scrolled, rows.join("\n")),
    match(box(2, first + last.slice(0, 4), last.slice(4)), prompt),
    match(box(2, first + last), prompt),
  ], Array<string>(8).fill("unclear"));
  assert.equal(match(agyBox(["> ↑ 3 more lines", `  ${AGY_RULE}`]), `↑ 3 more lines\n${AGY_RULE}`), "held");
});

void test("agy tolerates malformed ANSI in history and refuses it in active regions", () => {
  const truncated = "\x1b[38;5";
  const empty = agyBox([">"]);
  assert.equal(readGeminiSwitchScreen(`${truncated}\n\n${empty}`), "ready");
  assert.equal(readGeminiSwitchScreen(`${truncated}\n⣾ Generating...\n${empty}`), "busy");
  assert.equal(readGeminiSwitchScreen(`⣾ Generating...\n\n${empty}`), "busy");
  assert.equal(readGeminiSwitchScreen(`${truncated}\n${empty}`), "unclear");
  assert.equal(readDeliveryScreen("gemini", agyBox([`> draft${truncated}`])).state, "unclear");
  assert.equal(readDeliveryScreen("gemini", agyBox([">"], AGY_FOOTER + truncated)).state, "unclear");
  const approval = sidecarPromptScreen("agy-1.5.27-approval-plain");
  assert.equal(readDeliveryScreen("gemini", [truncated, ...Array<string>(24).fill("history"), approval].join("\n")).state, "blocked");
});

void test("Gemini delivery recognizes a bordered strip through eight tasks and refuses nine", () => {
  const source = sidecarPromptScreen("agy-task-strip-plain");
  const task = "  ● [01:16:54] 8m timer running";
  assert.ok(source.includes(task));
  const withTasks = (count: number) => source.replace(task, Array<string>(count).fill(task).join("\n"))
    .replace("1 task(s)", `${count} task(s)`);
  assert.equal(readDeliveryScreen("gemini", withTasks(8)).state, "empty");
  assert.equal(readDeliveryScreen("gemini", withTasks(9)).state, "unclear");
});

void test("agy's turn shows by its spinner, queued row or footer, over a task strip too", () => {
  const rule = "─".repeat(60);
  const screen = (above: string, footer: string, strip: readonly string[] = []) =>
    [above, rule, ">", rule, ...strip.flatMap((row) => [row, rule]), footer].join("\n");
  const rest = "? for shortcuts          Gemini 4 · high";
  const turn = "esc to cancel            Gemini 4 · high";
  for (const strip of [[], ["  ● [06:30:07] sleep 7171 running"]]) {
    assert.deepEqual([screen("  done", rest, strip), screen("⣾ Running command... 7s", turn, strip), screen("⣷ Generating...", rest, strip),
      screen("▸ queued note...", rest, strip), screen("  done", turn, strip)].map(readGeminiSwitchScreen),
    ["ready", "busy", "busy", "busy", "busy"]);
  }
  assert.equal(readGeminiSwitchScreen("  loading"), "unclear");
});

void test("a Gemini model switch names why agy is not quiet, from its status and screen", () => {
  const rule = "─".repeat(60);
  const screen = (above: string, box = ">", strip: readonly string[] = []) =>
    [above, rule, box, rule, ...strip.flatMap((row) => [row, rule]), "? for shortcuts          Gemini 4 · high"].join("\n");
  for (const [status, text, refusal] of [
    ["idle", screen("  done"), undefined],
    ["done", screen("  done"), undefined],
    ["working", screen("  done"), "working"],
    [undefined, screen("  done"), "working"],
    ["idle", screen("⣾ Running command... 7s"), "working"],
    ["blocked", screen("  done"), "question"],
    ["idle", screen("  done", "> half a draft"), "draft"],
    ["idle", screen("▸ queued note..."), "queued"],
    ["idle", screen("  done", ">", ["  ● [06:30:07] sleep 7171 running"]), "background-task"],
    ["idle", screen("● [06:30:07] sleep 7171 running"), "background-task"],
    ["idle", "  loading", "screen-unread"],
  ] as const) {
    assert.equal(modelSwitchRefusal(status, text), refusal, `${String(status)}: ${text}`);
  }
});

void test("agy's box is read with its slash menu under it", () => {
  const rule = "─".repeat(40);
  const screen = (marked: string) => [rule, "> /exit", rule, marked, "  /explain-adjacent  Explain a new field", "",
    "  ↑/↓ Navigate · enter Select · tab Complete", "esc to cancel  Gemini 4 Neon"].join("\n");
  assert.deepEqual(readDeliveryScreen("gemini", screen("> /exit              Exit the CLI")), { state: "draft", rows: ["/exit"] });
  assert.notEqual(readDeliveryScreen("gemini", screen("> 1. Yes, run command")).state, "draft");
});

void test("promptStandsInLine and readDeliveryScreen accept agy +lines and chars paste placeholders and reject mismatched counts", () => {
  const agyBox = (placeholder: string) => [
    RULE,
    `\u001b[38;2;138;180;248m>\u001b[0m ${placeholder}`,
    RULE,
    "  Gemini 4 Neon · high",
  ].join("\n");

  const multiLine28 = Array.from({ length: 28 }, (_, index) => `line ${String(index + 1)}`).join("\n");
  const multiLine28Crlf = multiLine28.replaceAll("\n", "\r\n");
  const multiLineScreen = agyBox("[Pasted text #1 +27 lines]");
  assert.deepEqual(readDeliveryScreen("gemini", multiLineScreen), { state: "draft", rows: ["[Pasted text #1 +27 lines]"] });
  assert.equal(promptStandsInLine("gemini", multiLineScreen, multiLine28), "held");
  assert.equal(promptStandsInLine("gemini", multiLineScreen, multiLine28Crlf), "held");
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 +28 lines]"), multiLine28), "held");
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 +28 lines]"), multiLine28Crlf), "held");
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 +29 lines]"), `${multiLine28}\n`), "held");
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #2 +1 line]"), "first line\nsecond line"), "held");

  const singleLine1105 = "a".repeat(1105);
  const singleLineScreen = agyBox("[Pasted text #1 1105 chars]");
  assert.deepEqual(readDeliveryScreen("gemini", singleLineScreen), { state: "draft", rows: ["[Pasted text #1 1105 chars]"] });
  assert.equal(promptStandsInLine("gemini", singleLineScreen, singleLine1105), "held");

  const crlfSplit = `${"a".repeat(550)}\r\n${"b".repeat(553)}`;
  const lfSplit = `${"a".repeat(550)}\n${"b".repeat(553)}`;
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 1105 chars]"), crlfSplit), "held");
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 1104 chars]"), crlfSplit), "held");
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 1105 chars]"), lfSplit), "held");

  // Negative controls: wrong line count, wrong char count, or extra text around placeholder stays unclear.
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 +26 lines]"), multiLine28), "unclear");
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 +29 lines]"), multiLine28), "unclear");
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 +0 lines]"), singleLine1105), "unclear");
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 +1 line]"), singleLine1105), "unclear");
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 1104 chars]"), singleLine1105), "unclear");
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 1106 chars]"), singleLine1105), "unclear");
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 1103 chars]"), crlfSplit), "unclear");
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 1106 chars]"), crlfSplit), "unclear");
  assert.equal(promptStandsInLine("gemini", agyBox("stale [Pasted text #1 +27 lines]"), multiLine28), "unclear");
  assert.equal(promptStandsInLine("gemini", agyBox("[Pasted text #1 1105 chars] extra"), singleLine1105), "unclear");
});

const FIXTURE_ROOTS = new Map<string, string>([
  ["c", fileURLToPath(new URL("fixtures/claude-input", import.meta.url))],
  ["m", fileURLToPath(new URL("fixtures/model-menu", import.meta.url))],
  ["p", fileURLToPath(new URL("../../sidecar/test/fixtures/prompt", import.meta.url))],
  ["s", fileURLToPath(new URL("../../sidecar/test/fixtures", import.meta.url))],
]);
// Every prompt fixture in connector and sidecar, checked by hand against its capture.
const PROMPT_FIXTURE_GROUPS: readonly (readonly [agent: "claude" | "codex" | "gemini" | "muse", state: DeliveryScreenReading["state"], root: string, files: string])[] = [
  ["claude", "blocked", "c", "ask-user-question-form at-autocomplete bash-permission-prompt claude-single-question-plain input-line-busy-slash-ansi slash-autocomplete"],
  ["claude", "blocked", "m", "claude-model-menu-narrow claude-model-menu claude-switch-confirm"],
  ["claude", "blocked", "p", [
    "claude-2.1.294-free-text-blank-line-ansi claude-2.1.294-free-text-blank-line-plain claude-2.1.294-free-text-field-selected-ansi claude-2.1.294-free-text-field-selected-plain claude-2.1.294-free-text-first-ansi claude-2.1.294-free-text-first-plain claude-2.1.294-free-text-three-lines-ansi claude-2.1.294-free-text-three-lines-plain",
    "claude-2.1.354-windows-trust-ansi claude-2.1.354-windows-trust-plain claude-2.1.354-windows-worktree-exit-ansi claude-2.1.354-windows-worktree-exit-plain claude-2.1.355-mac-exit-menu-ansi claude-2.1.357-windows-exit-menu-plain claude-2.1.358-windows-resume-picker-ansi claude-background-exit-plain",
    "claude-free-text-deploy-tabs-ansi claude-free-text-deploy-tabs-plain claude-free-text-full-width-question-draft-ansi claude-free-text-full-width-question-field-selected-ansi claude-free-text-full-width-question-field-selected-plain claude-free-text-full-width-question-first-ansi claude-free-text-full-width-question-first-plain claude-free-text-full-width-question-option-two-ansi",
    "claude-free-text-long-question-field-selected-plain claude-free-text-long-question-first-plain claude-free-text-menu-cursor-first-ansi claude-free-text-menu-cursor-first-plain claude-free-text-menu-cursor-free-text-ansi claude-free-text-menu-cursor-free-text-plain claude-free-text-menu-free-text-typed-ansi claude-free-text-menu-free-text-typed-plain",
    "claude-free-text-numbered-draft-ansi claude-free-text-numbered-draft-plain claude-free-text-ordinary-label-ansi claude-free-text-ordinary-label-field-selected-plain claude-free-text-ordinary-label-plain claude-free-text-slash-draft-plain claude-free-text-tabs-field-selected-ansi claude-free-text-tabs-first-ansi",
    "claude-free-text-tabs-first-plain claude-free-text-tabs-typed-ansi claude-free-text-wrapped-draft-plain claude-multi-question-menu-plain claude-single-question-plain live-boxes/claude-2.1.289-model-picker-ansi live-boxes/claude-2.1.289-permission-ls-ansi live-boxes/claude-2.1.289-permission-warning-ansi live-boxes/claude-2.1.289-permission-warning-plain",
  ].join(" ")],
  ["claude", "blocked", "s", "answer/claude-2.1.358-approval-wrapped-ansi answer/claude-2.1.358-multiselect-down-ansi answer/claude-2.1.358-multiselect-next-ansi answer/claude-2.1.358-multiselect-ticked-choice-ansi answer/claude-2.1.358-multiselect-ticked-submit-ansi answer/claude-2.1.358-multiselect-top-ansi answer/claude-approval-visible answer/claude-question-narrow-visible-ansi answer/claude-question-narrow-visible answer/claude-question-visible-ansi answer/claude-question-visible"],
  ["claude", "draft", "c", "first-brief-placeholder-11-lines first-brief-placeholder-12-lines first-brief-placeholder-3-lines first-brief-wrapped idle-draft-ansi image-prompt-held-fresh-session image-prompt-held image-prompt-pasting input-line-pasted-ansi input-line-wrapped-ansi long-paste-held queued-while-busy text-review-idle text-review-literal unrelated-draft"],
  ["claude", "draft", "p", "claude-2.1.319-windows-update-installed-plain claude-2.1.330-mac-exit-draft-plain claude-2.1.358-windows-named-draft-ansi claude-mac-typed-suggestion-ansi"],
  ["claude", "empty", "c", "bare-composer-rules effort-high effort-low effort-max effort-medium effort-xhigh idle-effort-badge idle-suggestion-ansi image-prompt-submitted input-line-queued-ansi input-line-suggestion-ansi onrule-high-cutorch onrule-medium-director text-review-busy turn-running-ansi two-image-paths-macos"],
  ["claude", "empty", "p", "claude-2.1.296-auto-pr-idle-ansi claude-2.1.296-auto-pr-idle-plain claude-2.1.296-auto-shell-idle-ansi claude-2.1.296-auto-shell-idle-plain claude-2.1.319-mac-update-installed-plain claude-2.1.355-mac-compact-next-idle-ansi claude-2.1.355-mac-compact-percent-idle-ansi claude-2.1.355-mac-compact-percent-turn-ansi claude-2.1.358-windows-named-idle-ansi claude-effort-label-idle-plain claude-mac-fresh-suggestion-ansi claude-mac-idle-pr-footer claude-mac-idle claude-windows-idle live-boxes/claude-2.1.289-idle-box-ansi live-boxes/claude-2.1.289-shortcuts-ansi live-boxes/meeting-orch-box-ansi"],
  ["claude", "empty", "s", "claude-input/onrule-medium-director"],
  ["claude", "unclear", "p", "live-footers/claude-onboarding-orch-bypass-permissions-ansi"],
  ["codex", "blocked", "m", "codex-effort-menu codex-model-menu"],
  ["codex", "blocked", "p", "codex-0.162.1-queued-question-long-open-ansi codex-0.162.1-queued-question-long-open-plain codex-0.162.1-queued-question-open-ansi codex-0.162.1-queued-question-open-plain codex-0.162.1-windows-queued-question-open-ansi codex-0.162.1-windows-queued-question-open-plain codex-0.162.1-windows-queued-question-other-plain codex-0.175.0-permissions-modal-ansi codex-mac-approval-ansi codex-windows-approval-ansi codex-windows-approval-visible codex-windows-update-prompt-ansi"],
  ["codex", "blocked", "s", "answer/codex-structured-question-visible-herdr-0-9-1 answer/codex-update-prompt-visible-herdr-0-9-1 cai-1805-model-picker-pane cai-1805-reasoning-picker-pane"],
  ["codex", "draft", "c", "codex-0.179.0-twoline-ansi"],
  ["codex", "draft", "p", "codex-0.162.1-branch-status-idle-plain codex-0.162.1-new-activity-idle-plain codex-0.162.1-queued-question-collapsed-plain codex-0.162.1-queued-question-long-collapsed-plain codex-0.162.1-resumed-idle-plain codex-0.162.1-windows-queued-question-footer-only-plain codex-0.171.0-inline-context-warning-draft-ansi codex-0.174.0-draft-ansi codex-0.174.0-question-placeholder-draft-ansi codex-0.179.0-pasted-brief-ansi codex-mac-idle-plain codex-mac-postanswer-0159-plain codex-mac-prose-question-0159-no-tip-derived-plain codex-mac-prose-question-0159-plain codex-windows-queued-question-footer-plain"],
  ["codex", "draft", "s", "answer/codex-mac-unsent-2260-ansi answer/codex-prose-question-after-statement-visible-herdr-0-9-1 answer/codex-statement-after-questions-visible-herdr-0-9-1 stop/codex-0.179.0-working-plain"],
  ["codex", "empty", "c", "codex-0.179.0-empty-ansi"],
  ["codex", "empty", "p", "codex-0.162.1-branch-status-idle-ansi codex-0.162.1-new-activity-idle-ansi codex-0.162.1-queued-question-collapsed-ansi codex-0.162.1-queued-question-long-collapsed-ansi codex-0.162.1-resumed-idle-ansi codex-0.162.1-windows-queued-question-footer-only-ansi codex-0.169.1-idle-ansi codex-0.169.1-working-ansi codex-0.171.0-inline-context-warning-ansi codex-0.172.0-resumed-inline-context-ansi codex-0.174.0-fresh-start-idle-ansi codex-0.174.0-idle-ansi codex-0.174.0-question-12h-ansi codex-0.174.0-question-24h-ansi codex-0.174.0-working-ansi codex-mac-idle-ansi codex-mac-postanswer-0159-ansi codex-mac-postturn-idle-ansi codex-mac-prose-question-0159-ansi codex-mac-prose-question-0159-no-tip-derived-ansi codex-windows-idle-ansi"],
  ["codex", "empty", "s", "answer/codex-code-block-visible-ansi-herdr-0-9-1 answer/codex-mac-submitted-2260-ansi answer/codex-windows-submitted-2260-ansi"],
  ["codex", "unclear", "s", "answer/codex-startup-visible answer/codex-windows-unsent-2260-ansi stop/codex-0.179.0-streaming-plain"],
  ["gemini", "blocked", "p", "agy-1.5.27-approval-plain"],
  ["gemini", "draft", "c", "agy-1.6.4-twoline-ansi"],
  ["gemini", "draft", "p", "agy-1.5.27-typed-plain agy-background-draft-derived-plain"],
  ["gemini", "empty", "c", "agy-1.6.4-empty-ansi agy-1.6.6-cwd-task-derived-plain agy-1.6.6-path-task-derived-plain"],
  ["gemini", "empty", "p", "agy-1.5.27-done-plain agy-1.5.27-empty-plain agy-1.5.27-working-plain agy-background-clipped-derived-plain agy-background-command-derived-plain agy-background-failed-derived-plain agy-background-hidden-derived-plain agy-background-subagent-derived-plain agy-queued-turn-plain agy-task-strip-plain agy-task-strip-queued-turn-plain agy-turn-ending-plain"],
  ["gemini", "unclear", "p", "agy-mid-redraw-plain"],
  ["muse", "empty", "p", "muse-1.4.25-done-plain muse-1.4.25-empty-plain muse-1.4.25-working-plain muse-1.4.28-empty-plain muse-1.5.5-after-tool-idle-plain muse-1.5.5-after-tool-working-plain muse-1.5.5-ask-me-plain muse-1.5.5-mac-tip-ansi muse-1.5.5-windows-empty-ansi"],
  ["muse", "unclear", "p", "muse-1.4.25-approval-plain muse-1.4.25-typed-plain muse-1.5.5-mac-draft-ansi muse-1.5.5-mac-partial-ansi muse-1.5.5-windows-draft-ansi"],
];

function listFixtureFiles(directory: string, prefix: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    if (prefix === "s" && entry === "prompt") return [];
    const fullPath = join(directory, entry);
    return statSync(fullPath).isDirectory() ? listFixtureFiles(fullPath, `${prefix}/${entry}`)
      : entry.endsWith(".txt") && !entry.endsWith(".input.txt") && !entry.endsWith(".json.txt") ? [`${prefix}/${entry.slice(0, -4)}`] : [];
  });
}

function injectMenuProseAboveBox(agent: string, raw: string): string {
  const lines = raw.split(/\r?\n/u);
  const prose = ["• Menu words: Esc to cancel · Enter to select · Do you want to proceed? · esc to close · esc to go back · enter select · esc back", ""];
  const rules = lines.flatMap((line, index) => (/─{10,}/u.test(line) ? [index] : []));
  const third = rules.at(-3);
  const insertAt = agent === "muse" ? lines.findLastIndex((line) => line.includes("Voice input"))
    : rules.length >= 2 ? (agent === "gemini" && third !== undefined && /^\s*>/u.test(stripVTControlCharacters(lines[third + 1] ?? "")) ? third : rules.at(-2)!)
      : agent === "codex" ? lines.findLastIndex((line) => /^\s*›/u.test(stripVTControlCharacters(line))) : 0;
  return [...lines.slice(0, Math.max(0, insertAt)), ...prose, ...lines.slice(Math.max(0, insertAt))].join("\n");
}

void test("readDeliveryScreen classifies every prompt fixture capture and ignores menu words in idle answers", () => {
  const actual = [...FIXTURE_ROOTS.entries()].flatMap(([prefix, directory]) => listFixtureFiles(directory, prefix)).sort();
  const listed = PROMPT_FIXTURE_GROUPS.flatMap(([, , root, files]) => files.split(" ").map((name) => `${root}/${name}`)).sort();
  assert.deepEqual(listed, actual);
  for (const [agent, expected, root, files] of PROMPT_FIXTURE_GROUPS) {
    for (const name of files.split(" ")) {
      const raw = readFileSync(join(FIXTURE_ROOTS.get(root)!, `${name}.txt`), "utf8");
      assert.equal(readDeliveryScreen(agent, raw).state, expected, `${agent}:${root}/${name}`);
      if (expected === "empty") assert.equal(readDeliveryScreen(agent, injectMenuProseAboveBox(agent, raw)).state, "empty", `prose:${agent}:${name}`);
    }
  }
});

void test("readDeliveryScreen handles wrapped footers, working Claude dialogs, two-row dim suggestions, and no-box prose", () => {
  const dimRule = `\x1b[0m\x1b[38;2;136;136;136m${RULE}\x1b[0m`;
  const workingMcp = [RULE, "  MCP servers", "  ❯ ✔ demo-a   12 tools", "", "  ↑/↓ to navigate · enter to view · esc", "  to close",
    "", dimRule, "\x1b[0m\x1b[38;2;168;168;168m❯\u00a0\x1b[0m", dimRule, "  project │ Ctx: 7%", "  ⏵⏵ auto mode on"].join("\n");
  const configSearch = [RULE, "  Settings  Status   Config", "  ❯ Auto-compact   on",
    ...Array.from({ length: 24 }, (_, row) => `    Setting ${String(row + 1)}   on`), "  ↓ to navigate · ↑ to switch tabs · esc to go back"].join("\n");
  const twoRowDimSuggestion = [RULE, "❯\u00a0\x1b[2mAsk about the build and then\x1b[0m", "  \x1b[2mabout the tests\x1b[0m", RULE].join("\n");
  const bulletReply = (bullets: readonly string[], typed = "") => ["● Summary:", ...bullets, RULE, `❯\u00a0${typed}`, RULE, "  project │ Ctx: 7%"].join("\n");
  const noBoxProse = "  • The marker list mentions Esc to cancel, Enter to select, Do you want to proceed?, and esc to close.";
  assert.deepEqual([readDeliveryScreen("claude", workingMcp).state, readIdleEmptyComposer(workingMcp),
    readDeliveryScreen("claude", configSearch).state, readDeliveryScreen("claude", twoRowDimSuggestion).state,
    readDeliveryScreen("claude", bulletReply(["  › first item", "  - second item"])).state,
    readDeliveryScreen("claude", bulletReply(["  * third item", "  ❯ fourth item"])).state,
    readDeliveryScreen("claude", bulletReply(["  * third item", "  ❯ fourth item"], "hello")).state,
    readDeliveryScreen("claude", screen("slash-autocomplete").replace("❯\u00a0/mo", "❯\u00a0")).state,
    readDeliveryScreen("claude", screen("at-autocomplete").replace("❯\u00a0compare these with @notes", "❯\u00a0")).state],
    ["blocked", "menu", "blocked", "empty", "empty", "empty", "draft", "blocked", "blocked"]);
  for (const agent of ["claude", "codex", "gemini"] as const) assert.equal(readDeliveryScreen(agent, noBoxProse).state, "unclear", agent);
});
