import type { CorpusInboxPort } from "./inbox-port.ts";
import type { CairnConfig } from "@cairn/contract/config";

type InboxContext = Readonly<{ environment: NodeJS.ProcessEnv; config: CairnConfig }>;

async function loadCanonicalCorpusInbox(context?: InboxContext): Promise<CorpusInboxPort> {
  // Imported only here, so a connector that is not the canonical publisher never loads node:sqlite.
  return (await import("./inbox-factory.ts")).createCanonicalCorpusInbox(context?.environment ?? process.env, context?.config);
}

/**
 * The inbox port for the node the config names canonical, and undefined on every other node. A publisher
 * configured on a node the config does not name is a misconfiguration, so that connector offers no inbox.
 */
export async function canonicalCorpusInbox(
  canonicalNodeId: string | undefined,
  nodeId: string,
  load: (context?: InboxContext) => Promise<CorpusInboxPort> = loadCanonicalCorpusInbox,
  context?: InboxContext,
): Promise<CorpusInboxPort | undefined> {
  return canonicalNodeId === nodeId ? await load(context) : undefined;
}
