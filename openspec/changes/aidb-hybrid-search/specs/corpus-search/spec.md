## ADDED Requirements

### Requirement: Search works on any computer, and a tester chooses its tier
Search SHALL offer three tiers, `keyword`, `local` and `gpu-node`, set per machine at install (`keyword` by default) and changeable later. A machine in the `keyword` tier MUST load and download no embedding model, for search or for any other corpus tool. Every search result SHALL carry the machine's configured `tier` and a `searchMode` naming the engine that answered: `hybrid` for `gpu-node`, `hybrid-local` for `local`, `keyword` for the keyword tier or a fallback to it, and `regex` unchanged.

#### Scenario: Laptop with nothing extra installed
- **WHEN** a tester installs Cairn on a laptop with no GPU and accepts the default tier
- **THEN** search answers from the keyword index, no embedding model is downloaded or loaded by any corpus tool, every result carries `tier` `keyword` and `searchMode` `keyword`, and the duplicate, label and bridge tools return `similarity-unavailable` naming the tier

#### Scenario: Member joins while the GPU machine is off
- **WHEN** a tester installs a member machine with the `gpu-node` tier and the embedding node cannot answer a real query
- **THEN** the install finishes, names the embedding node as unreachable, reports search as answering from `keyword`, and reports the GPU path ready only after a real query is answered

#### Scenario: Tier changed later
- **WHEN** a tester switches a deployment from `keyword` to `local`
- **THEN** the indexer builds a `local` generation, search keeps answering from the keyword index until that generation is published, and results then carry `tier` `local` and `searchMode` `hybrid-local`

### Requirement: Natural-language and punctuated queries reach the keyword index
A query SHALL be tokenized and its terms quoted and OR-joined before it reaches the keyword index; raw query text MUST NOT be passed to the full-text matcher.

#### Scenario: A question in plain words
- **WHEN** an agent searches for "how does the publisher make writes durable" and one document contains "publisher" and "durable" but not every word
- **THEN** that document is returned by the keyword retriever

#### Scenario: Punctuation in the query
- **WHEN** an agent searches for `CAI-2071?`
- **THEN** the search returns results for `CAI-2071` and raises no syntax error

### Requirement: Search does not report success while doing less
A user query that matches nothing SHALL return a normal empty result and be counted in the search log with its generation; an empty or missing keyword table, or in a tier that stores vectors an empty or missing vector set, for a corpus whose counts are non-empty SHALL be reported as an error, detected from the counts; a `keyword`-tier machine has no vector set to check. Readiness SHALL report beta-onboarding's no-corpus state when no corpus is configured, SHALL be ready at zero documents for an empty corpus, and otherwise SHALL require a probe query built from a token of a document in the published generation to return that document through each retriever the tier enables; in the `gpu-node` tier it SHALL also check the loaded model artifact's digest against the adapter. Every generation build SHALL be read back and checked against the corpus's document and chunk counts before it is published. `index_status` SHALL raise an alarm when the published generation is older than the corpus state reads serve by more than one sweep interval, and when the indexer runs code older than the deployed build. Tests SHALL compare vectors by cosine, never byte equality, and vectors from different runtimes MUST NOT be reused without a measured cosine floor.

#### Scenario: A query for an absent term
- **WHEN** an agent searches a non-empty corpus for a term no document contains
- **THEN** search returns an empty result with no error, and the search log counts the zero

#### Scenario: Fresh deployment with no corpus
- **WHEN** a tester installs a host with no corpus configured
- **THEN** the install finishes and search reports the no-corpus state, not "not ready" and not an error

#### Scenario: Empty table behind a non-empty corpus
- **WHEN** the corpus counts report documents but the published generation's keyword table is empty
- **THEN** readiness fails naming the empty generation, and search reports the error with the generation and identity

#### Scenario: Empty vector table behind a healthy service
- **WHEN** a `gpu-node` machine's embedding service is up but the published generation holds no vectors for a non-empty corpus
- **THEN** readiness fails naming the empty generation, and search answers `keyword` with a reason

#### Scenario: Model still loading
- **WHEN** the embedding node's model is still loading
- **THEN** readiness reports not ready without timing out, and searches answer `keyword` in the same call

### Requirement: Search quality and speed are measured on a frozen set, choices on dev, confirmation on test
The repository SHALL hold a frozen query set with graded labels, split into a development split and a test split of at least 30 percent, and a harness that reports nDCG@10, capped recall@10, MRR and recall@50 for keyword, semantic-only and fused search, the exact-identifier and deep-passage slices on their own lines, and end-to-end `aidb_search` p50 and p95. Every tuning choice MUST be made on the development split. A pull request that changes ranking, chunking, tokenizing, the embedding model or fusion MUST report the test split and the speed numbers for its engine and for the recorded baseline.

#### Scenario: Larger model must prove a gain
- **WHEN** a larger embedding model scores higher than the incumbent on the development split, but the lower bound of its paired 95 percent interval on nDCG@10 gain is at or below zero
- **THEN** the incumbent is kept

#### Scenario: Engine change reports its numbers
- **WHEN** a pull request changes how `aidb_search` ranks results
- **THEN** its body carries the test-split nDCG@10, capped recall@10, MRR, both slices and the p50 and p95 latency for the changed engine and the baseline, produced by the harness at the PR's head

#### Scenario: Labels are never regraded to suit an engine
- **WHEN** a new engine returns a document no label covers in a test query's top 10
- **THEN** that pair is judged blind and added, and no existing label changes

### Requirement: Search never embeds the corpus
A search call SHALL embed at most its own query text, and never in the `keyword` tier. Chunk vectors SHALL come from the machine's tier and never from the search path: none in `keyword`; that machine's indexer, in process, with the `local` adapter in `local`; and in `gpu-node`, the embedding service on the configured embedding node, from text the requesting machine's indexer sends or that node's own indexer reads. The only other embedding is the local `bge-small` index the similarity tools keep on `local` and `gpu-node` machines until they move.

#### Scenario: First search after a restart
- **WHEN** the corpus MCP restarts and an agent searches
- **THEN** the search answers from the last published generation with no document embedding on the call

### Requirement: Search reads only complete, published generations
Each machine's indexer SHALL build a generation of keyword rows and vectors for one corpus state and publish it with one atomic switch. Search MUST read only the last published generation, and rows MUST be deleted only after a generation that no longer references them is published.

#### Scenario: Document renamed
- **WHEN** a document is renamed and the indexer publishes the next generation
- **THEN** search returns it under its new path only; before that publish, search omits the old path because its file no longer exists, reports one dropped hit, and says its generation is behind

#### Scenario: Crash during a build
- **WHEN** the indexer exits after writing part of a new generation and before publishing it
- **THEN** search keeps answering from the previous generation, and the next start discards the partial one

### Requirement: Search and read on one machine share a corpus, and search says when it lags
Each machine's index SHALL be built from the corpus that machine's reads serve. Every search result MUST carry the generation's corpus state and the same freshness readout `aidb_get` gives. When the published generation is behind the corpus state reads now serve, the result MUST say so, and MUST NOT return a path that no longer exists in that corpus.

#### Scenario: Snapshot refreshed, generation not yet rebuilt
- **WHEN** a machine's snapshot moves to a commit that deletes a document, and an agent searches before the indexer publishes the matching generation
- **THEN** the deleted document is not returned, the result reports one dropped hit and that its generation is behind, and `aidb_get` on that path fails as it would without search

#### Scenario: Reader behind the canonical machine
- **WHEN** the Mac's snapshot is two commits behind host-a's corpus and an agent on the Mac searches
- **THEN** the results come from the Mac's snapshot commit, the result names that commit, and the freshness readout says the snapshot is behind, exactly as `aidb_get` on the Mac would

### Requirement: Missing vectors are retried until present
In every tier that stores vectors, a chunk whose vector was unavailable on one indexer pass SHALL be requested again on later passes even when the corpus has not changed, and a pass that fills it SHALL publish a new generation.

#### Scenario: Vector arrives after the reader's pass
- **WHEN** a `gpu-node` reader's pass finds no vector for a chunk, and the embedding node computes it afterwards, with no corpus change on the reader
- **THEN** a later pass on the reader fetches it and publishes a generation whose coverage includes it

### Requirement: An index never mixes embedding configurations
Stored vectors SHALL carry the index identity (model artifact digest, runtime, tokenizer, templates, pooling, normalization, stored dimension, chunker version, canonicalizer and frontmatter policy, keyword schema version). Search MUST NOT rank vectors whose identity differs from the configured one, and a vector whose stored length differs from its identity's dimension MUST be refused.

#### Scenario: Configuration changed, vectors not rebuilt
- **WHEN** the configured identity differs from the published generation's
- **THEN** search answers `keyword` with reason `index-identity-mismatch` until a generation with the configured identity is published

### Requirement: An unreachable embedding node costs one bounded attempt
When the query embedding is unavailable, search SHALL make one attempt within the query-embedding deadline and then answer from the keyword index in the same call, with `searchMode` `keyword` and a reason naming the cause. The keyword answer MUST NOT embed passages on the search path. Every result MUST carry the generation and the snapshot commit it read, and, in tiers that store vectors, its semantic coverage.

#### Scenario: Laptop off the plane
- **WHEN** an agent on a `gpu-node` Mac searches while the Mac has no plane leg
- **THEN** results return in the same call, within the query-embedding deadline plus keyword time, with `searchMode` `keyword` and the reason `embedder-unreachable`

#### Scenario: Partial coverage is labelled
- **WHEN** a search on a machine whose tier stores vectors runs while some in-scope chunks have no vector in the published generation
- **THEN** the result reports a semantic coverage below 1

### Requirement: Fusion ranks documents
Each retriever SHALL rank unique documents by their best chunk before fusion, and `path_prefix` and `kind` SHALL be applied inside both retrievers before ranking.

#### Scenario: One long document matches everywhere
- **WHEN** one document has 40 chunks that each match a query moderately
- **THEN** it occupies one rank in each retriever's list, and the other matching documents keep their ranks

#### Scenario: Narrow prefix
- **WHEN** an agent searches with a `path_prefix` under which 15 documents match, and asks for 10
- **THEN** 10 results are returned, all under the prefix

### Requirement: Exact identifiers match whole
The keyword index SHALL hold paths, ticket keys and code identifiers in an unstemmed table separate from the stemmed one, so a query for one matches the document containing it verbatim.

#### Scenario: Ticket key
- **WHEN** an agent searches for `CAI-2071`
- **THEN** documents containing `CAI-2071` rank above documents containing only `CAI` or `2071`

### Requirement: The embedding service is reachable only through the plane
In the `gpu-node` tier, the embedding service on the embedding node SHALL listen on loopback only. Other machines MUST reach it only through the authorized `corpus.embed` and `corpus.vectors` actions, with their size limits and deadline. Every request and reply MUST name the adapter digest, and a reply under a different digest MUST be refused.

#### Scenario: No LAN listener
- **WHEN** the embedding service is installed and running on the embedding node
- **THEN** that machine's listening sockets show it bound to 127.0.0.1 only

### Requirement: Search is logged on the machine that served it
Each search SHALL return a `searchId` and append one structured record to a size-rotated log under the connector state root; an `aidb_get` given that id SHALL be logged with it and the document's rank. The log MUST NOT be written into the corpus or its backup, and a query the secret scan flags MUST be logged only as its hash.

#### Scenario: A search and the read that follows
- **WHEN** an agent searches and then calls `aidb_get` on the third result with the `searchId`
- **THEN** the log holds the search record and a read record carrying that `searchId` and rank 3

### Requirement: Claude sessions keep every tool through the cutover
Cairn's MCP SHALL be the host Claude Code sessions use after the cutover, and SHALL register every tool the aidb-standalone bundle registers today, checked by a generated tool-list comparison in CI.

#### Scenario: Tool removed by accident
- **WHEN** a change to the new host drops a tool the old host registered
- **THEN** the CI tool-list check fails and names the missing tool

### Requirement: Similarity thresholds move only with a re-measurement
`aidb_find_duplicates`, `aidb_suggest_labels` and `aidb_suggest_bridges` SHALL use vectors from the model their thresholds were measured on: local `bge-small` vectors while they remain on that model, and the published new-engine generation's vectors after their move, computing nothing themselves. Each tool's move to another model MUST carry a re-measurement of its own thresholds.

#### Scenario: Search switches model
- **WHEN** `aidb_search` moves to the new embedding model
- **THEN** the duplicate, label and bridge tools return the same results as before for an unchanged corpus on `local` and `gpu-node` machines

### Requirement: The install sets the search tier without breaking the non-interactive install
`cairn install` SHALL take an optional `--search-tier` flag. When `--search-tier` is omitted and standard input is an interactive terminal, the install SHALL ask which tier, explaining each with the reference numbers from the committed per-tier results file labelled with that corpus's name, size, query count and date, and default to `keyword`; without a terminal it MUST NOT ask and SHALL use `keyword`. When no results file is present it SHALL show no numbers and say so. Choosing `local` SHALL download the pinned model artifact and verify its digest, failing by name on a mismatch. Uninstall SHALL remove the model artifact, search index files and embedding service the install recorded as its own, and SHALL name anything it leaves, including a model cache that existed before the install.

#### Scenario: Non-interactive host install
- **WHEN** `cairn install --role host` runs with no terminal and no `--search-tier`
- **THEN** it finishes without asking and writes `corpus.search.tier` `keyword`

#### Scenario: Uninstall with a shared model cache
- **WHEN** a tester uninstalls a `local`-tier machine whose model cache existed before the install
- **THEN** the search index files and the downloaded artifact the install recorded are removed, and the report names the pre-existing cache as left in place
