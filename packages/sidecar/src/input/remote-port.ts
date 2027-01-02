import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { posix, win32 } from "node:path";
import {
  CANCEL_CALL_DEADLINE_MILLISECONDS,
  ATTACHMENT_PROMPT_DEADLINE_MILLISECONDS,
  type EncodedPromptAttachment,
  type InputLineRows,
  type ErrorMessage,
  isSlashPrompt,
  MODEL_SWITCH_DEADLINE_MILLISECONDS,
  MODEL_SWITCH_NOTICES,
  modelSwitchTarget,
} from "@cairn/contract";
import {
  PROMPT_DELIVERY_DEADLINE_MILLISECONDS,
  type ConnectorActionRequestFrame,
  type PromptDeliveryWay,
  type UplinkActionName,
  type UplinkRefusalCode,
  type PromptActionResult,
} from "@cairn/contract/fleet";
import {
  Deadline,
  monotonicNowMs,
  type MonotonicClock,
} from "@cairn/herdr-client";
import { withCurrentFenceReadiness } from "../connector-uplink/fence-readiness.ts";
import type {
  AuthorityCaller,
  AuthorityOutcome,
  ControlReadiness,
  MachineAuthorityRegistry,
} from "../connector-uplink/machine-authority.ts";
import type {
  DaemonInputPort,
  InputAdmissionValidator, CancelReceipt,
  InputAdmissionVerdict,
  InputTimer,
} from "./index.ts";
import { STOP_REFUSAL_NOTICES, admissionErrorCode } from "./index.ts";
import { DELIVERY_NOT_PROVEN_TEXT, DELIVERY_SETTING_CHANGED_TEXT,
  ATTACHMENT_DELIVERY_UNCONFIRMED_TEXT,
  ATTACHMENT_PASTE_FAILED_TEXT,
  ATTACHMENT_REFUSED_TEXT,
  ATTACHMENT_WRITE_FAILED_TEXT,
  MENU_OPEN_TEXT,
  NO_ATTACHMENT_SUPPORT_TEXT,
  NO_CLAUDE_COMPOSER_TEXT,
  NO_COMPOSER_TEXT,
  PANE_UNREAD_TEXT,
  PROMPT_HELD_TEXT,
  PromptAttachmentRefusal,
} from "./prompt-attachment-refusal.ts";

type InputActionName = Extract<UplinkActionName, "pane.input" | "agent.prompt" | "pane.keys">;
type InputActionPayload<TAction extends InputActionName> = Extract<
  ConnectorActionRequestFrame,
  Readonly<{ action: TAction }>
>["payload"];
type InputAdmissionRefusal = Exclude<InputAdmissionVerdict, { readonly kind: "ok" }>;
type AttachmentCall = Readonly<{ deadlineMs: number; confirmed: (result: unknown) => boolean; imageAnswer: boolean }>;
type InputAuthority = Pick<MachineAuthorityRegistry, "dispatch"> & Partial<
  Pick<MachineAuthorityRegistry, "controlReadiness" | "waitForCurrentFenceAcknowledgement" | "promptNotDispatched">
>;

export type InputCapabilitiesFor = (
  nodeId: string,
) => readonly UplinkActionName[] | undefined;

export type InputConnectionFor = (nodeId: string) => boolean;

export type RemoteInputPortOptions = Readonly<{
  authority: InputAuthority;
  capabilitiesFor: InputCapabilitiesFor;
  /** Whether the machine's current connector hello offered prompt images; absent means none do. */
  promptAttachmentsFor?: (nodeId: string) => boolean;
  guardedStopFor?: (nodeId: string) => boolean;
  clearLineFor?: (nodeId: string) => boolean;
  strictInputLineFor?: (nodeId: string) => boolean;
  requireIdleComposerFor?: (nodeId: string) => boolean;
  sessionCommandsFor?: (nodeId: string) => boolean;
  isConnectedFor?: InputConnectionFor;
  /** The connector leg's current transit allowance, which the dispatcher takes out of every budget. */
  transitAllowanceFor?: (nodeId: string) => number | undefined;
  callDeadlineMs: number;
  onWrite?: (admission: InputAdmissionValidator, keys: readonly string[] | undefined, at: number) => void;
  clock?: MonotonicClock;
  timer?: InputTimer;
}>;

const INPUT_LINE_HAS_TEXT = "Input line has text";

class RemoteInputPortError extends Error {
  public readonly routerCode: ErrorMessage["code"];
  public readonly admissionVerdict: InputAdmissionRefusal | undefined;
  /** True when the machine proved the action never reached the pane. */
  public readonly nothingTyped: boolean;
  public readonly composerBusy: boolean;
  /** The connector's own code for a refusal it sent back. */
  public refusal?: string;
  /** The rows in the input line on a refusal. */
  public inputLine?: InputLineRows;

  public constructor(
    message: string,
    routerCode: ErrorMessage["code"],
    admissionVerdict?: InputAdmissionRefusal,
    nothingTyped = false,
    composerBusy = false,
  ) {
    super(message);
    this.name = "RemoteInputPortError";
    this.routerCode = routerCode;
    this.admissionVerdict = admissionVerdict;
    this.nothingTyped = nothingTyped;
    this.composerBusy = composerBusy;
  }
}

/** A Cancel presses once per row, so it has a longer limit of its own. */
const ownDeadlineMs = (admission: InputAdmissionValidator, callDeadlineMs: number): number =>
  admission.cancelSendIds === undefined ? callDeadlineMs : CANCEL_CALL_DEADLINE_MILLISECONDS;

/** The page shows these words, never the transport's. */
function cancelFailure(outcome: "refused" | "unknown" | "unsupported", reasonText: string, admission: InputAdmissionValidator): RemoteInputPortError {
  if (outcome === "unknown") return new RemoteInputPortError("Cancel unconfirmed", "delivery-unconfirmed");
  return new RemoteInputPortError("Not sent", routerCodeForRefusal(reasonText), admissionVerdictForRefusal(admission, reasonText), true);
}

/** How long one input write may take: the call deadline, and the leg's allowance that the dispatcher takes out again. */
export function inputCallDeadlineMs(callDeadlineMs: number, transitAllowanceMs: number | undefined): number {
  return callDeadlineMs + (transitAllowanceMs ?? 0);
}

export class RemoteInputPort implements DaemonInputPort {
  readonly #guardedStopFor: (nodeId: string) => boolean;
  readonly #clearLineFor: (nodeId: string) => boolean;
  readonly #requireIdleComposerFor: (nodeId: string) => boolean;
  readonly #strictInputLineFor: (nodeId: string) => boolean;
  readonly #authority: InputAuthority;
  readonly #capabilitiesFor: InputCapabilitiesFor;
  readonly #sessionCommandsFor: (nodeId: string) => boolean;
  readonly #promptAttachmentsFor: (nodeId: string) => boolean;
  readonly #isConnectedFor: InputConnectionFor | undefined;
  readonly #transitAllowanceFor: (nodeId: string) => number | undefined;
  readonly #callDeadlineMs: number;
  readonly #clock: MonotonicClock;
  readonly #timer: InputTimer;
  readonly #onWrite: NonNullable<RemoteInputPortOptions["onWrite"]>;

  public constructor(options: RemoteInputPortOptions) {
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive integer");
    }
    this.#authority = options.authority;
    this.#onWrite = options.onWrite ?? (() => undefined);
    this.#capabilitiesFor = options.capabilitiesFor;
    this.#sessionCommandsFor = options.sessionCommandsFor ?? (() => false);
    this.#promptAttachmentsFor = options.promptAttachmentsFor ?? (() => false);
    this.#guardedStopFor = options.guardedStopFor ?? (() => false);
    this.#clearLineFor = options.clearLineFor ?? (() => false);
    this.#requireIdleComposerFor = options.requireIdleComposerFor ?? (() => false);
    this.#strictInputLineFor = options.strictInputLineFor ?? (() => false);
    this.#isConnectedFor = options.isConnectedFor;
    this.#transitAllowanceFor = options.transitAllowanceFor ?? (() => undefined);
    this.#callDeadlineMs = options.callDeadlineMs;
    this.#clock = options.clock ?? monotonicNowMs;
    this.#timer = options.timer ?? ((callback, delayMs) => {
      const timeoutHandle = setTimeout(callback, delayMs);
      return () => clearTimeout(timeoutHandle);
    });
  }

  public async sendText(
    nodeId: string,
    paneId: string,
    text: string,
    admission: InputAdmissionValidator,
  ): Promise<void> {
    await this.#dispatch(nodeId, paneId, "pane.input", { paneId, text }, admission);
  }

  public async sendKeys(
    nodeId: string,
    paneId: string,
    keys: readonly string[],
    admission: InputAdmissionValidator,
  ): Promise<void | string | InputLineRows | CancelReceipt> {
    const { sessionId } = admission.inputAdmission;
    const payload = { paneId, keys: [...keys],
      ...(admission.guardedStop ? { stopSessionId: sessionId } : {}),
      ...(admission.clearLineRows === undefined ? {} : {
        clearLine: { sessionId, rows: admission.clearLineRows }, expectedTerminalId: admission.expectedTerminalId,
      }),
      ...(admission.cancelSendIds === undefined ? {} : {
        cancelWaiting: { sessionId, sendIds: admission.cancelSendIds }, expectedTerminalId: admission.expectedTerminalId,
      }) };
    const result = await this.#dispatch(nodeId, paneId, "pane.keys", payload, admission);
    if (admission.cancelSendIds !== undefined) {
      const { cancel, inputLine } = (result ?? {}) as Partial<CancelReceipt>;
      return cancel === undefined || inputLine === undefined ? undefined : { cancel, inputLine };
    }
    if (admission.clearLineRows !== undefined) return (result as { inputLine?: InputLineRows } | undefined)?.inputLine;
    return admission.guardedStop && typeof result === "object" && result !== null && "stopNotice" in result
      && typeof result.stopNotice === "string" ? result.stopNotice : undefined;
  }

  public async submitPrompt(
    nodeId: string,
    paneId: string,
    prompt: string,
    admission: InputAdmissionValidator,
    onLateAccepted?: () => void,
    attachments?: readonly EncodedPromptAttachment[],
    options?: Readonly<{
      composerGuard?: boolean; requestId?: string; requireImageSubmission?: boolean; requireSubmissionProof?: boolean; delivery?: PromptDeliveryWay;
      respectDraft?: boolean;
      /** Type only over an idle, empty Claude composer; `onMark` gets where its transcript ended. */
      requireIdleEmpty?: StrictSend;
      requireIdleComposer?: true;
      requireFailedTurn?: Readonly<{ sessionId: string; turnId: string }>;
    }>,
  ): Promise<void> {
    const checked = this.#submitChecked(nodeId, paneId, prompt, admission, onLateAccepted, options, attachments);
    if (checked !== undefined) return checked;
    const idleEmpty = options?.requireIdleEmpty;
    const requireImageSubmission = attachments !== undefined && options?.requireImageSubmission === true;
    // An older connector would drop the field and type over whatever the box holds.
    if (idleEmpty !== undefined && !this.#capabilitiesFor(nodeId)?.includes("agent.command.proof")) {
      throw new PromptAttachmentRefusal(`Prompt not typed: update ${PRODUCT_NAME} on that machine`, "operator-session-required");
    }
    if (attachments !== undefined && !this.#promptAttachmentsFor(nodeId)) {
      throw new PromptAttachmentRefusal(NO_ATTACHMENT_SUPPORT_TEXT, "validation-failed");
    }
    const writesEveryImage = (result: unknown): boolean => (
      attachments === undefined || confirmsEveryImage(result, attachments.length)
    );
    const confirmationMissing = (result: unknown) => requireImageSubmission && submissionOf(result) !== "confirmed";
    const submitsEveryImage = (result: unknown): boolean => writesEveryImage(result) && unsubmittedText(result) === undefined
      && !confirmationMissing(result);
    const verify = (options?.delivery !== "queue" && (requireImageSubmission || options?.requireSubmissionProof === true))
      || verifiesTextPrompt(attachments, options?.composerGuard, prompt);
    const deliveryDeadlineMs = options?.delivery === undefined ? undefined : PROMPT_DELIVERY_DEADLINE_MILLISECONDS;
    let result: unknown;
    try {
      result = await this.#dispatch(
        nodeId,
        paneId,
        "agent.prompt",
        {
          paneId,
          text: prompt,
          ...expectedPromptAgent(admission),
          ...(typeof admission.inputAdmission.origin === "object" ? {
            firstClaudeBrief: { sessionId: admission.inputAdmission.sessionId, terminalId: admission.inputAdmission.origin.firstClaudeTerminalId },
          } : {}),
          ...(attachments === undefined ? {} : { attachments: [...attachments] }),
          ...(options?.composerGuard === true ? { composerGuard: true as const } : {}),
          ...(idleEmpty === undefined ? {} : { requireIdleEmpty: { claudeSessionId: idleEmpty.claudeSessionId } }),
          ...(verify ? { verifySubmission: true as const } : {}),
          ...(options?.delivery === undefined ? {} : { delivery: options.delivery }),
          ...(options?.respectDraft === true ? { requireEmptyInputLine: true as const }
            : this.#inputLineCheck(nodeId, admission, options?.delivery !== undefined)),
        },
        admission,
        onLateAccepted,
        attachments === undefined
          ? undefined
          : {
              deadlineMs: Math.max(ATTACHMENT_PROMPT_DEADLINE_MILLISECONDS, deliveryDeadlineMs ?? 0),
              confirmed: submitsEveryImage,
              imageAnswer: requireImageSubmission,
            },
        options?.requestId,
        deliveryDeadlineMs,
      );
    } catch (failure: unknown) {
      throw attachmentFailure(failure, attachments !== undefined);
    }
    if (!writesEveryImage(result)) {
      throw new PromptAttachmentRefusal(ATTACHMENT_DELIVERY_UNCONFIRMED_TEXT, "delivery-unconfirmed");
    }
    readTranscriptMark(result, idleEmpty?.onMark);
    const unsubmitted = unsubmittedText(result, attachments !== undefined)
      ?? (confirmationMissing(result) ? ATTACHMENT_DELIVERY_UNCONFIRMED_TEXT : undefined);
    if (unsubmitted !== undefined) {
      throw new PromptAttachmentRefusal(unsubmitted, unsubmittedRouterCode(result));
    }
  }

  public clearLineOffered(nodeId: string): boolean {
    return this.#clearLineFor(nodeId);
  }

  /** Operator prompts check the line when delivery or Clear line is available. */
  #inputLineCheck(nodeId: string, admission: InputAdmissionValidator, hasDelivery = false): { inputLineCheck?: true } {
    return admission.inputAdmission.origin === "operator" && (hasDelivery || this.#clearLineFor(nodeId))
      ? { inputLineCheck: true }
      : {};
  }

  #submitChecked(nodeId: string, paneId: string, text: string, admission: InputAdmissionValidator, onLateAccepted: (() => void) | undefined,
    options: Parameters<DaemonInputPort["submitPrompt"]>[6], attachments: readonly EncodedPromptAttachment[] | undefined): Promise<void> | undefined {
    if (options?.requireIdleComposer === true) {
      if (attachments !== undefined) throw new PromptAttachmentRefusal("Idle composer checks require a plain prompt", "validation-failed");
      return this.#submitPlain(nodeId, paneId, { paneId, text, requireIdleComposer: true, ...expectedPromptAgent(admission) },
        admission, onLateAccepted, options.requestId);
    }
    if (options?.requireFailedTurn !== undefined) {
      return this.#submitPlain(nodeId, paneId, { paneId, text, requireFailedTurn: options.requireFailedTurn },
        admission, onLateAccepted, options.requestId);
    }
    const idleEmpty = options?.requireIdleEmpty;
    if (idleEmpty === undefined || !isStrict(idleEmpty)) return undefined;
    return this.#submitStrict(nodeId, paneId, text, admission, idleEmpty, options?.requestId);
  }

  async #submitPlain(nodeId: string, paneId: string, payload: InputActionPayload<"agent.prompt">, admission: InputAdmissionValidator,
    onLateAccepted: (() => void) | undefined, requestId: string | undefined): Promise<void> {
    await this.#dispatch(nodeId, paneId, "agent.prompt", payload, admission, onLateAccepted, undefined, requestId);
  }

  /** A session command, a guarded /compact or the handoff question: one write under the strict guard. */
  async #submitStrict(nodeId: string, paneId: string, text: string, admission: InputAdmissionValidator,
    { onMark, ...requireIdleEmpty }: StrictSend, requestId: string | undefined): Promise<void> {
    const receipt = await this.#dispatch(nodeId, paneId, "agent.prompt", {
      paneId, text, ...expectedPromptAgent(admission), requireIdleEmpty,
      ...this.#inputLineCheck(nodeId, admission),
    }, admission, undefined, undefined, requestId,
    modelSwitchTarget(text) === undefined ? undefined : MODEL_SWITCH_DEADLINE_MILLISECONDS) as PromptActionResult | undefined;
    if (typeof receipt?.transcriptMark === "number") onMark?.(receipt.transcriptMark);
    if (receipt?.sessionCommand === "delivered" || (requireIdleEmpty.handoffAsk === true && receipt !== undefined)) return;
    const notice = Object.entries(MODEL_SWITCH_NOTICES).find(([receipted]) => receipted === receipt?.sessionCommand)?.[1];
    if (notice !== undefined) throw new RemoteInputPortError(notice, "validation-failed");
    if (receipt?.sessionCommand === "menu-open") {
      throw new RemoteInputPortError("An approval or question may have received the command", "session-command-menu-open");
    }
    throw new RemoteInputPortError("Command delivery unknown", "delivery-unconfirmed");
  }

  /**
   * Resolves with the reply result so the caller can inspect the machine's reported action. An
   * attachment call returns results unjudged: after submission, only the caller can classify them.
   */
  async #dispatch<TAction extends InputActionName>(
    nodeId: string,
    paneId: string,
    action: TAction,
    payload: InputActionPayload<TAction>,
    admission: InputAdmissionValidator,
    onLateAccepted?: () => void,
    attachmentCall?: AttachmentCall,
    correlationId?: string,
    callDeadlineMs?: number,
  ): Promise<unknown> {
    // The dispatcher takes the leg's allowance out of the budget, so adding it here leaves the
    // connector the whole call deadline to confirm delivery however far the allowance has grown.
    const deadlineMs = inputCallDeadlineMs(callDeadlineMs ?? attachmentCall?.deadlineMs ?? ownDeadlineMs(admission, this.#callDeadlineMs), this.#transitAllowanceFor(nodeId));
    const deadline = Deadline.after(deadlineMs, this.#clock);
    const startedAt = this.#clock();
    let at = Date.now();
    const admitted: InputAdmissionValidator = { ...admission, onWriteSent: () => {
      at = Date.now();
      admission.onWriteSent?.();
    } };
    const keys = "keys" in payload ? payload.keys : undefined;
    const beforeWrite = admission.guardedStop === true || ("requireFailedTurn" in payload && payload.requireFailedTurn !== undefined);
    const recordWrite = (before: boolean) => { if (beforeWrite === before) this.#onWrite(admission, keys, at); };
    const confirmedLate = () => {
      recordWrite(false);
      onLateAccepted?.();
    };
    let outcome: AuthorityOutcome<TAction>;
    try {
      recordWrite(true);
      outcome = await this.#waitAndDispatchReadyInput(
        nodeId,
        paneId,
        action,
        payload,
        admitted,
        deadline,
        confirmedLate,
        attachmentCall,
        correlationId,
      );
    } catch (failure: unknown) {
      // A throw here is a refusal before the authority saw the prompt: fence wait, connection or admission.
      if (action === "agent.prompt") {
        // Log the code the caller gets: an attached admission verdict is mapped the way the input handler maps it.
        const verdict = failure instanceof RemoteInputPortError ? failure.admissionVerdict : undefined;
        const code = verdict !== undefined
          ? admissionErrorCode(verdict)
          : failure instanceof RemoteInputPortError || failure instanceof PromptAttachmentRefusal ? failure.routerCode : "internal";
        this.#authority.promptNotDispatched?.(code, this.#clock() - startedAt, correlationId);
      }
      throw markedNothingTyped(failure);
    }
    if (outcome.kind === "refused") {
      throw this.#refusalError(nodeId, action, outcome.reason, admission, outcome.diagnostic);
    }
    const settlement = await waitForInputReceipt(outcome.settled, admission, confirmedLate, attachmentCall);
    if (settlement.settlement.outcome !== "ok") {
      throw this.#settlementError(nodeId, action, settlement.settlement, admission, payload, attachmentCall?.imageAnswer);
    }
    if (attachmentCall === undefined && !settlement.settlement.result.accepted) {
      throw new RemoteInputPortError(
        `Remote ${action} was not accepted by machine ${nodeId}`,
        "internal",
        undefined,
        true,
      );
    }
    if (confirmsReceipt(settlement.settlement, attachmentCall)) recordWrite(false);
    return settlement.settlement.result;
  }

  async #waitAndDispatchReadyInput<TAction extends InputActionName>(
    nodeId: string,
    paneId: string,
    action: TAction,
    payload: InputActionPayload<TAction>,
    admission: InputAdmissionValidator,
    deadline: Deadline,
    onLateAccepted?: () => void,
    attachmentCall?: AttachmentCall,
    correlationId?: string,
  ): Promise<AuthorityOutcome<TAction>> {
    return await withCurrentFenceReadiness({
      authority: this.#authority,
      nodeId,
      deadline,
      timer: this.#timer,
      ...(admission.dispatchSignal === undefined ? {} : { signal: admission.dispatchSignal }),
      runReady: () => this.#dispatchReadyInput(
        nodeId,
        paneId,
        action,
        payload,
        admission,
        deadline,
        onLateAccepted,
        attachmentCall,
        correlationId,
      ),
      onTimedOut: (readiness, currentFenceNumber) => {
        throw this.#fenceDeadlineError(nodeId, action, readiness, currentFenceNumber);
      },
      onWaitRejected: (error) => {
        throw new RemoteInputPortError(
          `Remote ${action} could not wait for machine ${nodeId} fence readiness: ${describeReason(error)}`,
          "internal",
        );
      },
    });
  }

  #dispatchReadyInput<TAction extends InputActionName>(
    nodeId: string,
    paneId: string,
    action: TAction,
    payload: InputActionPayload<TAction>,
    admission: InputAdmissionValidator,
    deadline: Deadline,
    onLateAccepted?: () => void,
    attachmentCall?: AttachmentCall,
    correlationId?: string,
  ): AuthorityOutcome<TAction> {
    this.#assertActionAvailable(nodeId, action);
    if (admission.guardedStop && !this.#guardedStopFor(nodeId)) {
      throw new RemoteInputPortError("Not sent", "validation-failed", undefined, true);
    }
    if (admission.clearLineRows !== undefined && !this.#clearLineFor(nodeId)) {
      throw new RemoteInputPortError("Not supported", "validation-failed", undefined, true);
    }
    // The fence wait may have yielded the machine to a connector that drops images.
    if (attachmentCall !== undefined && !this.#promptAttachmentsFor(nodeId)) {
      throw new PromptAttachmentRefusal(NO_ATTACHMENT_SUPPORT_TEXT, "validation-failed");
    }

    const inputAdmission = admission.inputAdmission;
    if (inputAdmission.nodeId !== nodeId || inputAdmission.paneId !== paneId) {
      throw new RemoteInputPortError(
        `Input admission does not match node ${nodeId} and pane ${paneId}`,
        "validation-failed",
      );
    }
    const admissionVerdict = admission.admit();
    if (admissionVerdict.kind !== "ok") {
      throw new RemoteInputPortError(
        `Remote ${action} admission refused: ${admissionVerdict.kind}`,
        "internal",
        admissionVerdict,
      );
    }

    const caller: AuthorityCaller = {
      sessionKey: {
        nodeId: inputAdmission.nodeId,
        sessionId: inputAdmission.sessionId,
      },
      ownerId: inputAdmission.ownerId,
      epoch: inputAdmission.epoch,
    };
    if ("requireIdleEmpty" in payload && isStrict(payload.requireIdleEmpty) && !this.#sessionCommandsFor(nodeId)) {
      throw new PromptAttachmentRefusal("Not supported", "validation-failed");
    }
    admission.beforeDispatch?.();
    if ("requireIdleComposer" in payload && payload.requireIdleComposer === true && !this.#requireIdleComposerFor(nodeId)) {
      throw new RemoteInputPortError("Connector cannot check the idle composer", "validation-failed", undefined, true);
    }
    const outbound = "requireEmptyInputLine" in payload && payload.requireEmptyInputLine === true && !this.#strictInputLineFor(nodeId)
      ? this.#legacyInputCheck(payload) : payload;
    const outcome = this.#authority.dispatch(
      nodeId,
      caller,
      action,
      outbound as never,
      {
        deadline,
        mutation: true,
        ...(admission.onWriteSent === undefined ? {} : { onSent: admission.onWriteSent }),
        ...(correlationId === undefined ? {} : { correlationId }),
        ...(onLateAccepted === undefined
          ? {}
          : {
              onLateOk: (lateSettlement) => {
                if (confirmsReceipt(lateSettlement, attachmentCall)) onLateAccepted();
                else if (provesNoWrite(lateSettlement)) admission.onLateNotTyped?.();
              },
            }),
      },
    );
    if (outcome.kind === "refused") {
      return outcome;
    }
    return outcome;
  }

  #legacyInputCheck(prompt: InputActionPayload<"agent.prompt">): InputActionPayload<"agent.prompt"> {
    const payload = { ...prompt, inputLineCheck: true as const };
    delete payload.requireEmptyInputLine;
    return payload;
  }

  #fenceDeadlineError(
    nodeId: string,
    action: InputActionName,
    readiness: ControlReadiness | undefined,
    currentFence?: number,
  ): RemoteInputPortError {
    const unacknowledgedFence = readiness?.leg !== undefined
      && readiness.acknowledgedFence === undefined
      ? currentFence
      : undefined;
    const message = unacknowledgedFence === undefined
      ? `Remote ${action} call deadline expired while waiting for machine ${nodeId} fence readiness`
      : `Remote ${action} could not use machine ${nodeId} because fence ${unacknowledgedFence} was not acknowledged before the call deadline`;
    return new RemoteInputPortError(message, "machine-not-connected");
  }

  #assertActionAvailable(nodeId: string, action: InputActionName): void {
    const capabilities = this.#capabilitiesFor(nodeId);
    const isConnected = this.#isConnectedFor?.(nodeId) ?? capabilities !== undefined;
    if (!isConnected) {
      throw new RemoteInputPortError(
        `Remote input machine ${nodeId} has no control leg`,
        "machine-not-connected",
      );
    }
    if (capabilities === undefined || !capabilities.includes(action)) {
      throw new RemoteInputPortError(
        `Remote input action ${action} is unsupported on machine ${nodeId}`,
        "validation-failed",
      );
    }
  }

  #refusalError(
    nodeId: string,
    action: InputActionName,
    reason: UplinkRefusalCode,
    admission: InputAdmissionValidator,
    diagnostic?: string,
  ): RemoteInputPortError {
    return new RemoteInputPortError(
      admission.cancelSendIds !== undefined ? "Not sent" : `Remote ${action} was refused for machine ${nodeId}: ${reason}${diagnostic === undefined ? "" : `: ${diagnostic}`}`,
      routerCodeForRefusal(reason),
      admissionVerdictForRefusal(admission, reason),
      true,
    );
  }

  #settlementError(
    nodeId: string,
    action: InputActionName,
    settlement: Readonly<{ outcome: "refused" | "unsupported" | "unknown"; reason?: unknown; cause?: unknown }>,
    admission: InputAdmissionValidator,
    payload: Readonly<Record<string, unknown>>,
    imageAnswer: boolean | undefined,
  ): RemoteInputPortError | PromptAttachmentRefusal {
    const { outcome } = settlement;
    const reason = outcome === "unknown" ? settlement.cause : settlement.reason;
    const reasonText = describeReason(reason);
    const sessionCommand = isStrict(payload.requireIdleEmpty as StrictSend | undefined);
    if (outcome === "refused" && admission.guardedStop) {
      return new RemoteInputPortError(STOP_REFUSAL_NOTICES.get(reasonText) ?? "Not sent", "validation-failed", undefined, true);
    }
    if (admission.cancelSendIds !== undefined) return cancelFailure(outcome, reasonText, admission);
    if (admission.clearLineRows !== undefined) {
      if (outcome === "unknown") return new RemoteInputPortError("Clear unconfirmed", "delivery-unconfirmed");
      const notice = CLEAR_LINE_REFUSAL_NOTICES.get(reasonText) ?? "Not sent";
      return new RemoteInputPortError(notice, routerCodeForRefusal(reasonText), admissionVerdictForRefusal(admission, reasonText), true);
    }
    const held = outcome === "refused" ? inputLineRefusal(nodeId, reason, sessionCommand) : undefined;
    if (held !== undefined) return held;
    if (sessionCommand) return sessionCommandError(outcome, reasonText);
    const guardRefusal = outcome === "refused" && action === "agent.prompt"
      ? promptGuardRefusalText(reasonText, payload.delivery !== undefined || imageAnswer === true)
      : undefined;
    if (guardRefusal !== undefined) {
      if (imageAnswer === true) return new PromptAttachmentRefusal(guardRefusal, "operator-session-required");
      const error = new RemoteInputPortError(`Prompt not typed on machine ${nodeId}: ${guardRefusal}`, "operator-session-required", undefined, true,
        reasonText === "prompt-composer-unconfirmed");
      error.refusal = reasonText;
      return error;
    }
    return unsettledPortError(nodeId, action, outcome, reasonText, admission);
  }
}

function readTranscriptMark(result: unknown, onMark: StrictSend["onMark"]): void {
  const mark = (result as PromptActionResult | undefined)?.transcriptMark;
  if (typeof mark === "number") onMark?.(mark);
}

type StrictSend = Readonly<{
  claudeSessionId: string; onMark?: (transcriptMark: number) => void;
  sessionCommand?: true; handoffAsk?: true; compact?: Readonly<{ confirmed?: Readonly<{ pressId: string; from: number }> }>;
}>;

const isStrict = (required: Readonly<{ sessionCommand?: boolean; handoffAsk?: boolean }> | undefined): boolean =>
  required?.sessionCommand === true || required?.handoffAsk === true;

/** The refusal for text in the input line, with its rows; undefined for any other reason. */
function inputLineRefusal(nodeId: string, reason: unknown, sessionCommand: boolean): RemoteInputPortError | undefined {
  if (typeof reason !== "object" || reason === null || !("inputLine" in reason)) return undefined;
  const refused = sessionCommand ? sessionCommandError("refused", describeReason(reason))
    : new RemoteInputPortError(`Prompt not typed on machine ${nodeId}: ${INPUT_LINE_HAS_TEXT}`, "operator-session-required", undefined, true);
  return Object.assign(refused, { inputLine: reason.inputLine as InputLineRows });
}

const CLEAR_LINE_REFUSAL_NOTICES: ReadonlyMap<string, string> = new Map([
  ["not-found", "Agent session changed"],
  ["prompt-composer-unconfirmed", "Input line unreadable"],
]);

/** True when the machine accepted the prompt and returned one absolute path per attached image. */
type InputReceipt = Readonly<{ outcome: string; result?: { accepted?: boolean; sessionCommand?: PromptActionResult["sessionCommand"] } }>;

function confirmsCommand({ sessionCommand }: NonNullable<InputReceipt["result"]>): boolean {
  return sessionCommand === undefined || sessionCommand === "delivered" || sessionCommand === "default-changed" || sessionCommand === "default-unchecked";
}

function confirmsReceipt(receipt: InputReceipt, attachmentCall: AttachmentCall | undefined): boolean {
  return receipt.outcome === "ok" && receipt.result?.accepted === true && confirmsCommand(receipt.result)
    && unsubmittedText(receipt.result) === undefined && (attachmentCall?.confirmed(receipt.result) ?? true);
}

function provesNoWrite({ outcome, result }: InputReceipt): boolean {
  return outcome === "refused" || outcome === "unsupported"
    || (outcome === "ok" && (result?.accepted === false || submissionOf(result) === "not-sent"));
}

async function waitForInputReceipt<TReply extends { settlement: InputReceipt }>(
  reply: Promise<TReply>,
  { dispatchSignal: signal, onLateNotTyped }: InputAdmissionValidator,
  onLateAccepted: (() => void) | undefined,
  attachmentCall: AttachmentCall | undefined,
): Promise<TReply> {
  if (signal === undefined) return reply;
  const interrupted = Promise.withResolvers<undefined>();
  const abort = () => interrupted.resolve(undefined);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    const result = await Promise.race([reply, interrupted.promise]);
    if (result !== undefined) return result;
    // Once a write is in flight, its receipt can still correct an unconfirmed answer.
    void reply.then(late => {
      if (confirmsReceipt(late.settlement, attachmentCall)) onLateAccepted?.();
      else if (provesNoWrite(late.settlement)) onLateNotTyped?.();
    }, () => undefined);
    throw new RemoteInputPortError("The write receipt did not arrive before the deadline", "delivery-unconfirmed");
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function expectedPromptAgent(admission: InputAdmissionValidator) {
  const { expectedTerminalId, inputAdmission } = admission;
  return expectedTerminalId === undefined ? {} : {
    expectedAgent: { terminalId: expectedTerminalId, sessionId: inputAdmission.sessionId },
  };
}

function confirmsEveryImage(result: unknown, imageCount: number): boolean {
  if (typeof result !== "object" || result === null || !("accepted" in result) || !("attachmentPaths" in result)) {
    return false;
  }
  const paths = result.attachmentPaths;
  return result.accepted === true
    && Array.isArray(paths)
    && paths.length === imageCount
    && paths.every((path: unknown) => typeof path === "string" && (posix.isAbsolute(path) || win32.isAbsolute(path)));
}

function submissionOf(result: unknown): unknown {
  return typeof result === "object" && result !== null && "submission" in result ? result.submission : undefined;
}

function verifiesTextPrompt(attachments: readonly EncodedPromptAttachment[] | undefined, guard: boolean | undefined, text: string): boolean {
  return attachments === undefined && guard === false && !isSlashPrompt(text);
}

function unsubmittedRouterCode(result: unknown): "not-sent" | "delivery-unconfirmed" {
  return submissionOf(result) === "not-sent" ? "not-sent" : "delivery-unconfirmed";
}

function unsubmittedText(result: unknown, withImages = true): string | undefined {
  const submission = submissionOf(result);
  if (submission === "held") {
    return withImages ? PROMPT_HELD_TEXT : "Prompt not submitted";
  }
  if (submission === "not-sent") {
    return withImages ? ATTACHMENT_PASTE_FAILED_TEXT : "Prompt not sent";
  }
  return submission === "unconfirmed"
    ? withImages ? ATTACHMENT_DELIVERY_UNCONFIRMED_TEXT : "Prompt submission unconfirmed"
    : undefined;
}

function markedNothingTyped(failure: unknown): unknown {
  return failure instanceof RemoteInputPortError && !failure.nothingTyped
    ? new RemoteInputPortError(failure.message, failure.routerCode, failure.admissionVerdict, true)
    : failure;
}

/**
 * A refusal the connector proved before typing keeps its own short line; an unknown settlement
 * means the prompt may have been typed, so it reads as delivery unconfirmed. Others pass through.
 */
function attachmentFailure(failure: unknown, withImages: boolean): unknown {
  if (!(failure instanceof RemoteInputPortError)) {
    return failure;
  }
  if (failure.message.includes("prompt-image-draft-held")) {
    return Object.assign(new PromptAttachmentRefusal(PROMPT_HELD_TEXT, "operator-session-required"), { nothingTyped: failure.nothingTyped });
  }
  if (!withImages) return failure;
  if (failure.routerCode === "delivery-unconfirmed") {
    return new PromptAttachmentRefusal(ATTACHMENT_DELIVERY_UNCONFIRMED_TEXT, "delivery-unconfirmed");
  }
  if (failure.message.includes("attachment-write-failed")) {
    return new PromptAttachmentRefusal(ATTACHMENT_WRITE_FAILED_TEXT, "internal");
  }
  if (failure.message.includes("attachment-paste-failed")) {
    return new PromptAttachmentRefusal(ATTACHMENT_PASTE_FAILED_TEXT, "internal");
  }
  if (failure.message.includes("invalid-payload") || failure.message.includes("unsupported-action")) {
    return new PromptAttachmentRefusal(ATTACHMENT_REFUSED_TEXT, "validation-failed");
  }
  return failure;
}

export function createRemoteInputPort(options: RemoteInputPortOptions): RemoteInputPort {
  return new RemoteInputPort(options);
}

function sessionCommandError(outcome: "refused" | "unsupported" | "unknown", reason: string): RemoteInputPortError {
  if (outcome === "unknown") return new RemoteInputPortError("Command delivery unknown", "delivery-unconfirmed");
  const message = SESSION_COMMAND_REFUSALS.get(reason) ?? "Command refused";
  return new RemoteInputPortError(message, "validation-failed", undefined, true);
}

const SESSION_COMMAND_REFUSALS = new Map([
  ["prompt-menu-open", "A menu, approval, or question is open"],
  ["daemon-refused", "The agent is waiting for input"],
  ["prompt-draft-present", INPUT_LINE_HAS_TEXT],
  ["prompt-messages-queued", "Messages are queued"],
  ["busy", "Agent is busy"],
  ["not-found", "Agent session changed"],
  ["handoff-pending", "Handoff not confirmed"],
  ["handoff-unconfirmed", "Handoff not confirmed"],
  ["handoff-outdated", "Handoff out of date"],
  ["handoff-compacted", "Already compacted"],
  ["handoff-unreadable", "Conversation unreadable"],
  ["unsupported-action", "Not supported"],
  ["prompt-composer-unconfirmed", "Input line unreadable"],
]);

/** The connector's refusals of a prompt made before anything was typed; daemon-refused is herdr's agent_blocked. */
const PROMPT_GUARD_REFUSALS: ReadonlyMap<string, string> = new Map([
  ["prompt-menu-open", MENU_OPEN_TEXT],
  ["prompt-composer-unconfirmed", NO_CLAUDE_COMPOSER_TEXT],
  ["prompt-pane-unread", PANE_UNREAD_TEXT],
  ["prompt-image-proof-unavailable", "Image submission proof unavailable"],
  ["prompt-delivery-not-proven", DELIVERY_NOT_PROVEN_TEXT],
  ["prompt-delivery-setting-changed", DELIVERY_SETTING_CHANGED_TEXT],
  ["daemon-refused", "the agent is waiting for interactive input"],
]);

function promptGuardRefusalText(reasonText: string, genericComposer: boolean): string | undefined {
  if (genericComposer && reasonText === "prompt-composer-unconfirmed") return NO_COMPOSER_TEXT;
  return PROMPT_GUARD_REFUSALS.get(reasonText);
}

function unsettledPortError(
  nodeId: string,
  action: InputActionName,
  outcome: "refused" | "unsupported" | "unknown",
  reasonText: string,
  admission: InputAdmissionValidator,
): RemoteInputPortError {
  const routerCode = outcome === "unknown"
    ? "delivery-unconfirmed"
    : outcome === "unsupported"
      ? "validation-failed"
      : routerCodeForRefusal(reasonText);
  const admissionVerdict = outcome === "refused"
    ? admissionVerdictForRefusal(admission, reasonText)
    : undefined;
  const error = new RemoteInputPortError(
    outcome === "unknown" && action === "agent.prompt"
      ? `Remote ${action} settled as unknown for machine ${nodeId}: ${reasonText}. The prompt may have landed; check the pane before sending again.`
      : `Remote ${action} settled as ${outcome} for machine ${nodeId}: ${reasonText}`,
    routerCode,
    admissionVerdict,
    // The connector settles a write it sent as unknown, so a refused or unsupported reply typed nothing.
    outcome !== "unknown",
  );
  if (outcome === "refused") error.refusal = reasonText;
  return error;
}

function routerCodeForRefusal(reason: string): ErrorMessage["code"] {
  if (reason === "unsupported-action") {
    return "validation-failed";
  }
  if (reason === "not-found") {
    return "not-found";
  }
  if (
    reason === "not-connected"
    || reason === "stale-fence"
    || reason === "stale-daemon-generation"
    || reason === "stale-leg"
    || reason === "no-control-connection"
    || reason === "socket-not-open"
    || reason === "send-failed"
    || reason === "transport-failed"
  ) {
    return "machine-not-connected";
  }
  return "internal";
}

function admissionVerdictForRefusal(
  admission: InputAdmissionValidator,
  reason: string,
): InputAdmissionRefusal | undefined {
  if (reason !== "not-authorized") {
    return undefined;
  }
  const verdict = admission.admit();
  return verdict.kind === "ok" ? undefined : verdict;
}

function describeReason(reason: unknown): string {
  if (typeof reason === "string") {
    return reason;
  }
  if (typeof reason === "object" && reason !== null && "code" in reason) {
    const reasonCode = reason.code;
    if (typeof reasonCode === "string") {
      return reasonCode;
    }
  }
  return String(reason);
}
