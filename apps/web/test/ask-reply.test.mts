import assert from "node:assert/strict";
import test, { before } from "node:test";
import { Children, isValidElement, type FormEvent, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { APPROVE_REVIEW_ROUND, DECLINE_REVIEW_ROUND, type DirectorSnapshot, type OperatorAsk } from "@cairn/contract";
import type { AskReply, DirectorRow } from "../src/app/pages/OperatorAsksPage.tsx";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let renderReply: typeof AskReply;
let renderDirector: typeof DirectorRow;
before(async () => {
  const [page] = await loadWebSsrModules(["/src/app/pages/OperatorAsksPage.tsx"]);
  ({ AskReply: renderReply, DirectorRow: renderDirector } = page as { AskReply: typeof AskReply; DirectorRow: typeof DirectorRow });
});

function draft(reply = "", reviewRound?: OperatorAsk["reviewRound"]) {
  const submissions: Array<{ reply: string; option?: string | undefined }> = [];
  const options = reviewRound === undefined ? ["Proceed", "Hold"] : [APPROVE_REVIEW_ROUND, DECLINE_REVIEW_ROUND];
  let updatedAt = "2026-11-24T20:50:00.000Z";
  let selectedOption: Parameters<typeof AskReply>[0]["selectedOption"];
  function render() {
    const form = renderReply({
      ask: { options, updatedAt, reviewRound }, reply, setReply: () => undefined, disabled: false,
      selectedOption, setSelectedOption: value => { selectedOption = value; },
      submit: (reply, option) => { submissions.push({ reply, option }); },
    }) as ReactElement<{
      onSubmit: (event: Pick<FormEvent, "preventDefault">) => void;
      children: [
        ReactElement<{ children: ReactElement<{ onClick: () => void; "aria-pressed": boolean }>[] }>,
        ReactElement,
        ReactElement<{ disabled: boolean }>,
      ];
    }>;
    const [choices, , send] = form.props.children;
    return { form, choices: choices.props.children, send: send.props };
  }
  return {
    get answers() { return submissions.map(({ reply }) => reply); },
    submissions,
    updateAsk: () => { updatedAt = "2026-11-24T20:55:00.000Z"; },
    select: (index: number) => { render().choices[index]!.props.onClick(); },
    pressed: (index: number) => render().choices[index]!.props["aria-pressed"],
    disabled: () => render().send.disabled,
    send: () => { render().form.props.onSubmit({ preventDefault: () => undefined }); },
  };
}

void test("sends a selected option on Send", () => {
  const answer = draft();
  answer.select(0);
  assert.deepEqual(answer.answers, []);
  assert.equal(answer.pressed(0), true);
  assert.equal(answer.disabled(), false);
  answer.send();
  assert.deepEqual(answer.answers, ["Proceed"]);
});

void test("a review click sends the option and identical free text sends only the reply", () => {
  const answer = draft(APPROVE_REVIEW_ROUND, { repository: "example/repo", pr: 17, round: 4, checkpoint: 1234 });
  answer.send();
  answer.select(0);
  assert.deepEqual(answer.submissions, [
    { reply: APPROVE_REVIEW_ROUND, option: undefined },
    { reply: APPROVE_REVIEW_ROUND, option: APPROVE_REVIEW_ROUND },
  ]);
});

void test("sends only the note after clearing the option", () => {
  const answer = draft("  After lunch  ");
  answer.select(0);
  answer.select(0);
  assert.equal(answer.pressed(0), false);
  assert.equal(answer.disabled(), false);
  answer.send();
  assert.deepEqual(answer.answers, ["After lunch"]);
});

void test("sends the option and note as one answer", () => {
  const answer = draft("  After lunch  ");
  answer.select(0);
  answer.send();
  assert.deepEqual(answer.answers, ["Proceed: After lunch"]);
});

void test("sends the most recently selected option", () => {
  const answer = draft();
  answer.select(0);
  answer.select(1);
  assert.equal(answer.pressed(0), false);
  assert.equal(answer.pressed(1), true);
  answer.send();
  assert.deepEqual(answer.answers, ["Hold"]);
});

void test("disables Send when the draft has neither option nor note", () => {
  const answer = draft("  ");
  assert.equal(answer.disabled(), true);
  answer.select(0);
  assert.equal(answer.disabled(), false);
  answer.select(0);
  assert.equal(answer.disabled(), true);
  answer.send();
  assert.deepEqual(answer.answers, []);
});

void test("clears the selected option and keeps the note when an open ask changes", () => {
  const answer = draft("After lunch");
  answer.select(0);
  assert.equal(answer.pressed(0), true);

  answer.updateAsk();
  assert.equal(answer.pressed(0), false);
  answer.send();
  assert.deepEqual(answer.answers, ["After lunch"]);
});

void test("offers the one matching director launch and submits its displayed occurrence", () => {
  const candidate = { ref: { kind: "cairn" as const, node: "m5", value: "new" },
    name: "cairn-director", paneId: "wZ1:p1", occurrenceId: "new-launch" };
  const snapshot: DirectorSnapshot = { kind: "director", state: "Gone", canSet: true,
    designation: { ref: { ...candidate.ref, value: "old" }, label: candidate.name, updatedAt: "old-revision" },
    candidates: [candidate, { ...candidate, ref: { ...candidate.ref, node: "m1" } }] };
  const sent: unknown[] = [];
  const render = (director: DirectorSnapshot, changing = false) => renderDirector({
    director, changingFrom: changing ? director.designation?.updatedAt ?? null : undefined, change: () => undefined, submit: operation => sent.push(operation), pending: false,
  });
  const row = render(snapshot);
  const markup = renderToStaticMarkup(row);
  assert.match(markup, /cairn-director.*m5.*Gone/);
  assert.match(markup, /Use cairn-director.*wZ1:p1.*new session/);
  function clickReplacement(node: ReactNode): void {
    if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return;
    if (typeof node.props.children === "string" && node.props.children.startsWith("Use ")) node.props.onClick?.();
    else Children.forEach(node.props.children, clickReplacement);
  }
  clickReplacement(row);
  assert.deepEqual(sent, [{ action: "set-director", ref: candidate.ref, occurrenceId: "new-launch", expected: "old-revision" }]);
  assert.doesNotMatch(renderToStaticMarkup(render({ ...snapshot, state: "Machine unavailable" })), /new session/);
  const unavailable = renderToStaticMarkup(render({ ...snapshot, state: "Pane unavailable" }));
  assert.match(unavailable, /cairn-director.*m5.*Pane unavailable/);
  assert.doesNotMatch(unavailable, /Live|new session/);
  assert.match(renderToStaticMarkup(render({ ...snapshot, state: "Not set", designation: null })), /wZ1:p1/);
  assert.match(renderToStaticMarkup(render({ ...snapshot, canSet: false })), /Operator sign-in \(Access\) required to set the director/);
});

void test("a new designation closes the picker for the superseded revision", () => {
  const ref = { kind: "cairn" as const, node: "m5", value: "current" };
  const director: DirectorSnapshot = { kind: "director", state: "Live", canSet: true,
    designation: { ref, label: "Director", updatedAt: "old-revision" },
    candidates: [{ ref, name: "Candidate", paneId: "pane", occurrenceId: "launch" }] };
  const render = (snapshot: DirectorSnapshot, changingFrom: string) => renderToStaticMarkup(renderDirector({
    director: snapshot, changingFrom, change: () => undefined, submit: () => undefined, pending: false,
  }));
  assert.match(render(director, "old-revision"), /Choose director/);
  const refreshed = { ...director, designation: { ref, label: "New director", updatedAt: "new-revision" } };
  const updated = render(refreshed, "old-revision");
  assert.match(updated, /New director/);
  assert.doesNotMatch(updated, /Choose director/);
  assert.match(render(refreshed, "new-revision"), /Choose director/);
});
