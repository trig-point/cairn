import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { CORPUS_BOOTSTRAP_COMMAND } from "@cairn/contract";

/*
 * A deployment with no corpus configured is a state a new install starts in, so the corpus routes
 * show this rather than an error, an empty tree or a connection failure (CAI-2060).
 */
export function NoCorpusConfigured(): React.JSX.Element {
  return (
    <section
      data-walk="corpus-no-corpus"
      aria-labelledby="corpus-no-corpus-heading"
      className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-8 text-center"
    >
      <h1 id="corpus-no-corpus-heading" className="text-step-1 text-ink">
        No corpus is configured
      </h1>
      <p className="max-w-prose text-sm text-muted-foreground">
        This {PRODUCT_NAME} deployment names no corpus, so there are no documents to browse. The fleet and
        its agents run as usual.
      </p>
      <p className="max-w-prose text-sm text-muted-foreground">
        To create one, run <code className="font-mono text-ink">{CORPUS_BOOTSTRAP_COMMAND}</code> on
        an installed host with a private empty repository and the host&apos;s corpus key admitted as a write deploy key.
      </p>
    </section>
  );
}
