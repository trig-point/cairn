/**
 * A deployment whose config names no corpus.canonicalNodeId has no corpus configured (CAI-2060).
 * That is a state a new install starts in, not a fault, so every surface that meets it (the MCP
 * corpus tools, the sidecar's corpus routes, the corpus screen) says so with this one text.
 */
export const CORPUS_BOOTSTRAP_COMMAND = "cairn corpus init";

export const NO_CORPUS_CONFIGURED_MESSAGE =
  `No corpus is configured for this Cairn deployment. Run \`${CORPUS_BOOTSTRAP_COMMAND}\` on an installed host `
  + "with a private empty repository and the host's corpus key admitted as a write deploy key.";

/** A member learns the corpus machine at admission from its host's sidecar, which reads the value only at startup (CAI-2771). */
export const NO_CORPUS_ON_MEMBER_MESSAGE = "Rerun `cairn install --role host` on the host, then `cairn install --role member` here.";

/** A member is the installer's member role: a connector and no fleet registry of its own. */
export function noCorpusMessageFor(config: Readonly<{ connector?: unknown; sidecar: Readonly<{ fleet?: unknown }> }>): string {
  return config.connector !== undefined && config.sidecar.fleet === undefined ? NO_CORPUS_ON_MEMBER_MESSAGE : NO_CORPUS_CONFIGURED_MESSAGE;
}
