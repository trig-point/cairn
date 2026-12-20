# Tasks

Each task is one PR, or an OPS or SPIKE item with no PR whose Done condition is recorded evidence. Group headings are containers, never tickets. Every choice is made on the development split; every engine PR reports the test split once, against the baseline, with the speed numbers beside it (design D1).

## 1. Measure first

- [ ] 1.1 Evaluation harness in `packages/corpus-core/eval/`: a CLI that runs a named engine configuration over a corpus root and a query set, pins the corpus commit or manifest, query and split digest and label digest in every report, saves rankings so a baseline can be rescored against later labels, scores nDCG@10, capped recall@10, MRR and recall@50 per retriever and fused with each named slice on its own line, and measures end-to-end `aidb_search` p50 and p95 through the MCP; unit tests for each metric against hand-computed values, including a query with more relevant documents than slots and a query with no judged documents
- [ ] 1.2 Chunker: heading-aligned chunks sized by a tokenizer passed in, 15 percent overlap inside long sections, the rendered context header, a version string; tests for fenced headings, oversize sections, documents with no headings and empty documents
- [ ] 1.3 Frozen query set: at least 200 queries with the June spike's 105 in the development split, new fact-level queries, the exact-identifier and deep-passage slices in a test split of at least 30 percent, the judge prompt, and the split file; no labels yet
- [ ] 1.4 Labels and baseline: pool candidates from today's engine and BM25 alone, grade them with a blind panel of three judges from three model families (median of three) only after every judge pair reaches weighted kappa 0.6 on a 120-pair overlap (one replacement of an outlier judge's family, then remeasure; if the rule still fails or a kappa is undefined, no labels are frozen and the kappa table goes to the operator), commit the labels and the additive-judging script, then run today's engine through the harness on the Mac and the host and commit the dated baseline results, speed included

## 2. Model choice

- [x] 2.1 serve each candidate model on the host's 5090 with Ollama, llama-cpp server and one of text-embeddings-inference or vLLM in WSL2 Docker, leaving the CI runner containers and the plane tasks untouched; Done is a recorded table per runtime and model of whether it ran on sm_120, corpus embed time, single-query p50 and p95, and resident GPU memory, and the chosen runtime with its reason (CAI-2376, spike, Done)
- [x] 2.2 Bake-off rig in `packages/corpus-core/eval/`: per-candidate adapters (artifact digest, runtime, tokenizer, query and passage templates, pooling, normalization, truncation with renormalization) and an offline brute-force engine that embeds every chunk and every whole document through the host's runtime from the spike, with the in-memory scan timed at every dimension eligible for selection; adds its unjudged top 10 to the labels by blind judging (CAI-2377, #753, merge 3986ad5b)
- [x] 2.3 query-embedding latency over the plane's network path: from the Mac, send query texts at the 2,000-character query cap over the same Cloudflare route the plane uses to a stand-in endpoint on the host that calls the runtime chosen in 2.1, with and without a 64-chunk passage batch in flight; Done is a recorded p50 and p95 per candidate model, used by 2.5's selection rule (CAI-2378, spike, Done)
- [x] 2.4 `local` CPU adapters in the bake-off rig: in-process adapters (ONNX or llama.cpp) for `bge-small-en-v1.5`, Qwen3-Embedding-0.6B and EmbeddingGemma-300m with the runtime, tokenizer, templates and dimension the `local` tier will use, an engine that ranks with them, their unjudged top 10 added to the labels by blind judging, and a recorded table of full-corpus embed time, single-query p50 and p95, and resident memory per model on the Mac and on one x86 machine without a GPU (CAI-2379, #763, merge 5570fa72)
- [x] 2.5 Provisional model choice: run every candidate, dimension, chunk size and chunked, whole-document or both configuration on the development split, score a Qwen3-Reranker arm over uncapped first-stage pools for the `gpu-node` tier as research only (recorded, not shipped), score the `local` candidates through 2.4's CPU adapters with their latencies, apply the paired-bootstrap selection rule per tier, record the provisional choices and their pinned adapters in `design.md`, and commit the per-tier results file the install reads (corpus name, document and query counts, date, dev numbers); no test-split run (CAI-2380, #792; results file `packages/corpus-core/eval/results/2026-10-08-search-tiers/search-tiers.json`)

## 3. The new index

- [ ] 3.1 FTS5 keyword tables: `fts_text` (Porter; title, meta, headings, body with camelCase expansion) and `fts_exact` (unstemmed, `-_./` as token characters), the named frontmatter fields and exclusions, query construction that tokenizes, quotes and OR-joins terms and never passes raw text to MATCH, inner RRF of the two to one keyword document list, weights and inner k tuned on dev; controls on the Node build the host runs that `fsyncs` finds `fsync`, `CAI-221` does not find `CAI-2210`, a multi-word question finds a document lacking some of its words, and `CAI-2071?` raises no error; test-split numbers for keyword-only against the baseline BM25
- [ ] 3.2 Generation store: SQLite in WAL mode holding keyword rows and vectors per generation keyed by identity and rendered-chunk hash, one pointer row switched atomically, stored-dimension validation on read, deletion of rows no published generation references; tests for an identity mismatch, a wrong stored dimension, a rename, a deletion and a crash between build and publish
- [ ] 3.3 Embedding service on the host: install, start and readiness check for the chosen runtime and model through the Windows service module, bound to 127.0.0.1, reporting resident GPU memory, refused by name when the GPU or the model artifact is missing or its digest differs from the adapter's
- [ ] 3.4 Plane actions `corpus.embed` and `corpus.vectors`: the `corpus.embeddingNodeId` config key, message-table entries and generated schemas, uplink action names and parsers, sidecar routing to the embedding node and the authority table with its totality test, connector advertisement and executor dispatch, explicit size validation on both sides including reply bytes, the adapter digest in every request and reply with a named refusal on mismatch, query requests ahead of queued passage work, the named retryable error when the embedding node has no admitted leg, and the connector protocol bump from 12
- [ ] 3.5 Sidecar clients: a warm query client in the MCP with one query-embedding deadline over connect, hello and reply, read from the adapter (task 2.3's recorded p95), and a passage client in the connector for the indexer; tests for a slow hello, a dropped connection and a reply over the size limit
- [ ] 3.6 Indexer: a long-lived connector component on every machine that indexes that machine's own corpus (authoring tree on the canonical machine, snapshot at its recorded commit elsewhere) with a vector backend chosen by tier (none for `keyword`; for `gpu-node`, the local service on the embedding node and `corpus.vectors` then `corpus.embed` elsewhere; the in-process `local` backend lands in 4.2), and publishes generations after each publish or snapshot refresh, at start, and every 10 minutes while coverage is below 1; tests for an update, a rename, a deletion, a search between a snapshot refresh and the next publish that drops a deleted path and reports it, a reader whose snapshot is behind the host's, a vector missing on one pass and present on the next with no corpus change, a fetch interrupted mid-batch and recovered, and a vector returned under the wrong digest

## 4. Switch search

- [ ] 4.1 Search tier setting and the `keyword` tier: the per-machine `corpus.search.tier` key (`keyword` default, `local`, `gpu-node`), `corpus.embeddingNodeId` read only in `gpu-node`, the `cairn search tier` switch that rebuilds that machine's index, `tier` on every result, and a `keyword` tier that loads and downloads no model: the MCP startup health check made tier-aware, and the duplicate, label and bridge tools kept registered but returning `similarity-unavailable` on `keyword` machines; tests for a machine with no model installed (no model file is opened), a switch mid-flight, and each similarity tool on a `keyword` machine
- [ ] 4.2 `local` tier: the in-process `local` backend in the indexer and the in-process query embedder with the pinned adapter and digest check; tests for a `local` model that fails to load (falls back to `keyword`) and a digest mismatch
- [ ] 4.3 New fused search behind a config key: document-level lists from each retriever, weighted RRF with depth, k and leg weights chosen on dev, scope inside both retrievers, in `gpu-node` one query-embedding attempt within the deadline with the keyword answer and reason in the same call on failure (tests for an unreachable leg, a slow leg and an identity mismatch), `searchMode` per D0's mapping, reason, coverage, generation, corpus state and freshness on every result; measured end-to-end p95 through the MCP and the plane, a dev-only reselection under D3 if the provisional model misses the speed goal, then the single test-split report against the rescored baseline, committed to the per-tier results file
- [ ] 4.4 Search errors and readiness: a user query with no match returns an empty result and is counted in the log; an empty or missing keyword table, or vector set in a tier that stores vectors, for a non-empty corpus is an error detected from counts (a `keyword` machine has no vector set to check); readiness with the no-corpus state, ready at zero documents, and a probe query from a token in the published generation through each enabled retriever; the loaded-artifact digest check on `gpu-node`; not-ready while a model loads with the keyword answer serving; tests for each state and an absent-term query
- [ ] 4.5 Generation read-back: after every build the indexer reads the generation back and checks document count, chunk count and vector coverage against the corpus it indexed before publishing; tests for a build written to the wrong store and a short build
- [ ] 4.6 `index_status` alarms: a published generation older than the corpus state reads serve by more than one sweep interval, and an indexer running code older than the deployed build; a test for each
- [ ] 4.7 Cairn's MCP registers the review and research tool packages beside the corpus tools, with the generated tool list of the aidb-standalone bundle (at the commit Claude sessions run) committed as the reference
- [ ] 4.8 CI tool-list check: fails and names the tool when Cairn's MCP registers fewer tools than the committed reference
- [ ] 4.9 Install integration: optional `--search-tier` on `cairn install`; on an interactive terminal with the flag omitted, the tier question with each tier explained from the committed per-tier results file and labelled with its corpus identity (no numbers, said plainly, when the file is absent), `keyword` on Enter; no question without a terminal; the `local` model download with digest verification; the `gpu-node` member install that finishes with the node unreachable and answers from keyword; the first full build and any full rebuild scheduled at a quiet time (overnight by default), with search answering from keyword until it finishes and the build resuming the next night when it does not finish in one (decision-158); the runbook entry in `docs/wiki/onboarding.md`; acceptance cases for a clean non-interactive host install, a deployment with no corpus, an empty template corpus, and a corpus after bootstrap
- [ ] 4.10 Uninstall: record ownership of the downloaded model artifact, the search index files and the embedding service at install, remove them on uninstall, and name what is left, including a model cache that existed before the install; tests for an owned artifact, a pre-existing shared cache and a service with foreign ownership
- [ ] 4.11 Turn the new engine on by default (replacing the old engine on every tier; the default tier stays `keyword`) when 4.3's test-split numbers beat the baseline and speed meets the goal, with both in the PR body
- [ ] 4.12 deploy to the Mac and the host with the corpus search tier `gpu-node` recorded on both, and repoint Claude Code's `cairn-aidb` to Cairn's MCP build, keeping the old config line for rollback; Done is recorded evidence on each machine of a `hybrid` search with full coverage from a fresh Claude Code session, the tool list matching 4.8's check, a search with `searchMode` `keyword` and reason `embedder-unreachable` on the Mac with the host's service stopped, an `aidb_write` that still lands through the governed path, and the service listening on 127.0.0.1 only

## 5. Search log

- [ ] 5.1 Structured search log: `searchId` on `aidb_search`, optional `search_id` on `aidb_get`, the per-machine JSON log with rotation, the secret scan on query text, and a test that no log line lands in the corpus root or the backup inputs
- [ ] 5.2 Logged slice: a script that proposes queries from the log whose opened document was not in the top 3, for blind judging into a separate logged slice with its own pinned digest, reported on its own line and never used for any choice

## 6. Similarity tools and cleanup

- [ ] 6.1 Re-measure and move `aidb_find_duplicates` to the new model with thresholds measured on it
- [ ] 6.2 Re-measure and move `aidb_suggest_labels` to the new model with thresholds measured on it
- [ ] 6.3 Re-measure and move `aidb_suggest_bridges` to the new model with thresholds measured on it
- [ ] 6.4 Remove the old `bge-small` index and the fastembed dependency once 6.1, 6.2 and 6.3 have merged, keeping any runtime or artifact a chosen `local` adapter still loads
- [ ] 6.5 Remove the old search engine and its config key one release after 4.11

## 7. Today's engine until the cutover

- [ ] 7.1 Today's dense model (`bge-small-en-v1.5`, used by `aidb_search` and the three similarity tools until 6.4) loads from a pinned source with every file's SHA-256 checked before use against digests committed in this repository, never read from the download source: fastembed-js 3.0.0 if it fetches this model from a reachable, versioned source, otherwise the Hugging Face Hub export at a pinned revision; a failed download or a hash mismatch is a named error, and a fixed input embeds to the same vector as the cached model, so existing indexes stay valid; tests for an empty cache, a wrong hash, an unreachable source and parity with a fixture vector
- [ ] 7.2 Today's engine says when it runs keyword-only because dense search is unavailable: the mode on every `aidb_search` result and, on every keyword-only result, its reason as a code and one plain line, the three similarity tools refusing with that reason, the MCP startup health check failing with it, and the web plane showing it where corpus status appears; none of these appear with the model loaded; a test for each

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "1.2", "ticket": null, "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "mutation" },
    { "task": "1.3", "ticket": null, "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "none" },
    { "task": "1.4", "ticket": null, "noPr": null, "dependsOn": ["1.3"], "complexity": "standard", "gate": "mutation" },
    { "task": "2.1", "ticket": null, "noPr": "SPIKE", "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.2", "ticket": null, "noPr": null, "dependsOn": ["1.4", "2.1", "1.2"], "complexity": "standard", "gate": "mutation" },
    { "task": "2.3", "ticket": null, "noPr": "SPIKE", "dependsOn": ["2.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.4", "ticket": null, "noPr": null, "dependsOn": ["2.2"], "complexity": "standard", "gate": "mutation" },
    { "task": "2.5", "ticket": null, "noPr": null, "dependsOn": ["2.2", "2.3", "2.4"], "complexity": "judgment", "gate": "none" },
    { "task": "3.1", "ticket": null, "noPr": null, "dependsOn": ["1.4", "1.2"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.2", "ticket": null, "noPr": null, "dependsOn": ["1.2"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.3", "ticket": null, "noPr": null, "dependsOn": ["2.5"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.4", "ticket": null, "noPr": null, "dependsOn": ["3.2", "3.3"], "complexity": "judgment", "gate": "mutation" },
    { "task": "3.5", "ticket": null, "noPr": null, "dependsOn": ["3.4"], "complexity": "standard", "gate": "mutation" },
    { "task": "3.6", "ticket": null, "noPr": null, "dependsOn": ["3.1", "3.2", "3.5"], "complexity": "judgment", "gate": "mutation" },
    { "task": "4.1", "ticket": null, "noPr": null, "dependsOn": ["3.6"], "complexity": "standard", "gate": "mutation" },
    { "task": "4.2", "ticket": null, "noPr": null, "dependsOn": ["2.5", "4.1"], "complexity": "standard", "gate": "mutation" },
    { "task": "4.3", "ticket": null, "noPr": null, "dependsOn": ["2.5", "3.6", "4.1", "4.2"], "complexity": "judgment", "gate": "mutation" },
    { "task": "4.4", "ticket": null, "noPr": null, "dependsOn": ["4.3"], "complexity": "standard", "gate": "mutation" },
    { "task": "4.5", "ticket": null, "noPr": null, "dependsOn": ["3.6"], "complexity": "standard", "gate": "mutation" },
    { "task": "4.6", "ticket": null, "noPr": null, "dependsOn": ["3.6"], "complexity": "standard", "gate": "mutation" },
    { "task": "4.7", "ticket": null, "noPr": null, "dependsOn": ["4.3"], "complexity": "standard", "gate": "mutation" },
    { "task": "4.8", "ticket": null, "noPr": null, "dependsOn": ["4.7"], "complexity": "standard", "gate": "mutation" },
    { "task": "4.9", "ticket": null, "noPr": null, "dependsOn": ["4.2", "4.4"], "complexity": "standard", "gate": "mutation" },
    { "task": "4.10", "ticket": null, "noPr": null, "dependsOn": ["3.3", "4.9"], "complexity": "standard", "gate": "mutation" },
    { "task": "4.11", "ticket": null, "noPr": null, "dependsOn": ["4.4", "4.5", "4.6", "4.8"], "complexity": "mechanical", "gate": "mutation" },
    { "task": "4.12", "ticket": null, "noPr": "OPS", "dependsOn": ["4.10", "4.11"], "complexity": "standard", "gate": "none" },
    { "task": "5.1", "ticket": null, "noPr": null, "dependsOn": ["4.3"], "complexity": "standard", "gate": "mutation" },
    { "task": "5.2", "ticket": null, "noPr": null, "dependsOn": ["5.1", "1.4"], "complexity": "standard", "gate": "mutation" },
    { "task": "6.1", "ticket": null, "noPr": null, "dependsOn": ["4.12"], "complexity": "judgment", "gate": "mutation" },
    { "task": "6.2", "ticket": null, "noPr": null, "dependsOn": ["4.12"], "complexity": "judgment", "gate": "mutation" },
    { "task": "6.3", "ticket": null, "noPr": null, "dependsOn": ["4.12"], "complexity": "judgment", "gate": "mutation" },
    { "task": "6.4", "ticket": null, "noPr": null, "dependsOn": ["6.1", "6.2", "6.3"], "complexity": "mechanical", "gate": "mutation" },
    { "task": "6.5", "ticket": null, "noPr": null, "dependsOn": ["4.12"], "complexity": "mechanical", "gate": "mutation" },
    { "task": "7.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" },
    { "task": "7.2", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "mutation" }
  ]
}
```
