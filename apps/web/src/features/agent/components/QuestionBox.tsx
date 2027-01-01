import { createPortal } from "react-dom";
import { useEffect, useState, type FormEvent } from "react";

import type { AnswerRecord } from "../../answer/index.ts";
import { NOT_SENT_NOTICE } from "../../keyboard/index.ts";
import type { LeaseState } from "../../lease/index.ts";
import type { FeedState } from "../../../shared/fleet/model.js";
import { Button, Textarea } from "../../../shared/ui/index.ts";
import { answerComposerState, type AgentQuestion } from "../surfaceState.js";

export interface AnswerFormInput {
  readonly question: AgentQuestion;
  readonly feedState: FeedState;
  readonly leaseOwner: string | null;
  readonly leaseState?: LeaseState | undefined;
  readonly currentUser: string;
  readonly takeoverAvailable?: boolean | undefined;
  readonly answerRecord?: AnswerRecord | undefined;
  readonly onSubmit?: ((questionId: string, answer: string, freeText?: boolean, open?: boolean) => string | null | void) | undefined;
  readonly initialAnswer?: string | undefined;
}

export interface AnswerForm {
  readonly answer: string;
  readonly setAnswer: (answer: string) => void;
  /** Why the answer cannot go, or what happened to the last one; null when there is nothing to say. */
  readonly notice: string | null;
  readonly noticeDetail: string | undefined;
  readonly disabled: boolean;
  readonly canSubmit: boolean;
  readonly handleSubmit: (submitEvent: FormEvent<HTMLFormElement>) => void;
}

/** The answer's text and send state, shared by every question box. */
export function useAnswerForm({
  question,
  feedState,
  leaseOwner,
  leaseState,
  currentUser,
  takeoverAvailable,
  answerRecord,
  onSubmit,
  initialAnswer = "",
}: AnswerFormInput): AnswerForm {
  const [answer, setAnswer] = useState(initialAnswer);
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null);
  const [notSent, setNotSent] = useState(false);
  useEffect(() => {
    if (
      pendingRequestId !== null
      && answerRecord?.requestId === pendingRequestId
      && answerRecord.status === "accepted"
    ) {
      setAnswer("");
    }
    if (
      pendingRequestId !== null
      && answerRecord?.requestId === pendingRequestId
      && answerRecord.status !== "sent"
    ) {
      setPendingRequestId(null);
    }
  }, [answerRecord, pendingRequestId]);
  const composerState = answerComposerState({
    feed: feedState,
    leaseOwner,
    currentUser,
    leaseState,
    takeoverAvailable,
    answerRecord,
    pendingRequestId,
    questionId: question.id,
  });
  const disabled = composerState.disabled;

  const handleSubmit = (submitEvent: FormEvent<HTMLFormElement>): void => {
    submitEvent.preventDefault();
    const trimmedAnswer = question.needsOpen === true ? "Open" : answer.trim();
    if (disabled || trimmedAnswer.length === 0) {
      return;
    }
    // With a text field, the sidecar still picks an option the answer names exactly.
    const requestId = question.needsOpen === true ? onSubmit?.(question.id, trimmedAnswer, false, true)
      : question.acceptsText === true
      ? onSubmit?.(question.id, trimmedAnswer, true)
      : onSubmit?.(question.id, trimmedAnswer);
    setNotSent(requestId === null);
    if (requestId !== undefined && requestId !== null) {
      setPendingRequestId(requestId);
    }
  };

  return {
    answer,
    setAnswer,
    notice: composerState.notice ?? (notSent ? NOT_SENT_NOTICE : null),
    noticeDetail: composerState.detail,
    disabled,
    canSubmit: !disabled && (question.needsOpen === true || answer.trim().length > 0),
    handleSubmit,
  };
}

/** The browser never sees the question's choices, so a choice is typed as the terminal shows it. */
function questionBoxPlaceholder(question: Pick<AgentQuestion, "acceptsText">): string {
  return question.acceptsText === true ? "Type an answer" : "Type a choice from the terminal";
}

/** An answer field, or an Open action while the question's text is off screen. */
export function QuestionBox({
  question,
  form,
  wide = false,
  noticeTarget,
  preserveSelection = false,
  hideConnectionNotice = false,
}: {
  readonly question: AgentQuestion;
  readonly form: AnswerForm;
  /** The inner screen and desktop draw the box inside the page's padding, so it has no inset of its own. */
  readonly wide?: boolean | undefined;
  readonly noticeTarget: HTMLElement | null;
  readonly preserveSelection?: boolean | undefined;
  readonly hideConnectionNotice?: boolean | undefined;
}): React.JSX.Element {
  const notice = form.notice === null || (hideConnectionNotice && form.notice === "answer unavailable") ? null : (
    <span className="text-step--1 text-caution" data-outcome="" role="status" title={form.noticeDetail === undefined ? form.notice : `${form.notice}: ${form.noticeDetail}`}>{form.notice}</span>
  );
  return (
    <section
      aria-label="Question"
      className={`${wide ? "" : "mx-3 "}grid gap-3 border border-l-4 border-needs-human bg-surface p-4`}
      data-question-box=""
    >
      <span className="font-mono text-step--1 font-semibold text-needs-human" data-agent-assignment="question">question</span>
      <form className="grid gap-3" onSubmit={form.handleSubmit}>
        {question.needsOpen === true ? <p>Codex has a queued question</p> : (
          <>
            <label className="sr-only" htmlFor={`answer-${question.id}`}>
              Answer question
            </label>
            {/* cn's tailwind-merge drops the shared Textarea's min-h-16, so the box starts one 44 px row tall. */}
            <Textarea
              className="min-h-11 pointer-coarse:min-h-[44px] resize-none rounded-none border-border-strong bg-bg px-3 py-2 text-step-0 text-ink shadow-none"
              data-walk="agent-answer-composer"
              disabled={form.disabled && !preserveSelection}
              readOnly={form.disabled && preserveSelection}
              id={`answer-${question.id}`}
              onChange={(changeEvent) => form.setAnswer(changeEvent.currentTarget.value)}
              placeholder={questionBoxPlaceholder(question)}
              rows={1}
              value={form.answer}
            />
          </>
        )}
        <div className="flex items-center justify-end gap-3">
          {noticeTarget === null ? null : createPortal(notice, noticeTarget)}
          <Button className="min-h-11 px-5 text-step-0 disabled:pointer-events-auto disabled:cursor-not-allowed" data-walk="agent-answer-send" disabled={!form.canSubmit} type="submit">
            {question.needsOpen === true ? "Open" : "Answer"}
          </Button>
        </div>
      </form>
    </section>
  );
}
