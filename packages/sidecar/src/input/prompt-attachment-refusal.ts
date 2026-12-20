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
export const ATTACHMENT_REFUSED_TEXT = "The machine refused the images.";
export const ATTACHMENT_DELIVERY_UNCONFIRMED_TEXT = "Images sent; delivery unconfirmed.";
export const SLASH_ATTACHMENT_TEXT = "Slash commands can't carry images.";
export const PROMPT_HELD_TEXT = "Still in the agent's input box";
