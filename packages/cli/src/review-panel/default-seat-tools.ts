import { loadConfig } from "@cairn/contract/config";
import { resolveAidbRoot } from "@cairn/corpus-core/aidb-root";
import { discoverSeatTools, externalToolPath, unofferedSeatTools, type ReviewSeatTools } from "@cairn/critic-harness";

function outsideCheckout(repo: string, paths: readonly string[]): boolean {
  try { for (const path of paths) externalToolPath(repo, path, "Corpus path"); return true; } catch { return false; }
}

/**
 * Tools every review seat is offered when the machine has them: the knowledge base from the
 * installed corpus server. Seats read what is missing from `warnings`: one line for the
 * round record, also written to stderr.
 */
export async function defaultSeatTools(repo: string | undefined, enabled: boolean): Promise<{ tools?: ReviewSeatTools; warnings: string[] }> {
  if (repo === undefined || !enabled) return { warnings: [] };
  let corpus: ReviewSeatTools["corpus"];
  try {
    const config = await loadConfig({ environment: process.env });
    const server = config.connector?.corpusMcpHost?.serverPath;
    const canonical = config.corpus.canonicalNodeId;
    // Seats on both host and members read through the connector relay; the host also checks the authoring folder stays outside the checkout.
    if (server && canonical !== undefined) corpus = canonical === config.daemon.nodeId ? { server, root: resolveAidbRoot(process.env, config) } : { server };
  } catch { /* No usable config: no corpus, and the warning says so. */ }
  // Setup can place the corpus server inside the built checkout; reviewing that checkout drops only the corpus.
  if (corpus && !outsideCheckout(repo, [corpus.server, ...(corpus.root === undefined ? [] : [corpus.root])])) corpus = undefined;
  const tools: ReviewSeatTools = corpus ? { corpus } : {};
  const names = unofferedSeatTools(discoverSeatTools(repo, tools));
  const warnings = names.length === 0 ? [] : [`Review seats are not offered: ${names.join(", ")}`];
  for (const warning of warnings) process.stderr.write(`${warning}\n`);
  return { tools, warnings };
}
