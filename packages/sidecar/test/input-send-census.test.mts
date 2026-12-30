import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * Every production call that can put bytes into an agent's pane, found by the TypeScript parser and
 * compared for exact equality with the inventory below (CAI-2040). A new writer fails this test
 * until someone decides which origin it is and whether the unknown-input veto must cover it.
 */
const REPOSITORY_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SOURCE_ROOTS = ["packages/sidecar/src", "packages/connector/src"];
const PORT_WRITE_METHODS = new Set(["sendKeys", "sendText", "submitPrompt", "promptWrapUp", "escapeQuestion"]);
const UPLINK_WRITE_ACTIONS = new Set(["pane.input", "pane.keys", "agent.prompt"]);
const DAEMON_WRITE_METHODS = new Set(["pane.send_text", "pane.send_keys", "pane.send_input", "agent.prompt"]);

type SiteRole =
  | "operator Stop under the session lease, through a connector that checks the pane"
  | "operator's Cancel under the session lease, in the agent's order, on the Up key only"
  | "/model into the named idle agent with an empty input line"
  | "a key into the model menu the last reading showed, on the checked terminal"
  | "the menu's own letter or number, on the checked terminal"
  | "one Escape into the checked session after a working screen with no dialog"
  | "operator's Cancel under the session lease, one Up into an empty input line while only his own messages wait"
  | "one Down that leaves the typed history Up opens when nothing was waiting any more"
  | "a saved switch (Codex, or agy on Windows) or ending a Gemini start that ran another model: /exit into the checked input box"
  | "a saved switch (Codex, or agy on Windows) or ending a Gemini start that ran another model: Enter only once the box is read holding exactly /exit"
  | "a saved switch's end on Windows: Ctrl+C into the checked idle Claude with an empty input line, so that it leaves"
  | "a saved switch's end on Windows: Enter only while the checked Claude lives and a screen just read has the first option marked"
  | "nonce check into the new managed workspace's verified shell before the agent starts"
  | "executable lookup into the reserved launch shell"
  | "Codex version read into the bound launch shell once it is idle"
  | "interrupt of a Codex version read still running at its deadline"
  | "GitHub command setup in the verified launch shell"
  | "terminal reset typed into an idle Windows launch shell that an ended agent left"
  | "marked launch into the reserved and checked empty shell"
  | "automatic answer, vetoed unless the feed shows a parsed question"
  | "automatic first-prompt Enter, sessionless only"
  | "operator input under the session lease"
  | "a saved switch's end: /exit into an empty Codex or Windows agy input box"
  | "a saved switch's end: Enter only once the box is read holding exactly /exit"
  | "operator input under the occurrence lease"
  | "operator input into a plain terminal, under the operator's grant and no lease"
  | "sidecar to connector forwarder"
  | "connector to daemon write"
  | "operator session command into the named idle Claude with an empty input line"
  | "a retry's prompt into the checked idle agent that still stands at the named failed turn, over an empty input line"
  | "pinned Claude launch into the attempt's verified empty shell"
  | "environment probe into the throwaway workspace it created, never an agent's pane"
  | "approved command into a plain terminal, guarded right before the write by an idle-shell read and the terminal ID check"
  | "operator's permission switch under the session lease, typed only at an empty input box"
  | "operator's permission switch under the session lease, one Escape per question"
  | "nonce probe after the checked shell's interrupt, before the next resume command"
  | "the checked empty shell's input line dropped before a resume's first text, no Enter"
  | "operator's Clear line under the session lease, Ctrl+U only, through a connector that reads the line before each key"
  | "mid-turn prompt paste into the checked empty, unblocked input line of a proven delivery agent"
  | "mid-turn delivery key into an unblocked agent whose input line holds only the pasted prompt right before sending";

/**
 * Written by hand from the approach's pinned lines (input/index.ts 815, 999, 1003, 1203, 1308, 1369;
 * answer/index.ts's two fenced writes; the remote forwarders; executor.ts 695 to 718; the
 * environment probe's send_input), keyed as
 * file :: enclosing function :: callee :: literal so a moved line does not break the pin.
 */
const EXPECTED_SITES: Readonly<Record<string, SiteRole>> = {
  "packages/sidecar/src/answer/index.ts :: deliverAnswer :: port.submitPrompt :: ":
    "automatic answer, vetoed unless the feed shows a parsed question",
  "packages/sidecar/src/answer/index.ts :: deliverAnswer :: port.sendKeys :: ":
    "automatic answer, vetoed unless the feed shows a parsed question",
  // Test contract corrected because: CAI-2416 adds the free-text answer's text and key writes,
  // fenced like the option answer's; CAI-2689 moves the key write into the helper both answers share.
  "packages/sidecar/src/answer/index.ts :: keyWriter :: port.sendKeys :: ":
    "automatic answer, vetoed unless the feed shows a parsed question",
  "packages/sidecar/src/answer/index.ts :: deliverFreeTextAnswer :: port.sendText :: ":
    "automatic answer, vetoed unless the feed shows a parsed question",
  "packages/sidecar/src/api-error-retries.ts :: observeQuestionAnswers :: port.sendKeys :: ":
    "sidecar to connector forwarder",
  "packages/sidecar/src/api-error-retries.ts :: observeQuestionAnswers :: port.sendText :: ":
    "sidecar to connector forwarder",
  "packages/sidecar/src/api-error-retries.ts :: observeQuestionAnswers :: port.submitPrompt :: ":
    "sidecar to connector forwarder",
  "packages/sidecar/src/input/index.ts :: #deliverKeys :: this.#port.sendKeys :: ":
    "operator input under the session lease",
  "packages/sidecar/src/input/index.ts :: #deliverStop :: this.#port.sendKeys :: ":
    "operator Stop under the session lease, through a connector that checks the pane",
  "packages/sidecar/src/input/index.ts :: #deliverCancel :: this.#port.sendKeys :: ":
    "operator's Cancel under the session lease, in the agent's order, on the Up key only",
  "packages/sidecar/src/input/index.ts :: #deliverClearLine :: this.#port.sendKeys :: ":
    "operator's Clear line under the session lease, Ctrl+U only, through a connector that reads the line before each key",
  "packages/sidecar/src/input/index.ts :: #deliverKeys :: this.#port.sendText :: ":
    "operator input under the session lease",
  "packages/sidecar/src/input/index.ts :: #writeOccurrenceData :: this.#port.submitPrompt :: ":
    "operator input under the occurrence lease",
  "packages/sidecar/src/input/index.ts :: #writeOccurrenceData :: this.#port.sendKeys :: ":
    "operator input under the occurrence lease",
  "packages/sidecar/src/input/index.ts :: #writeOccurrenceData :: this.#port.sendText :: ":
    "operator input under the occurrence lease",
  "packages/sidecar/src/input/index.ts :: #pressEnterUnlessStarted :: this.#port.sendKeys :: ":
    "automatic first-prompt Enter, sessionless only",
  "packages/sidecar/src/input/index.ts :: #typeSessionInput :: this.#port.sendText :: ":
    "operator input under the session lease",
  "packages/sidecar/src/input/index.ts :: #deliverPrompt :: this.#port.submitPrompt :: ":
    "operator input under the session lease",
  // Test contract corrected because: CAI-6508 adds the operator's typing into a plain terminal, a writer
  // that calls the machine authority itself.
  "packages/sidecar/src/terminal-input.ts :: dispatch :: authority.dispatch :: pane.input":
    "operator input into a plain terminal, under the operator's grant and no lease",
  "packages/sidecar/src/input/remote-port.ts :: sendText :: this.#dispatch :: pane.input":
    "sidecar to connector forwarder",
  "packages/sidecar/src/input/remote-port.ts :: sendKeys :: this.#dispatch :: pane.keys":
    "sidecar to connector forwarder",
  "packages/sidecar/src/input/remote-port.ts :: submitPrompt :: this.#dispatch :: agent.prompt":
    "sidecar to connector forwarder",
  // Test contract corrected because: CAI-7733 adds the host's retry of a turn that ended on an API error.
  "packages/sidecar/src/input/remote-port.ts :: #submitRetry :: this.#dispatch :: agent.prompt":
    "sidecar to connector forwarder",
  // Test contract corrected because: CAI-7802 sends the handoff question through the same place.
  "packages/sidecar/src/input/remote-port.ts :: #submitStrict :: this.#dispatch :: agent.prompt":
    "sidecar to connector forwarder",
  "packages/sidecar/src/answer/remote-port.ts :: sendKeys :: this.#write :: pane.keys":
    "sidecar to connector forwarder",
  "packages/sidecar/src/answer/remote-port.ts :: sendText :: this.#write :: pane.input":
    "sidecar to connector forwarder",
  "packages/sidecar/src/answer/remote-port.ts :: submitPrompt :: this.#write :: agent.prompt":
    "sidecar to connector forwarder",
  "packages/connector/src/actions/executor.ts :: execute :: this.requestDaemon :: pane.send_text":
    "connector to daemon write",
  // Test contract corrected because: CAI-7400 adds key-based mid-turn prompt delivery; send_text
  // is guarded by promptWriteHooks and readDeliveryScreenBeforeTyping, and send_keys runs its own
  // pre-key occupant/menu/held-draft verification inside beforeWrite right before opening herdr.
  "packages/connector/src/actions/executor.ts :: writeAgentPromptWithKeys :: this.requestDaemon :: pane.send_text":
    "mid-turn prompt paste into the checked empty, unblocked input line of a proven delivery agent",
  "packages/connector/src/actions/executor.ts :: writeAgentPromptWithKeys :: this.requestDaemon :: pane.send_keys":
    "mid-turn delivery key into an unblocked agent whose input line holds only the pasted prompt right before sending",
  "packages/connector/src/actions/executor.ts :: writeAgentPrompt :: this.requestDaemon :: agent.prompt":
    "connector to daemon write",
  "packages/connector/src/actions/executor.ts :: executeSessionCommand :: this.requestDaemon :: agent.prompt":
    "operator session command into the named idle Claude with an empty input line",
  "packages/connector/src/actions/executor.ts :: executeModelSwitch :: this.requestDaemon :: agent.prompt":
    "/model into the named idle agent with an empty input line",
  "packages/connector/src/actions/model-switch-action.ts :: switchModel :: pane.write :: pane.send_keys":
    "a key into the model menu the last reading showed, on the checked terminal",
  "packages/connector/src/actions/model-switch-action.ts :: switchModel :: pane.write :: pane.send_text":
    "the menu's own letter or number, on the checked terminal",
  // Test contract corrected because: CAI-7701 adds the retry's write after an API error, checked inside
  // beforeWrite: same session and failed turn, idle, empty input line.
  "packages/connector/src/actions/executor.ts :: executeFailedTurnPrompt :: this.requestDaemon :: agent.prompt":
    "a retry's prompt into the checked idle agent that still stands at the named failed turn, over an empty input line",
  "packages/connector/src/actions/executor.ts :: executeKeys :: this.requestDaemon :: pane.send_keys":
    "connector to daemon write",
  "packages/connector/src/actions/executor.ts :: executeGuardedStop :: this.requestDaemon :: pane.send_keys":
    "one Escape into the checked session after a working screen with no dialog",
  "packages/connector/src/actions/executor.ts :: executeClearLine :: this.requestDaemon :: pane.send_keys":
    "operator's Clear line under the session lease, Ctrl+U only, through a connector that reads the line before each key",
  // Test contract corrected because: CAI-7274 adds Cancel, which takes the operator's own waiting messages back into the input line.
  "packages/connector/src/actions/executor.ts :: executeCancelWaiting :: this.requestDaemon :: pane.send_keys":
    "operator's Cancel under the session lease, one Up into an empty input line while only his own messages wait",
  "packages/connector/src/actions/executor.ts :: leaveHistory :: this.requestDaemon :: pane.send_keys":
    "one Down that leaves the typed history Up opens when nothing was waiting any more",
  "packages/connector/src/actions/executor.ts :: pasteClaudeImages :: this.requestDaemon :: pane.send_text":
    "connector to daemon write",
  "packages/connector/src/actions/executor.ts :: clearClaudeImageDraft :: this.requestDaemon :: pane.send_keys":
    "connector to daemon write",
  // Test contract corrected because: CAI-7068, CAI-7783, and CAI-7857 share askSwitchToExit to type /exit.
  "packages/connector/src/actions/executor.ts :: askSwitchToExit :: this.requestDaemon :: pane.send_text":
    "a saved switch (Codex, or agy on Windows) or ending a Gemini start that ran another model: /exit into the checked input box",
  "packages/connector/src/actions/executor.ts :: askSwitchToExit :: this.requestDaemon :: pane.send_keys":
    "a saved switch (Codex, or agy on Windows) or ending a Gemini start that ran another model: Enter only once the box is read holding exactly /exit",
  "packages/connector/src/actions/executor.ts :: pressCtrlCForExit :: this.requestDaemon :: pane.send_keys":
    "a saved switch's end on Windows: Ctrl+C into the checked idle Claude with an empty input line, so that it leaves",
  // Test contract corrected because: CAI-7062 answers Claude's question about background work, which holds its exit on Windows.
  "packages/connector/src/actions/executor.ts :: answerBackgroundWorkDialog :: this.requestDaemon :: pane.send_keys":
    "a saved switch's end on Windows: Enter only while the checked Claude lives and a screen just read has the first option marked",
  // Test contract corrected because: CAI-2506 adds the Enter agent.prompt presses again while
  // Claude Code's composer still holds an image prompt, inside the same admitted action.
  "packages/connector/src/actions/executor.ts :: enterIfStillHeld :: this.requestDaemon :: pane.send_keys":
    "connector to daemon write",
  // Test contract corrected because: CAI-2354 adds the permission switch, which writes its wrap-up
  // prompt, its exit command and Enter only after a read proves the input box empty, and declines a
  // blocked agent's question with one Escape; all under the session lease the operator holds.
  // Test contract corrected because: CAI-7069 drops whatever a person left on the shell's input line, so
  // that Enter runs only the resume's own line: the end of a paste, then Ctrl+C, after a read shows no child.
  "packages/connector/src/actions/executor.ts :: clearPaneLine :: this.requestDaemon :: pane.send_text":
    "the checked empty shell's input line dropped before a resume's first text, no Enter",
  "packages/connector/src/actions/executor.ts :: clearPaneLine :: this.requestDaemon :: pane.send_keys":
    "the checked empty shell's input line dropped before a resume's first text, no Enter",
  // Test contract corrected because: CAI-7932 confirms the POSIX shell has accepted a probe before resuming.
  "packages/connector/src/actions/executor.ts :: confirmPosixPromptClear :: this.requestDaemon :: pane.send_input":
    "nonce probe after the checked shell's interrupt, before the next resume command",
  "packages/connector/src/environment-probe.ts :: observe :: this.call :: pane.send_input":
    "environment probe into the throwaway workspace it created, never an agent's pane",
  "packages/connector/src/environment-probe.ts :: observeWindows :: this.call :: pane.send_input": "environment probe into the throwaway workspace it created, never an agent's pane",
  "packages/connector/src/actions/executor.ts :: verifyCodexPane :: this.requestDaemon :: pane.send_input":
    "nonce check into the new managed workspace's verified shell before the agent starts",
  "packages/connector/src/actions/executor.ts :: startPinnedClaude :: this.writeManagedStart :: pane.send_input":
    "pinned Claude launch into the attempt's verified empty shell",
  "packages/connector/src/actions/executor.ts :: resolvePaneExecutable :: this.requestDaemon :: pane.send_input":
    "executable lookup into the reserved launch shell",
  "packages/connector/src/actions/executor.ts :: checkCodexVersion :: this.requestDaemon :: pane.send_input":
    "Codex version read into the bound launch shell once it is idle",
  "packages/connector/src/actions/executor.ts :: checkCodexVersion :: this.requestDaemon :: pane.send_keys":
    "interrupt of a Codex version read still running at its deadline",
  "packages/connector/src/actions/executor.ts :: sendGitHubLaneSetup :: this.requestDaemon :: pane.send_input":
    "GitHub command setup in the verified launch shell",
  // Test contract corrected because: CAI-7638 adds a line that resets a terminal an ended agent left.
  "packages/connector/src/actions/executor.ts :: typeTerminalReset :: this.requestDaemon :: pane.send_text":
    "terminal reset typed into an idle Windows launch shell that an ended agent left",
  // Test contract corrected because: CAI-6525 adds the one approved command typed into a plain terminal.
  "packages/connector/src/actions/executor.ts :: sendTerminalRunLine :: this.requestDaemon :: pane.send_input":
    "approved command into a plain terminal, guarded right before the write by an idle-shell read and the terminal ID check",
  "packages/connector/src/actions/executor.ts :: submitMarkedLaunch :: this.writeManagedStart :: pane.send_input":
    "marked launch into the reserved and checked empty shell",
  // Test contract corrected because: CAI-7280 adds the saved switch, which sends its wrap-up prompt only
  // after a read proves the input box empty, and declines each question with one Escape.
  "packages/sidecar/src/restart/saved-switch.ts :: sendWrapUp :: deps.port.promptWrapUp :: ":
    "operator's permission switch under the session lease, typed only at an empty input box",
  "packages/sidecar/src/restart/saved-switch.ts :: declineQuestion :: deps.port.escapeQuestion :: ":
    "operator's permission switch under the session lease, one Escape per question",
  "packages/sidecar/src/restart/remote-port.ts :: escapeQuestion :: this.#write :: pane.keys":
    "sidecar to connector forwarder",
  "packages/sidecar/src/restart/remote-port.ts :: promptWrapUp :: this.#write :: agent.prompt":
    "sidecar to connector forwarder",
};

function productionSources(root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(REPOSITORY_ROOT, root), { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      files.push(join(entry.parentPath, entry.name));
    }
  }
  return files.sort();
}

function enclosingName(node: ts.Node): string {
  for (let current: ts.Node | undefined = node.parent; current !== undefined; current = current.parent) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name !== undefined) {
      return current.name.getText();
    }
    if (ts.isVariableDeclaration(current) && (ts.isArrowFunction(current.initializer ?? current) || ts.isFunctionExpression(current.initializer ?? current))) {
      return current.name.getText();
    }
  }
  return "<module>";
}

function stringArguments(call: ts.CallExpression): string[] {
  return call.arguments.filter(ts.isStringLiteral).map((literal) => literal.text);
}

function siteKey(file: string, call: ts.CallExpression, literal: string): string {
  return `${relative(REPOSITORY_ROOT, file).split(sep).join("/")} :: ${enclosingName(call)} :: ${call.expression.getText()} :: ${literal}`;
}

/** Each write site, counted, so two identical calls in one function cannot hide behind one key. */
function census(files: readonly string[]): Map<string, number> {
  const sites = new Map<string, number>();
  const count = (key: string): void => {
    sites.set(key, (sites.get(key) ?? 0) + 1);
  };
  for (const file of files) {
    const sourceFile = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.getText();
        const receiver = node.expression.expression.getText();
        const literals = stringArguments(node);
        if (PORT_WRITE_METHODS.has(method) && /(?:^|\.)#?port$/u.test(receiver)) {
          count(siteKey(file, node, ""));
        }
        const action = literals.find((literal) => UPLINK_WRITE_ACTIONS.has(literal));
        const daemonMethod = literals.find((literal) => DAEMON_WRITE_METHODS.has(literal));
        const authorityWrite = method === "dispatch" && /(?:^|\.)#?(?:machineA|a)uthority$/u.test(receiver);
        if ((method === "#dispatch" || method === "#write" || authorityWrite) && action !== undefined) {
          count(siteKey(file, node, action));
        } else if (daemonMethod !== undefined) {
          // A daemon write method named in any other call counts, whatever the receiver is called.
          count(siteKey(file, node, daemonMethod));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return sites;
}

function expectedCensus(): Map<string, number> {
  return new Map(Object.keys(EXPECTED_SITES).map((key) => [key, 1]));
}

const sources = SOURCE_ROOTS.flatMap(productionSources);

void test("every production write into a pane is one of the inventoried sites, each exactly once", () => {
  const actual = census(sources);
  assert.deepEqual(
    [...actual.entries()].sort(),
    [...expectedCensus().entries()].sort(),
  );
});

void test("the census fails on an empty walk, a missing site and an extra site", () => {
  const actual = census(sources);
  const expected = expectedCensus();
  assert.equal(isDeepStrictEqual(census([]), expected), false, "an empty walk");
  const missing = new Map(actual);
  missing.delete([...missing.keys()][0] ?? "");
  assert.equal(isDeepStrictEqual(missing, expected), false, "one site missing");
  const extra = new Map(actual).set("packages/sidecar/src/new-writer.ts :: write :: port.sendKeys :: ", 1);
  assert.equal(isDeepStrictEqual(extra, expected), false, "one site extra");
  assert.equal(isDeepStrictEqual(actual, expected), true, "the real walk");
});
