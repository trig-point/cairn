import type { ErrorMessage } from "@cairn/contract";

/**
 * A prompt-image outcome the browser shows as written: a refusal proven before typing, or a
 * delivery the sidecar could not confirm after it. The message is interface text, one clause.
 */
export class PromptAttachmentRefusal extends Error {
  public readonly routerCode: ErrorMessage["code"];

  public constructor(message: string, routerCode: ErrorMessage["code"]) {
    super(message);
    this.name = "PromptAttachmentRefusal";
    this.routerCode = routerCode;
  }
}

export const NO_ATTACHMENT_SUPPORT_TEXT = "This machine can't take images yet.";
export const ATTACHMENT_WRITE_FAILED_TEXT = "Images could not be saved on the machine.";
export const ATTACHMENT_PASTE_FAILED_TEXT = "Image message was not sent.";
export const ATTACHMENT_REFUSED_TEXT = "The machine refused the images.";
export const ATTACHMENT_DELIVERY_UNCONFIRMED_TEXT = "Image delivery unconfirmed.";
export const SLASH_ATTACHMENT_TEXT = "Slash commands can't carry images.";
export const PROMPT_HELD_TEXT = "Images are still in the input line.";
export const MENU_OPEN_TEXT = "a menu or question is open";
/** cairn-report matches this sentence to tell a busy target from a failed send. */
export const NO_CLAUDE_COMPOSER_TEXT = "no ready Claude composer was recognised";
export const NO_COMPOSER_TEXT = "no ready composer was recognised";
export const PANE_UNREAD_TEXT = "the pane could not be read";
export const DELIVERY_NOT_PROVEN_TEXT = "this delivery way is not proven for this agent on this machine";
export const DELIVERY_SETTING_CHANGED_TEXT = "Gemini Queued Messages setting is not Queue or could not be read";
