/**
 * Images the operator attaches to a prompt (CAI-2351). The browser, the sidecar and the connector
 * each check a batch against these limits before acting on it, so a peer that skipped a check
 * cannot make the next one write or type anything.
 */

/** Named in both hellos and in the feed status; never in the action capability list. */
export const PROMPT_ATTACHMENTS_CAPABILITY = "promptAttachments";
export const MAX_PROMPT_ATTACHMENTS = 4;
export const MAX_PROMPT_ATTACHMENT_BYTES = 16 * 1024 * 1024;
export const MAX_PROMPT_ATTACHMENT_TOTAL_BYTES = 32 * 1024 * 1024;
/**
 * The call deadline for a prompt that carries images: long enough to move 32 MiB to the agent's
 * machine and write it, and under the connector's default 60 s action budget.
 */
export const ATTACHMENT_PROMPT_DEADLINE_MILLISECONDS = 45_000;
/**
 * The largest frame the sidecar reads from a browser. Frames exceeding it close the socket with 1009
 * and no message, so the browser validates an image prompt against it before sending.
 */
export const MAX_CLIENT_FRAME_BYTES = 100 * 1024 * 1024;

export const PROMPT_IMAGE_TYPES = ["png", "jpeg"] as const;
export type PromptImageType = (typeof PROMPT_IMAGE_TYPES)[number];
/** Kept: the host can serve it. Gone: it was kept and made room for a newer one. Not kept: the host never had it. */
export const SENT_IMAGE_STATES = ["kept", "gone", "not-kept"] as const;
export type SentImage = Readonly<{ id: string; type: PromptImageType; sizeBytes: number; state: (typeof SENT_IMAGE_STATES)[number] }>;
/** The host route that serves one kept image to the operator's browser; the image ID follows it. */
export const SENT_IMAGE_PATH_PREFIX = "/api/sent-images/";
export type EncodedPromptAttachment = Readonly<{ data: string }>;
export type PromptAttachmentProblem = "count" | "type" | "image-size" | "total-size" | "encoding";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff] as const;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
// Twelve characters decode to nine bytes, which covers the longer, PNG, signature.
const SIGNATURE_PREFIX_CHARACTERS = 12;

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return bytes.length >= signature.length
    && signature.every((signatureByte, index) => bytes[index] === signatureByte);
}

export function promptImageTypeOf(bytes: Uint8Array): PromptImageType | undefined {
  if (startsWith(bytes, PNG_SIGNATURE)) {
    return "png";
  }
  return startsWith(bytes, JPEG_SIGNATURE) ? "jpeg" : undefined;
}

export function promptImageExtension(imageType: PromptImageType): string {
  return imageType === "png" ? "png" : "jpg";
}

/** The longest base64 text whose decoded bytes fit within `decodedBytes`. */
export function maxEncodedLength(decodedBytes: number): number {
  return 4 * Math.ceil(decodedBytes / 3);
}

function isBase64Character(characterCode: number): boolean {
  return (characterCode >= 65 && characterCode <= 90)
    || (characterCode >= 97 && characterCode <= 122)
    || (characterCode >= 48 && characterCode <= 57)
    || characterCode === 43
    || characterCode === 47;
}

/** Decoded byte count of canonical padded base64, or undefined when the text is not that. */
export function decodedBase64Length(text: string): number | undefined {
  if (text.length === 0 || text.length % 4 !== 0) {
    return undefined;
  }
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const bodyLength = text.length - padding;
  for (let index = 0; index < bodyLength; index += 1) {
    if (!isBase64Character(text.charCodeAt(index))) {
      return undefined;
    }
  }
  // Padding drops the last character's low bits; canonical base64 leaves them zero.
  const unusedBitMask = padding === 2 ? 0b1111 : padding === 1 ? 0b11 : 0;
  if ((BASE64_ALPHABET.indexOf(text.charAt(bodyLength - 1)) & unusedBitMask) !== 0) {
    return undefined;
  }
  return (text.length / 4) * 3 - padding;
}

function decodeBase64Prefix(text: string): Uint8Array {
  const prefix = text.slice(0, SIGNATURE_PREFIX_CHARACTERS).replace(/=+$/u, "");
  const bytes: number[] = [];
  let buffered = 0;
  let bufferedBits = 0;
  for (const character of prefix) {
    buffered = (buffered << 6) | BASE64_ALPHABET.indexOf(character);
    bufferedBits += 6;
    if (bufferedBits >= 8) {
      bufferedBits -= 8;
      bytes.push((buffered >> bufferedBits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

export function inspectEncodedPromptImage(data: string, maxDecodedBytes: number):
  | { ok: true; imageType: PromptImageType; decodedBytes: number }
  | { ok: false; problem: "encoding" | "image-size" | "type" } {
  if (data.length > maxEncodedLength(maxDecodedBytes)) return { ok: false, problem: "image-size" };
  const decodedBytes = decodedBase64Length(data);
  if (decodedBytes === undefined) return { ok: false, problem: "encoding" };
  if (decodedBytes > maxDecodedBytes) return { ok: false, problem: "image-size" };
  const imageType = promptImageTypeOf(decodeBase64Prefix(data));
  return imageType === undefined ? { ok: false, problem: "type" } : { ok: true, imageType, decodedBytes };
}

/**
 * Checks a batch without decoding it: each length is read before its characters, so an oversize
 * image is refused before anything sized by it is allocated or scanned.
 */
export function checkEncodedPromptAttachments(
  attachments: readonly EncodedPromptAttachment[],
): PromptAttachmentProblem | undefined {
  if (attachments.length === 0 || attachments.length > MAX_PROMPT_ATTACHMENTS) {
    return "count";
  }
  const encodedImageLimit = maxEncodedLength(MAX_PROMPT_ATTACHMENT_BYTES);
  let encodedTotal = 0;
  for (const attachment of attachments) {
    if (attachment.data.length > encodedImageLimit) {
      return "image-size";
    }
    encodedTotal += attachment.data.length;
  }
  if (encodedTotal > maxEncodedLength(MAX_PROMPT_ATTACHMENT_TOTAL_BYTES) + 4 * attachments.length) {
    return "total-size";
  }
  let decodedTotal = 0;
  for (const attachment of attachments) {
    const image = inspectEncodedPromptImage(attachment.data, MAX_PROMPT_ATTACHMENT_BYTES);
    if (!image.ok) return image.problem;
    decodedTotal += image.decodedBytes;
  }
  return decodedTotal > MAX_PROMPT_ATTACHMENT_TOTAL_BYTES ? "total-size" : undefined;
}

export function promptAttachmentProblemText(problem: PromptAttachmentProblem): string {
  switch (problem) {
    case "count":
      return `Up to ${String(MAX_PROMPT_ATTACHMENTS)} images per prompt.`;
    case "type":
      return "Images must be PNG or JPEG.";
    case "image-size":
      return "Each image must be 16 MB or less.";
    case "total-size":
      return "Images must total 32 MB or less.";
    case "encoding":
      return "Image data was damaged in transit.";
  }
}

/** Starts each line naming an attached image; the connector also looks for it in the agent's input box. */
export const ATTACHMENT_LINE_PREFIX = "Attached image:";

/** The lines appended to the prompt the agent receives, one per written image. */
export function attachmentPromptText(prompt: string, absolutePaths: readonly string[]): string {
  const pathLines = absolutePaths.map((absolutePath) => `${ATTACHMENT_LINE_PREFIX} ${absolutePath}`);
  if (pathLines.length === 0) {
    return prompt;
  }
  return prompt.length === 0 ? pathLines.join("\n") : `${prompt}\n\n${pathLines.join("\n")}`;
}
