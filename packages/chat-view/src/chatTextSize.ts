export const CHAT_TEXT_SIZES = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20] as const;

export type ChatTextSize = (typeof CHAT_TEXT_SIZES)[number];

/** The app's own body size, so a browser that never chose one sees the chat as before. */
export const DEFAULT_CHAT_TEXT_SIZE: ChatTextSize = 13;

/**
 * The chat's two type steps at this size. The text utilities read these tokens directly, so
 * setting them on the chat scales everything inside it; the smaller keeps the app's 1.5 px gap.
 * Both follow the interface zoom, so the chat's size is relative to it rather than replacing it.
 */
export function chatTextSizeStyle(size: ChatTextSize): Record<"--step-0" | "--step--1", string> {
  return {
    "--step-0": `calc(${String(size)}px * var(--ui-zoom, 1))`,
    "--step--1": `calc(${String(size - 1.5)}px * var(--ui-zoom, 1))`,
  };
}
