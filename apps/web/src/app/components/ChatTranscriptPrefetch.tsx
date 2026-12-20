import { useEffect } from "react";

import { browserChatClock, chatTranscriptCacheFor, chatTranscriptListing, useChatTranscriptTransport } from "../../features/chat/index.ts";
import { groupAgents, useFleetSnapshot } from "../../features/fleet/index.ts";
import { useChatRefreshInterval } from "../../features/settings/index.ts";

/**
 * Keeps the chat transcript cache in step with the fleet from the moment the app opens: the rail's
 * orchestrators are read at once and kept current, and a killed, closed or cleared session leaves.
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
    const orchestrators = groupAgents(snapshot.agents).flatMap((group) =>
      group.orchestrator === null || group.orchestrator.isParentStub === true ? [] : [group.orchestrator]);
    cache.sync(chatTranscriptListing(snapshot.agents, snapshot.feeds, orchestrators));
  }, [cache, snapshot]);
  return null;
}
