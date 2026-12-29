import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { Camera, Image as ImageIcon } from "lucide-react";
import { isSlashPrompt, type InputLineRows } from "@cairn/contract";

import { useCoarsePointer } from "../../../shared/coarsePointer.ts";
import { registerUnsentWork } from "../../../shared/unsentWork.ts";
import { Button, Popover, PopoverContent, PopoverTrigger } from "../../../shared/ui/index.ts";
import { NO_MACHINE_IMAGES_NOTICE, heldSendOutcome, type HeldSendOutcome } from "../surfaceState.ts";
import { claimFreeComposerDraft, composerDraftHolds, type ComposerDraft, type HeldDraft, type PaneOccupant } from "../composerDrafts.ts";
import { clearPhotoNote, refusePhoto, writePhotoNote } from "../photoNote.ts";
import type { SendStateStore } from "../../send/index.ts";
import {
  ATTACHMENT_HINT_TEXT,
  type DraftAttachment,
  type DraftImageSnapshot,
} from "../../send/index.ts";

const ACCEPTED_IMAGES = "image/png,image/jpeg";

/** The text that held the last send back. */
type InputLineControl = Readonly<{ inputLine: InputLineRows | undefined; setInputLine: (next: InputLineRows | undefined | ((current: InputLineRows | undefined) => InputLineRows | undefined)) => void }>;

interface PromptAttachmentsControl extends InputLineControl {
  readonly attachments: readonly DraftAttachment[];
  /** True while a file is still being read; sending now would leave that image behind. */
  readonly reading: boolean;
  readonly remove: (id: string) => void;
  /** Empties the images and retains the sent message until its outcome is known. */
  readonly holdForSend: (text: string, route: string, requestId: string | undefined) => void;
}

type RefusedSend = Readonly<{ requestId: string; text: string; notice: string }>;

/** Every send of the page by its request ID, whatever session or launch it went to. */
export type HeldSendStore = Pick<SendStateStore, "get" | "subscribe"> & Partial<Pick<SendStateStore, "forgetInputLine">>;

/**
 * Holds sent messages until the machine replies; a refused one returns to an empty composer, in the
 * order sent. They live on the agent's draft, so a late reply settles on return.
 */
function useHeldSendRestore(
  draft: ComposerDraft,
  options: Readonly<{ sendStore: HeldSendStore | undefined; composerEmpty: boolean; restoreText: (text: string) => void; onNotice: (notice: string | null) => void }>,
): Readonly<{ hold: (sent: HeldDraft) => void; refused: readonly RefusedSend[] }> & InputLineControl {
  const [inputLine, setInputLineState] = useState(draft.inputLine);
  const setInputLine = useCallback<InputLineControl["setInputLine"]>((next): void => {
    draft.inputLine = typeof next === "function" ? next(draft.inputLine) : next;
    setInputLineState(draft.inputLine);
  }, [draft]);
  const [held, setHeldState] = useState(draft.held);
  const setHeld = useCallback((next: readonly HeldDraft[]): void => {
    draft.held = next;
    setHeldState(next);
  }, [draft]);
  const list = draft.images;
  const readSnapshot = (): DraftImageSnapshot => list.snapshot;
  const images = useSyncExternalStore(list.subscribe, readSnapshot, readSnapshot);
  const { sendStore, composerEmpty, restoreText, onNotice } = options;
  const subscribe = useCallback((listener: () => void) => sendStore?.subscribe(listener) ?? (() => undefined), [sendStore]);
  const readStatuses = (): string => held.map((sent) => sendStore?.get(sent.requestId)?.status).join();
  const statuses = useSyncExternalStore(subscribe, readStatuses, readStatuses);
  useEffect(() => {
    // A replayed effect sees the render's empty box again; the changed image list says it was just filled.
    let boxFree = composerEmpty && list.snapshot === images && images.drafts.length === 0 && !images.reading;
    let earlierPending = false;
    // Read from the draft, not the render: a replayed effect must find a settled send already gone.
    for (const sent of draft.held) {
      const outcome = draftOutcome(sent, sendStore);
      if (outcome.kind === "unlisted") continue;
      // The line's text shows at once, even while the message waits for an empty box.
      if (outcome.kind === "refused" && outcome.inputLine !== undefined && sent === draft.held.at(-1) && sent.rowsShown !== true) {
        sent.rowsShown = true;
        setInputLine(outcome.inputLine);
      }
      if (outcome.kind === "waiting" || (outcome.kind === "refused" && (!boxFree || earlierPending))) {
        earlierPending = true;
        continue;
      }
      setHeld(draft.held.filter((other) => other !== sent));
      if (outcome.kind === "refused") {
        if (outcome.inputLine !== undefined && sent.rowsShown !== true) setInputLine(outcome.inputLine);
        sendStore?.forgetInputLine?.(sent.requestId);
        boxFree = false;
        draft.route = sent.route;
        list.restore(sent.drafts);
        restoreText(sent.text);
      } else {
        list.discard(sent.drafts);
      }
      if (outcome.notice !== undefined) {
        onNotice(outcome.notice);
      }
    }
  }, [draft, held, sendStore, statuses, composerEmpty, images, list, restoreText, onNotice, setHeld, setInputLine]);
  const refused = held.flatMap((sent) => {
    const outcome = draftOutcome(sent, sendStore);
    return outcome.kind === "refused" ? [{ requestId: sent.requestId, text: sent.text, notice: outcome.notice }] : [];
  });
  return { hold: (sent) => setHeld([...draft.held, sent]), refused, inputLine, setInputLine };
}

/**
 * A slash command drives the agent's own interface, so a refused one is not typed again, except one held back for
 * text in the input line: that one waits for Clear line like any message.
 */
function draftOutcome(sent: HeldDraft, sendStore: HeldSendStore | undefined): HeldSendOutcome {
  const outcome = heldSendOutcome(sendStore?.get(sent.requestId));
  if (!isSlashPrompt(sent.text) || outcome.kind === "waiting" || outcome.kind === "unlisted") return outcome;
  return outcome.kind === "refused" && outcome.inputLine !== undefined ? outcome : { kind: "settled" };
}

/** The list belongs to the agent's draft and outlives this composer, so unmounting keeps its images. */
function usePromptAttachments(
  draft: ComposerDraft,
  options: Readonly<{ sendStore: HeldSendStore | undefined; composerEmpty: boolean; restoreText: (text: string) => void; onNotice: (notice: string | null) => void }>,
): PromptAttachmentsControl & Readonly<{ refused: readonly RefusedSend[]; addFiles: (files: readonly File[]) => Promise<string | null> }> {
  const list = draft.images;
  const readSnapshot = (): DraftImageSnapshot => list.snapshot;
  const snapshot = useSyncExternalStore(list.subscribe, readSnapshot, readSnapshot);
  const { hold, refused, inputLine, setInputLine } = useHeldSendRestore(draft, options);
  return {
    attachments: snapshot.drafts,
    reading: snapshot.reading,
    refused,
    inputLine,
    setInputLine,
    addFiles: (files) => list.add(files),
    remove: (id) => list.remove(id),
    holdForSend: (text, route, requestId) => {
      const drafts = list.release();
      setInputLine(undefined);
      if (requestId === undefined) {
        list.discard(drafts);
        return;
      }
      hold({ requestId, text, route, drafts });
    },
  };
}

function draggingFiles(dragEvent: FileDrag): boolean {
  return dragEvent.dataTransfer?.types.includes("Files") === true;
}

type FileDrag = Pick<DragEvent, "dataTransfer" | "preventDefault">;
type FilePaste = Pick<ClipboardEvent, "clipboardData" | "preventDefault">;

/** The short line that holds back a send carrying images to a route or machine that takes none. */
export function imageSubmitRefusal(hasImages: boolean, attachmentsAvailable: boolean, sendRoute: string): string | null {
  return hasImages && !attachmentsAvailable && sendRoute === "prompt" ? NO_MACHINE_IMAGES_NOTICE : null;
}

export interface ComposerImages extends PromptAttachmentsControl {
  /** Refused messages still waiting for an empty box. */
  readonly refused: readonly RefusedSend[];
  readonly hasImages: boolean;
  readonly addImages: (files: readonly File[]) => void;
  /** Called as a picker opens; returns where that trip's files go, on screen or not. */
  readonly openPicker: () => (files: readonly File[]) => void;
  readonly onPaste: (clipboardEvent: FilePaste) => void;
  readonly onDragOver: (dragEvent: FileDrag) => void;
  readonly onDrop: (dragEvent: FileDrag) => void;
}

const ATTACHMENT_VIEWS = "[data-terminal-view]:not([inert]), [data-chat-view]:not([hidden])";

function modalIsOpen(): boolean {
  return document.querySelector('dialog:modal, [aria-modal="true"]:not([hidden]):not([data-state="closed"])') !== null;
}

function useViewImageEvents(pageRef: RefObject<HTMLDivElement | null>, handlers: Pick<ComposerImages, "onPaste" | "onDragOver" | "onDrop">): void {
  useEffect(() => {
    const page = pageRef.current;
    if (page === null) return;
    const inView = (event: Event): boolean => event.target instanceof Element && event.target.closest(ATTACHMENT_VIEWS) !== null;
    const paste = (event: ClipboardEvent): void => {
      const target = event.target;
      if (event.defaultPrevented || !(target instanceof Element)
        || event.clipboardData?.getData("text/plain") !== "" || modalIsOpen()) return;
      const bodyPaste = target === document.body && page.querySelector(ATTACHMENT_VIEWS) !== null;
      const viewPaste = page.contains(target) && (inView(event)
        || target.closest('[data-view-tab][aria-selected="true"]') !== null);
      if (bodyPaste || viewPaste) {
        handlers.onPaste(event);
        if (event.defaultPrevented) event.stopPropagation();
      }
    };
    const dragOver = (event: DragEvent): void => {
      if (inView(event) && !modalIsOpen()) handlers.onDragOver(event);
    };
    const drop = (event: DragEvent): void => {
      if (inView(event) && !modalIsOpen()) handlers.onDrop(event);
    };
    // Capture paste before the terminal consumes it in xterm.
    document.addEventListener("paste", paste, true);
    page.addEventListener("dragover", dragOver);
    page.addEventListener("drop", drop);
    return () => {
      document.removeEventListener("paste", paste, true);
      page.removeEventListener("dragover", dragOver);
      page.removeEventListener("drop", drop);
    };
  }, [pageRef, handlers]);
}

/** Paste, drop and picker input for the composer; each is inert while images are not offered. */
export function useComposerImages(options: Readonly<{
  draft: ComposerDraft;
  pageRef: RefObject<HTMLDivElement | null>;
  attachmentsAvailable: boolean;
  /** True only when it is known that no image can go; a lost connection does not say. */
  refusesImages: boolean;
  occupant: PaneOccupant;
  onRouteChosen: () => void;
  onNotice: (notice: string | null) => void;
  sendStore: HeldSendStore | undefined;
  composerEmpty: boolean;
  restoreText: (text: string) => void;
}>): ComposerImages {
  const { addFiles, ...control } = usePromptAttachments(options.draft, options);
  const addImages = (files: readonly File[]): void => {
    if (files.length === 0) {
      return;
    }
    // Adding an image is choosing where the draft goes, as typing is.
    options.onRouteChosen();
    void addFiles(files).then(options.onNotice);
  };
  const handlers = imageInputHandlers(options.attachmentsAvailable, addImages);
  useViewImageEvents(options.pageRef, handlers);
  const mounted = useRef(false);
  const refusing = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    refusing.current = options.refusesImages;
    return () => {
      mounted.current = false;
      refusing.current = false;
    };
  });
  const openPicker = (): ((files: readonly File[]) => void) => {
    const { draft, occupant, onRouteChosen, onNotice } = options;
    // Claimed now, so an agent that leaves while the picker is open takes even an untouched draft.
    claimFreeComposerDraft(occupant);
    writePhotoNote({ pane: draft.paneKey, terminalId: occupant.id, occurrenceId: occupant.occurrenceId, text: draft.text, route: draft.route });
    return (files) => {
      if (!composerDraftHolds(draft, occupant.id) || refusing.current) {
        refusePhoto();
        return;
      }
      onRouteChosen();
      void draft.images.add(files).then((refusal) => {
        if (mounted.current) onNotice(refusal);
        else if (refusal !== null) refusePhoto();
      });
    };
  };
  return { ...control, hasImages: control.attachments.length > 0, addImages, openPicker, ...handlers };
}

export { refusePhoto };

export function imageInputHandlers(available: boolean, addImages: (files: readonly File[]) => void, onRejectedDrop?: () => void):
  Pick<ComposerImages, "onPaste" | "onDragOver" | "onDrop"> {
  return {
    onPaste: (clipboardEvent) => {
      const data = clipboardEvent.clipboardData;
      if (!available || data === null) return;
      const files = Array.from(data.files);
      if (files.length > 0) {
        clipboardEvent.preventDefault();
        addImages(files);
      }
    },
    onDragOver: (dragEvent) => {
      if ((available || onRejectedDrop !== undefined) && draggingFiles(dragEvent)) {
        dragEvent.preventDefault();
      }
    },
    onDrop: (dragEvent) => {
      if ((available || onRejectedDrop !== undefined) && draggingFiles(dragEvent)) {
        dragEvent.preventDefault();
        if (available) addImages(Array.from(dragEvent.dataTransfer?.files ?? []));
        else onRejectedDrop?.();
      }
    },
  };
}

export function AttachmentStrip({
  attachments,
  disabled,
  onRemove,
}: {
  attachments: readonly DraftAttachment[];
  disabled: boolean;
  onRemove: (id: string) => void;
}): React.JSX.Element | null {
  if (attachments.length === 0) {
    return null;
  }
  return (
    <ul aria-label="Attached images" className="m-0 mb-2 flex list-none flex-wrap gap-2 p-0 pointer-coarse:gap-6" data-prompt-attachments>
      {attachments.map((attachment) => (
        <li className="relative" key={attachment.id}>
          <img
            alt={attachment.name}
            draggable={false}
            className="block h-14 w-14 border border-border object-cover"
            src={attachment.previewUrl}
          />
          <button
            aria-label={`Remove ${attachment.name}`}
            className="prompt-attachment-remove absolute -right-2 -top-2 h-5 w-5 rounded-full border border-border bg-surface p-0 text-step--1 leading-none"
            disabled={disabled}
            onClick={() => onRemove(attachment.id)}
            type="button"
          >
            <span className="prompt-attachment-remove__badge">×</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function AttachImageButton({
  visible,
  disabled,
  onFiles,
  onOpen,
  sizeClass,
}: {
  visible: boolean;
  disabled: boolean;
  onFiles: (files: readonly File[]) => void;
  onOpen?: () => (files: readonly File[]) => void;
  /** The icon button's size, matched to the text box beside it. */
  sizeClass: string;
}): React.JSX.Element | null {
  const inputRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const touch = useCoarsePointer();
  const [choosing, setChoosing] = useState(false);
  // A menu left open when support dropped must not reappear when it returns.
  if (!visible && choosing) {
    setChoosing(false);
  }
  // What a returning photo may go into; null once images can't be added or the composer is gone.
  const receiver = useRef<typeof onFiles | null>(null);
  useLayoutEffect(() => {
    receiver.current = visible ? onFiles : null;
    return () => {
      receiver.current = null;
    };
  });
  const trip = useRef<typeof onFiles | null>(null);
  const releasePicker = useRef<(() => void) | null>(null);
  const closePickerHold = (): void => {
    releasePicker.current?.();
    releasePicker.current = null;
  };
  // Set on the element, not through React, so it still fires after React has removed the input.
  const listen = (kept: RefObject<HTMLInputElement | null>) => (element: HTMLInputElement | null): void => {
    kept.current = element;
    if (element === null) {
      return;
    }
    element.onchange = () => {
      const files = Array.from(element.files ?? []);
      element.value = "";
      const take = trip.current ?? receiver.current;
      trip.current = null;
      closePickerHold();
      clearPhotoNote();
      if (files.length === 0) {
        return;
      }
      if (take === null) {
        refusePhoto();
      } else {
        take(files);
      }
    };
    element.oncancel = () => {
      trip.current = null;
      closePickerHold();
      clearPhotoNote();
    };
  };
  // Clicked inside the tap itself: a phone's browser refuses to open a file input later.
  const open = (input: RefObject<HTMLInputElement | null>): void => {
    setChoosing(false);
    trip.current = onOpen?.() ?? null;
    if (input.current !== null) {
      releasePicker.current?.();
      releasePicker.current = registerUnsentWork(() => true);
      input.current.click();
    }
  };
  const buttonProps = {
    className: `${sizeClass} shrink-0 border-border-strong bg-bg text-ink disabled:pointer-events-auto disabled:cursor-not-allowed`,
    disabled,
    size: "icon",
    title: ATTACHMENT_HINT_TEXT,
    type: "button",
    variant: "outline",
  } as const;
  return (
    <>
      <input
        accept={ACCEPTED_IMAGES}
        aria-hidden="true"
        className="hidden"
        data-prompt-attachment-input
        multiple
        ref={listen(inputRef)}
        tabIndex={-1}
        type="file"
      />
      {touch ? (
        <input
          accept={ACCEPTED_IMAGES}
          aria-hidden="true"
          capture="environment"
          className="hidden"
          data-prompt-camera-input
          ref={listen(cameraRef)}
          tabIndex={-1}
          type="file"
        />
      ) : null}
      {!visible ? null : touch ? (
        <Popover open={choosing} onOpenChange={setChoosing}>
          <PopoverTrigger asChild>
            <Button {...buttonProps} aria-label="Attach image" data-walk="agent-attach">
              <ImageIcon aria-hidden className="size-5!" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" aria-label="Attach image" className="flex w-auto min-w-44 flex-col p-1" side="top">
            <Button className="min-h-11 justify-start" disabled={disabled} onClick={() => open(cameraRef)} type="button" variant="ghost">
              <Camera aria-hidden />
              Take photo
            </Button>
            <Button className="min-h-11 justify-start" disabled={disabled} onClick={() => open(inputRef)} type="button" variant="ghost">
              <ImageIcon aria-hidden />
              Choose photo
            </Button>
          </PopoverContent>
        </Popover>
      ) : (
        <Button {...buttonProps} aria-label="Attach image" data-walk="agent-attach" onClick={() => open(inputRef)}>
          <ImageIcon aria-hidden className="size-5!" />
        </Button>
      )}
    </>
  );
}
