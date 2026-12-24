import type { GlossaryClock } from "@cairn/chat-view/glossarySource";
import type { SentImageSource } from "@cairn/chat-view/sentImages";
import { promptImageTypeOf, SENT_IMAGE_PATH_PREFIX } from "@cairn/contract";

import { browserTicketClock } from "./ticket-facts.ts";

/** Long enough for the largest image, 16 MB, over a slow phone link; a read that hangs must not hold back the others. */
const IMAGE_REQUEST_DEADLINE_MS = 120_000;

/** Reads the operator's sent images from the host. An `<img>` cannot send the sign-in header, so the bytes are fetched. */
export function createSentImageSource(accessToken: string | undefined, clock: GlossaryClock = browserTicketClock): SentImageSource {
  const headers = accessToken === undefined ? {} : { headers: { authorization: `Bearer ${accessToken}` } };
  return {
    clock,
    read: async (imageId, signal) => {
      const deadline = new AbortController();
      const cancelDeadline = clock.schedule(IMAGE_REQUEST_DEADLINE_MS, () => deadline.abort());
      try {
        const response = await fetch(`${SENT_IMAGE_PATH_PREFIX}${encodeURIComponent(imageId)}`, {
          ...headers, cache: "no-store", mode: "same-origin", redirect: "error", signal: AbortSignal.any([signal, deadline.signal]),
        });
        if (response.status === 403 || response.status === 404) return { outcome: "unavailable" };
        if (!response.ok) return { outcome: "offline", cause: new Error(`Image request failed (${String(response.status)})`) };
        const bytes = new Uint8Array(await response.arrayBuffer());
        const type = promptImageTypeOf(bytes);
        return type === undefined ? { outcome: "unavailable" } : { outcome: "read", image: new Blob([bytes], { type: `image/${type}` }) };
      } catch (error) {
        // The chat asks again while the picture is on the screen.
        return { outcome: "offline", cause: error };
      } finally {
        cancelDeadline();
      }
    },
  };
}
