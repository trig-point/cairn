# Search evaluation harness

This harness gates every `aidb_search` engine change (openspec `aidb-hybrid-search`, design D1). It runs a named engine configuration over a corpus root and a query set, then writes a dated results report. The report saves the top 50 per retriever, so the run can be rescored later when more labels exist.

CI does not run it, because the corpus is private and judging needs the network. The unit tests for the metrics, loaders and checks do run in the package suite (`pnpm --filter @cairn/corpus-core test`).

## Commands

```
pnpm --filter @cairn/corpus-core eval run \
  --corpus <absolute-corpus-folder> --queries queries.jsonl [--labels labels.jsonl] \
  [--engine today] [--split dev|test|all] [--latency-repeats 1] [--warmup-timeout-ms 900000] --out-dir <dir>

pnpm --filter @cairn/corpus-core eval rescore --run <report.json> --labels labels.jsonl --out-dir <dir>
```

Use the host's saved `corpus.authoringRoot` from the Cairn install config (`${XDG_CONFIG_HOME:-$HOME/.config}/cairn/config.json`), which matches `canonical.authoringRoot` in the publisher config. The evaluation command requires `--corpus`; it has no personal folder default. Runtime database enrichment reads `corpus.databasePath` from the same install config unless `CAIRN_DB_PATH` is explicitly set. Missing runtime path settings report the key and config file.

`run` writes `<date>-<time>Z-<engine>-<split>.json` and a `.md` file with the same numbers. `rescore` reruns the metrics over a saved report's rankings with a newer labels file and writes `...-rescore.json` and `.md`. A baseline and a new engine rescored with one labels file share one label digest, so they have the same denominators and ideal rankings. `rescore` refuses a saved report in which a listed retriever lacks a ranking for some query, a ranking repeats a path, or a ranking is deeper than 50 (`INVALID_RUN_FILE`). It also refuses labels for a query id missing from the run's query file, all splits included (`UNKNOWN_LABEL_QUERY`). Labels for the run's other split are counted, not refused. Neither command overwrites an existing file.

The split defaults to `dev`. Make every tuning choice on dev, and run test once per final report (D1).

## Engine configurations

Defined in `engines.ts`. Later tasks add engines there.

| Name | Retrievers | Embedding | MCP search mode |
|---|---|---|---|
| `today` | keyword, semantic, fused | `bge-small-en-v1.5`, 384d | `hybrid` |
| `today-keyword` | keyword | none | `keyword-only` (host runs with `CAIRN_DISABLE_DENSE=1`) |

Today's engine is ranked in process from the functions `read.ts` `searchHybrid` uses: BM25 sorted by score and then mtime, whole-document dense ranking, and `rrfFuseScored`. The tool itself returns only the fused top 20 and exposes no per-retriever view, so the in-process ranking is the only way to get one. The fused list holds at most 40 documents, since it is the union of two top-20 lists.

## Input formats

Both files are JSON Lines: one object per line, with blank lines ignored. Unknown keys are refused, so a typo fails instead of being ignored.

Query set (`queries.jsonl`):

```
{"id": "q-017", "query": "which ticket moved the vector cache to WAL", "split": "dev", "tags": ["hard"]}
{"id": "q-018", "query": "CAI-221", "split": "test", "tags": ["exact-identifier", "easy"]}
```

- `id`: unique; letters, digits, `.`, `_`, `-`.
- `query`: non-empty text.
- `split`: `dev` or `test`.
- `tags` (optional): lowercase kebab-case slice names, for example `exact-identifier`, `deep-passage`, `easy`, `hard`. Each tag is scored on its own line.
- `note` (optional): free text, not part of the query digest.

Labels (`labels.jsonl`):

```
{"query_id": "q-017", "doc": "_global/personal/cairn/2026-05-20-wal-notes.md", "grade": 2}
```

- `query_id`: must name a query in the query set (a `run` refuses unknown ids).
- `doc`: a corpus-relative `.md` path with forward slashes.
- `judges` (optional): the judge seats whose grades formed the label, as `labeling labels` writes it. It is not part of the label digest.
- `grade`: `0` (not relevant), `1` (relevant context) or `2` (answers the query).
- A second row for the same query and document is refused, because labels are additive and never re-graded.

Every malformed or empty input fails with a named code (`EMPTY_QUERY_SET`, `MALFORMED_LINE`, `INVALID_QUERY`, `DUPLICATE_LABEL`, and the others in `errors.ts`) and gives the file and line.

## What a report pins

- Corpus: a SHA-256 manifest over every document the corpus loader serves (path and content hash), plus the git commit and dirty flag when the root is a repository. The manifest is authoritative. The run pins it at start and end and refuses if it changed.
- Queries: a digest over the selected queries (id, split, text, sorted tags) and the split selection, independent of line order.
- Labels: a digest over the sorted label rows, or `null` when the run had no labels file.

## Metrics

Per retriever (keyword, semantic, fused), on one line for all queries, one per split when `--split all`, and one per tag:

- nDCG@10, with gain `2^grade - 1` and discount `log2(rank + 1)`. The ideal ranking comes from every judged document for the query.
- Capped recall@10: relevant found in the top 10, divided by `min(10, relevant)`.
- MRR: the reciprocal rank of the first relevant document in the saved top 50, or 0 when none appears.
- Recall@50: relevant found in the top 50, divided by all relevant.

A document is relevant at grade 1 or 2, and an unjudged document counts as grade 0. A query with no label rows is reported as `unjudged`. A query whose labels are all grade 0 is reported as `no-relevant`. Neither is averaged in as a zero, and each slice line gives the counts. Each line also counts unjudged documents in the top 10, which are the candidates for additive judging.

## Checks a run makes before it writes a report

- The corpus has documents (`EMPTY_INDEX`), and the engine loaded the same number the pin counted.
- Each enabled retriever returned hits for at least one query (`RETRIEVER_RETURNED_NOTHING`). A zero for a single query is a correct answer.
- Every stored vector has the configured dimension, and the vectors cover every document (`EMBEDDING_MISMATCH`, `EMPTY_INDEX`).
- The cached vectors came from the configured model. The vector store records no model, so the run re-embeds the first 5 documents (by path) with the live embedder and requires cosine 0.999 or above against each cached vector, the floor for the same runtime and model artifact (design D12). The report records the minimum cosine. A zero vector counts as cosine 0, and a probed document with no loaded body refuses (`EMBEDDING_MISMATCH`, `EMBEDDER_UNAVAILABLE`, `PROBE_DOCUMENT_MISSING`).
- The spawned MCP's `index_status` reports the expected engine (`hybrid` or `bm25`) and, when vectors are expected, an enabled embedder. Its model and dimension lines are constants in the code, so the run does not treat them as evidence.
- Every timed `aidb_search` answer names the read root `canonical-authoring (AIDB_ROOT)` (so it served the evaluated corpus), is in the expected search mode, and ranks exactly the top 20 of the in-process ranking (`MCP_READ_ROOT_MISMATCH`, `SEARCH_MODE_MISMATCH`, `MCP_RANKING_MISMATCH`). This ties the per-retriever numbers to what agents are actually served.

## Speed

`aidb_search` p50 and p95 are measured end to end through the real corpus MCP over stdio. The run spawns the built `packages/mcp` server (`packages/mcp/dist/server.mjs`; build it first with `pnpm turbo run build --filter=@cairn/mcp`, or the run fails with `MCP_SERVER_MISSING`). It gives the server a scratch Cairn config naming this machine the canonical corpus node, and sets `AIDB_ROOT` to the evaluated corpus, so each call pays the server's own config load and read-root resolution. Calls use the tool's default limit of 20, and the report records the server's version from the MCP handshake. The first call is a cold start: it loads the corpus and, in hybrid mode, the model and the dense index. Its time is reported separately and is not sampled. It has its own bound, `--warmup-timeout-ms` (default 15 minutes), because a cold hybrid call over the full corpus outlasted the SDK's 60 s default on a loaded machine; when that bound expires the run fails with `MCP_WARMUP_TIMEOUT`. Without a loaded model a hybrid run stops after 15 s with `SEARCH_MODE_MISMATCH`; start it again when the model is there. Each timed call keeps a 60 s bound and fails with `MCP_SEARCH_TIMEOUT`. A later call also reloads the corpus whenever the 3 s corpus cache has expired, as it would in production. Percentiles are nearest-rank. `--latency-repeats N` times each query N times.

## Labeling (task 1.4)

`labeling.ts` builds the judging pool, grades it with judge seats and turns three seats' grades into labels. The seats are `claude` (Opus), `sonnet` (`claude-sonnet-5-6` at high effort), `codex`, `grok` and `muse` (Muse Spark 1.3 over Meta's API, standard tier, high effort); `--seats` names the ones to run and `--judges` the three whose grades make the labels. The runner follows the contract in `queries/judge-prompt-v1.md`.

```
pnpm --filter @cairn/corpus-core labeling pool --today <today run.json> --keyword <today-keyword run.json> --corpus <root> --out pool.json
pnpm --filter @cairn/corpus-core labeling overlap --pool pool.json --seed <seed> --out overlap.json
pnpm --filter @cairn/corpus-core labeling judge --pool <pool or overlap> --corpus <root> --prompt queries/judge-prompt-v2.md \
  --grades grades.jsonl --log calls.jsonl --codex-provider <toml> [--muse-endpoint <url>] --seats sonnet,codex,muse [--concurrency sonnet=2,codex=4,muse=4]
pnpm --filter @cairn/corpus-core labeling agreement --pool overlap.json --grades grades.jsonl --prompt-version v2 --seats sonnet,codex,muse
pnpm --filter @cairn/corpus-core labeling calls --log calls.jsonl
pnpm --filter @cairn/corpus-core labeling tiebreak --pool pool.json --grades grades.jsonl --log calls.jsonl --prompt-version v2 --judges sonnet,codex --out tiebreak-pool.json
pnpm --filter @cairn/corpus-core labeling labels --pool pool.json --grades grades.jsonl --prompt-version v2 --judges sonnet,codex,muse --out labels.jsonl
```

- Pool: for each query, the top 20 of today's fused ranking and the top 20 of BM25 alone (`today-keyword`), deduplicated, with each source's rank kept. Both runs must share a corpus manifest and a query digest, and the corpus given must match.
- Overlap: 120 pairs in equal thirds by best pool rank (1 to 3, 4 to 10, 11 to 20). Within each third, the pairs with the smallest SHA-256 of `seed`, query id and path are taken.
- Judging: one call per query, document and seat, with the whole document. A call fails and is retried, and never stored, when the answer is not exactly the JSON object, or when a grade of 1 or 2 has an empty quote or one not found in the text or path once whitespace is collapsed. A length refusal is not retried (`DOCUMENT_TOO_LONG`). A seat that rate-limits five calls in a row stops. Grades are appended to `grades.jsonl` with the seat, model, prompt version and digest, time and settings. A stored (query, document, seat, prompt version) is never asked for again, so rerunning the same command resumes, and a second grade for one is refused (`DUPLICATE_GRADE`). A new prompt version grades again beside the old grades, which stay. Every call, failed or not, goes to the call log with its time, token use and, for Claude, plan utilization.
- No tools: each seat starts in its own empty directory outside every checkout and the corpus. Claude runs with `--tools ""`, no MCP servers, no user settings and hooks disabled (a user Stop hook that fails closed makes the model answer the hook instead of the prompt); each grade records the model id the result's `modelUsage` names, as `served_model`. Codex runs under a scratch `CODEX_HOME` that links the login and names only the model provider (so no MCP servers), with every tool feature disabled on the command line; its code-mode `exec` stays listed to the model but fails closed. grok runs under a scratch `GROK_HOME` that links the login with Claude, Codex and Cursor compat sources off, and has every built-in tool removed. Both get an empty `HOME`, because grok loads Claude's plugins and their MCP servers from there, and Codex the user's skills. `--codex-provider` names a TOML fragment with Codex's `model_provider` and its table. Before judging, each seat is asked to read a file holding a fresh random token, and a seat whose answer contains the token is not used. grok keeps server-side X search tools that no flag removes; they cannot reach the corpus or a checkout, and a call that used any tool (seen as a second turn, or a Codex router error) fails and is retried, never stored. Claude and grok also print the tools they were given on their first output line, and a seat given any tool stops the run (`JUDGE_TOOLS_ON`). Muse is a direct Meta Model API call to the chat-completions URL given as `--muse-endpoint` (`https://api.meta.ai/v1/chat/completions`; a hostname is configuration, so it is not in the code), whose request defines no tools, at temperature 0 and high reasoning effort, with `META_AI_KEY` read at call time from `~/.config/cairn/panel.env` and never logged. Its CLI is not used: run from an empty workspace it still read the token file. Token use, cached input included, comes from the response. It runs on the standard tier `muse-spark-1.3`, billed per token: the contributor tier lets Meta train on prompts, and the corpus holds client and employer documents.
- Agreement: linear weighted kappa for every pair of seats over the overlap, refused if any seat lacks a grade there (`MISSING_GRADE`). A kappa is undefined when a seat gave one grade to every pair.
- Tie-break: `tiebreak` writes the pool pairs the third judge must grade: the two primary judges both graded the pair and disagree, or one of them lost it (its last attempt failed, or it was refused as too long). Where the two agree, the median of three is already fixed, so the third judge does not grade the pair. It reads the grades file without changing it, so it can run while a judging run is still appending.
- Labels: `--judges` names the two primary judges, then the tie-breaker. Where the primaries agree, their grade is the label and the record lists those two judges. Where they disagree, the label is the median of all three grades and lists three. Where a primary has no grade, the label is the grade the other two agree on. A pair left with two disagreeing grades, or fewer than two grades, gets no label: the command refuses by name (`LABEL_UNDECIDED`) and writes nothing. It prints how many pairs the primaries agreed on, how many the tie-breaker decided, and how many had a primary missing.
