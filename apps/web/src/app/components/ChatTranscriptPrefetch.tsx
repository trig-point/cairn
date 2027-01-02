import { useEffect } from "react";

import { browserChatClock, chatTranscriptCacheFor, chatTranscriptListing, useChatTranscriptTransport } from "../../features/chat/index.ts";
import { prefetchedOrchestrators, useFleetSnapshot } from "../../features/fleet/index.ts";
import { useChatRefreshInterval } from "../../features/settings/index.ts";

/**
 * Keeps the chat transcript cache in step with the fleet from the moment the app opens: every
 * director and orchestrator is read at once and kept current, and a killed, closed or cleared session leaves.
 */
export function ChatTranscriptPrefetch(): null {
  const { data: snapshot } = useFleetSnapshot();
  const transport = useChatTranscriptTransport();
  const { interval } = useChatRefreshInterval();
  const cache = chatTranscriptCacheFor(transport, browserChatClock, interval);
  useEffect(() => {
    // While the page's socket is down the fleet it reports is stale, so it judges nothing gone.
    if (snapshot === undefined || snapshot.transport.state !== "live") {
      return;
    }
    cache.sync(chatTranscriptListing(snapshot.agents, snapshot.feeds, prefetchedOrchestrators(snapshot.agents)));
  }, [cache, snapshot]);
  return null;
}
