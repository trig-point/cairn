import type { CairnConfig } from "@cairn/contract/config";
import { resolveAidbRoot } from "@cairn/corpus-core/aidb-root";
import { InProcessCorpusInbox } from "./inbox.ts";
import type { CorpusInboxPort } from "./inbox-port.ts";

/**
 * The canonical machine's inbox, on the same root the spawned publisher resolves from the same
 * environment, so a promote reads the inbox a write just staged into.
 */
export function createCanonicalCorpusInbox(
  environment: NodeJS.ProcessEnv = process.env,
  config?: CairnConfig,
): CorpusInboxPort {
  return new InProcessCorpusInbox({
    root: resolveAidbRoot(environment, config),
  });
}
