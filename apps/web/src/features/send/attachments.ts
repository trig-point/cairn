import {
  MAX_CLIENT_FRAME_BYTES,
  MAX_PROMPT_ATTACHMENTS,
  MAX_PROMPT_ATTACHMENT_BYTES,
  MAX_PROMPT_ATTACHMENT_TOTAL_BYTES,
  promptAttachmentProblemText,
  promptImageTypeOf,
  type EncodedPromptAttachment,
  type PromptImageType,
} from "@cairn/contract";

/** An image waiting in the composer: its bytes already encoded, so a send stays synchronous. */
export type DraftAttachment = EncodedPromptAttachment & Readonly<{
  id: string;
  name: string;
  byteLength: number;
  imageType: PromptImageType;
  previewUrl: string;
}>;

export const ANSWER_ATTACHMENT_TEXT = "Answers can't carry images.";
export const STARTING_ATTACHMENT_TEXT = "Images can go once the agent has started.";
export const ATTACHMENT_HINT_TEXT = "Images: PNG or JPEG, up to 16 MB";
export const FRAME_TOO_LARGE_TEXT = "Message is too large to send.";

/** Whether a serialized frame is within the sidecar's limit, measured in UTF-8 bytes as sent. */
export function clientFrameFits(frame: string): boolean {
  // UTF-8 uses at most 3 bytes per UTF-16 unit, so only a long frame needs explicit encoding to count.
  if (frame.length * 3 <= MAX_CLIENT_FRAME_BYTES) {
    return true;
  }
  if (frame.length > MAX_CLIENT_FRAME_BYTES) {
    return false;
  }
  return new TextEncoder().encode(frame).byteLength <= MAX_CLIENT_FRAME_BYTES;
}

// Twelve bytes cover both signatures with room to spare.
const SIGNATURE_BYTES = 12;
// String.fromCharCode takes its arguments on the stack, so large inputs go in slices.
const ENCODE_CHUNK_BYTES = 32_768;

export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += ENCODE_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + ENCODE_CHUNK_BYTES));
  }
  return btoa(binary);
}

let nextDraftNumber = 0;

/**
 * Reads one dropped, pasted or picked file into a draft, or returns the short line saying why it
 * cannot go. The type comes from the file's first bytes, never its name or declared type.
 */
export async function draftAttachmentFrom(
  file: Blob & Readonly<{ name?: string }>,
  existing: readonly DraftAttachment[],
  createPreviewUrl: (file: Blob) => string,
): Promise<DraftAttachment | string> {
  if (existing.length >= MAX_PROMPT_ATTACHMENTS) {
    return promptAttachmentProblemText("count");
  }
  const imageType = promptImageTypeOf(new Uint8Array(await file.slice(0, SIGNATURE_BYTES).arrayBuffer()));
  if (imageType === undefined) {
    return promptAttachmentProblemText("type");
  }
  if (file.size > MAX_PROMPT_ATTACHMENT_BYTES) {
    return promptAttachmentProblemText("image-size");
  }
  const totalBytes = existing.reduce((total, draft) => total + draft.byteLength, file.size);
  if (totalBytes > MAX_PROMPT_ATTACHMENT_TOTAL_BYTES) {
    return promptAttachmentProblemText("total-size");
  }
  nextDraftNumber += 1;
  return {
    id: `draft-image-${String(nextDraftNumber)}`,
    name: file.name ?? `image ${String(existing.length + 1)}`,
    byteLength: file.size,
    imageType,
    data: encodeBase64(new Uint8Array(await file.arrayBuffer())),
    previewUrl: createPreviewUrl(file),
  };
}

/** The wire batch for a draft: only the bytes travel, in the order the operator added them. */
export function encodedBatch(drafts: readonly DraftAttachment[]): readonly EncodedPromptAttachment[] | undefined {
  return drafts.length === 0 ? undefined : drafts.map((draft) => ({ data: draft.data }));
}
