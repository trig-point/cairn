## Why

Agents find corpus documents through `aidb_search`, and it misses documents an agent needs. The operator asked on 2026-10-03 for a rethink of how the corpus is searched and embedded, "a full BM25 with semantic search, with RRF", before any further tuning of the current code (corpus crew book, decision-70), and on 2026-10-04 ruled that the work is search only, with the embedder on host-a's RTX 5090 (decision-71).

The current engine already fuses a keyword list and a semantic list with Reciprocal Rank Fusion (`packages/corpus-core/src/hybrid.ts`, `searchHybrid`), so this is not a missing feature. It is a weak one, measured on 2026-10-04 at `e6f195ea`:

- The semantic side reads almost none of each document. It embeds one vector per document from the H1 plus the first 8,000 characters (`EMBED_CHARS`), and `bge-small-en-v1.5` then truncates that to 512 tokens, about 2 KB. The corpus had 2,275 documents under `_global` on 2026-10-04 (the live index reported 2,277) with a median size of 12.9 KB; 1,814 of them (80 percent) are longer than the 8,000-character window alone.
- The embedder is the measured lever. On this corpus in June 2026, swapping `bge-small` (384 dimensions) for Qwen3-Embedding-4B on the same 5090 lifted semantic recall@10 on hard, low-word-overlap queries from 0.67 to 1.00, and the same swap won every metric on a 17,348-chunk Acme corpus (AIDB `_global/acme/eng-ai-acceleration/2026-06-23-retrieval-eval-methodology-and-embedder-findings-analysis.md`; CAI-221).
- The keyword side has no stemming, splits `parseUserConfig` into nothing useful, and is rebuilt in memory after every 3-second cache expiry (`packages/core/src/bm25.ts`, `packages/corpus-core/src/corpus.ts` `CACHE_TTL_MS`).
- A scoped query can return fewer hits than asked for, because `path_prefix` and `kind` are applied after fusion keeps only 20 candidates per list.
- Nothing measures it. The only retrieval evaluation lives outside the repository in a June spike (`aidb-hub-tauri/spike/d1-rag`), sized at 611 documents, and the test setup disables the embedder (`vitest.setup.ts` sets `CAIRN_DISABLE_DENSE=1`).

## What Changes

- Search comes in three tiers that a tester picks per machine at install and can change later: `keyword` (the default, runs on any computer with nothing extra installed and loads no model), `local` (a small embedder on the machine's own CPU) and `gpu-node` (one GPU machine in the fleet; host-a in the operator's). The install explains each tier with measured reference numbers, labelled with the corpus they were measured on, and never asks when it has no terminal (decision-76).
- The design folds in the Project-A search work: weighted fusion (plain RRF was the worst configuration in every Project-A comparison), a multi-judge evaluation panel with paired-bootstrap selection, safe query construction for FTS5 (a bare multi-word query matches nothing), a reranker arm scored in the GPU-tier bake-off as research only, and guards against search that reports success while doing less.
- A frozen evaluation set and harness land in the repository first. Every choice is made on its development split; every engine change reports its test split, plus end-to-end search latency, against today's engine.
- In the `gpu-node` tier, the semantic side moves to a stronger open-weights embedder on the embedding node's GPU behind a loopback service, and other machines get query vectors and chunk vectors through two new authorized plane actions. In the `local` tier each machine embeds in process on its CPU. Each tier's model, input templates and dimension are chosen by measurement on the runtime that tier uses: Qwen3-Embedding 0.6B and 4B and one MIT-licensed 2026 model for `gpu-node`, and `bge-small`, Qwen3-Embedding-0.6B and EmbeddingGemma-300m for `local`.
- Documents are indexed as heading-aligned chunks with a context header, or as whole documents, or both, whichever the measurement favours. Each retriever ranks documents by their best chunk before RRF fuses the two lists.
- A long-lived indexer per machine publishes complete index generations atomically. Search reads only published generations and never embeds documents; renames and deletions leave the index with the next generation.
- The keyword side moves to a persisted SQLite FTS5 index (built into Node 22's `node:sqlite`) in two tables: a stemmed one with camelCase expansion and named frontmatter fields, and an unstemmed one so ticket keys and paths match whole.
- In the `gpu-node` tier, when the embedding node or the plane is unreachable, search makes one attempt within its deadline, then answers from the keyword index in the same call and says why. Further fallback machinery is deferred past V1. Every result reports its tier, the engine that answered, its coverage and the generation it read. A query that matches nothing is a normal empty result; readiness and error checks catch a search that succeeds while doing less.
- The engine is built once, in Cairn. Claude Code sessions, which today use a separate aidb-standalone bundle with the same engine, move to Cairn's MCP, which first grows the review and research tools those sessions also use, checked by a generated tool-list comparison.
- The duplicate, label and bridge tools keep their `bge-small` vectors on `local` and `gpu-node` machines until each tool's thresholds are re-measured on the new model; on `keyword` machines they report themselves unavailable instead of loading a model.
- `aidb_search` returns a search id, and a structured per-machine log links each search to the reads that follow it, and real queries are judged into a separate logged slice that is reported but never used to choose.

Not in scope: a step where a model writes an answer from the results (agents are the reader; decision-71), shipping a reranker (the bake-off scores one as research; a serving path would be a follow-up change), installing the embedding service on operating systems other than Windows, and the web reader's in-browser search box (`apps/web/src/features/corpus/aidb-view.tsx`).

This change absorbs the open Phase D2 tickets CAI-221 (embedder upgrade), CAI-194 (5090 as an embed accelerator behind a local fallback), CAI-195 (stronger embedder evaluation) and the search half of CAI-2288.

## Capabilities

### New Capabilities
- `corpus-search`: how agents search the corpus: the keyword index, the semantic index and its embedding service, fusion, degradation, the evaluation gate, and the search log.

### Modified Capabilities
_none_

## Impact

- `packages/corpus-core` (`hybrid.ts`, `embed.ts`, `search.ts`, `vec-store.ts`, `chunk.ts`, `read.ts`, `dedupe.ts`, `labels.ts`, `bridges.ts`, `register-tools.ts`), `packages/mcp` (the tier-aware startup health check), `packages/core/src/bm25.ts`, `packages/contract` (config keys and the two new plane actions), `packages/sidecar` and `packages/connector` (routing, clients and the indexer), `packages/host-service` (the embedding service registration), `packages/cli` (`cairn install` flags, the tier question, uninstall ownership), and a new eval harness under `packages/corpus-core/eval/`.
- `cairn install` gains optional flags and asks only on an interactive terminal, so beta-onboarding's non-interactive `cairn install --role host` and `--role member` scenarios (cross-machine-control-plane) finish unchanged; its uninstall requirement covers the new model artifact, index files and service.
- host-a gains one supervised service, registered through the existing Windows service module (cross-machine-control-plane task 10.1, `packages/host-service`), using GPU memory beside whatever the plane already runs there.
- In the `gpu-node` tier, search from a machine other than the embedding node depends on reaching it for the query embedding; the keyword answer (one bounded attempt, D8) covers the outage. The `keyword` and `local` tiers depend on no other machine.
