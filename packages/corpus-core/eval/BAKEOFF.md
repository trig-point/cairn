# Bake-off rig (task 2.2)

The rig compares embedding models for the `gpu-node` tier (openspec `aidb-hybrid-search`, design D3 and D4). An embed job runs where the GPU runtime is, and writes vector files. The reference engine then ranks queries over those files on any machine, and the unjudged top 10 of every configuration goes to blind judging. Vector files are data and never enter the repository.

## Adapters

`bakeoff-adapters.ts` pins one adapter per candidate. Tasks 2.4 and 2.5 read this contract:

| Field | Meaning |
|---|---|
| `name` | Short name used in engine names and vector directories |
| `model` | Hub repository, revision, and the SHA-256 of each weight file at that revision |
| `runtime` | TEI image repository and tag, its content digest (the registry host comes from the run sheet), the `version` and `sha` its `/info` reports, `float16`, the batch-token ceiling and the client batch size |
| `tokenizer` | `tokenizer.json` SHA-256; counts come from the runtime's `/tokenize` with special tokens |
| `queryTemplate`, `passageTemplate` | Each holds `{text}` once; Qwen3 passages are raw |
| `pooling`, `normalization` | `last-token`, `l2` |
| `nativeDimension` | 1,024 for both 0.6B models, 2,560 for the 4B |
| `contextTokens` | 32,768: whole documents are cut here, special tokens included |
| `truncation` | Below native, keep the leading components and renormalize to unit length |

`adapterDigest` hashes every field with keys sorted, so changing any one field changes the digest. Every vector file records the digest it was made under, and the engine refuses a set whose digest is not the current adapter's. The eligible dimensions are 512, 1,024 and 1,536 where below native, then native.

TEI admits inputs only up to its batch-token ceiling. The adapter pins 32,768 (the spike ran 16,384), so a whole document reaches the model's 32K context. The job checks `/info` against every pinned runtime field before it embeds anything (`RUNTIME_MISMATCH`).

## Embed job

```
cd packages/corpus-core
pnpm exec tsx eval/bakeoff.ts embed --adapter qwen3-embedding-0.6b --corpus <pinned corpus> \
  --expect-manifest sha256:5e56e2ecde53e78f7fd48a487730e93475a79dc4818a7138c163b3ac25dc3e79 \
  --queries eval/queries/v1/queries.jsonl --tei http://127.0.0.1:18080 --out <dir>
```

- It refuses a corpus whose manifest digest is not `--expect-manifest`, before it sends any request (`CORPUS_PIN_MISMATCH`).
- Chunks: `chunkForSearch` at 256, 400 and 512 tokens (`--targets`). The chunker counts synchronously and the runtime tokenizes over HTTP, so planning runs to a fixed point. Each pass uses the counts already fetched and estimates the rest. It then fetches the misses and repeats until a pass asks for nothing new, so the final chunks rest on real counts only. On the pinned corpus this settles in 18 to 26 passes.
- Whole documents: the chunk header without a section, a blank line, then the body without frontmatter, cut by bisection to the longest prefix within `contextTokens`.
- Queries: every query in the file, with the query template, so the engine can rank on a machine without the runtime.
- Empty documents (empty body, or frontmatter only) have no vector. Each set lists them by name with the reason.
- The client sends eight inputs per request with one request in flight and `truncate: false`. It retries a refused connection, 429 or 5xx up to `--max-attempts`. Every vector is checked for count, native dimension, finite values and unit norm within 1e-5, and a refusal names the input.
- After each set, the job embeds the set's first input again and refuses a cosine below 0.999 (`REPEAT_COSINE_LOW`).

Output per adapter:

```
<out>/<adapter>/manifest.json            adapter name, digest and definition; runtime /info; corpus digest and count;
                                         chunker version; query digest; each set's set.json SHA-256
<out>/<adapter>/<set>/set.json           rows, dimension, documents, empty inputs, truncated count, tokens,
                                         chunking passes, repeat cosine, wall time, each file's SHA-256 and size
<out>/<adapter>/<set>/rows.jsonl         one row per vector: name, tokens, text SHA-256, path, ordinal
<out>/<adapter>/<set>/plan.json          the plan and adapter digests the shards were written under
<out>/<adapter>/<set>/vectors-NNNNN.f32  little-endian float32 at the native dimension, 1,024 rows per shard
```

Sets are `chunks-256`, `chunks-400`, `chunks-512`, `whole` and `queries`. Every file is written under a temporary name and then renamed. A rerun keeps each finished set whose plan and adapter match. Inside an unfinished set, it keeps the shards only when `plan.json` names the current plan and adapter, and each kept shard must decode to the right number of unit vectors. That lets an interrupted job resume. When `plan.json` is missing or names another plan, the set's shards are removed and embedded again.

`capture` records the runtime's real `/info`, `/tokenize` and `/embed` answers, plus its refusal of an empty input, for the fake server the tests use (`fake-tei.ts`, `fixtures/tei/`).

## Reference engine

`bakeoff-engine.ts` loads one adapter's sets after checking each file's SHA-256 against the manifests, the adapter digest and the corpus digest. It truncates and renormalizes to the configuration's dimension and scans every vector in memory. A document scores its best chunk (D7). `both` fuses the chunk ranking and the whole-document ranking by RRF with k 60. Configurations are named `bakeoff-<adapter>-<mode>-d<dimension>`, where the mode is `chunks-<target>`, `whole` or `both-<target>`: 56 in all. `CAIRN_BAKEOFF_VECTORS` names the directory holding `<adapter>/manifest.json`.

Each scan is timed. `scan-timing` times a set at every eligible dimension:

```
pnpm exec tsx eval/bakeoff.ts scan-timing --vectors <dir> --adapter qwen3-embedding-4b --corpus <root> --set chunks-512 --out <file>
```

## Unjudged top 10

```
pnpm exec tsx eval/bakeoff.ts unjudged --vectors <dir> --corpus <root> --queries eval/queries/v1/queries.jsonl \
  --labels eval/queries/labels-v1-judge-v2/labels.jsonl --out bakeoff-pool.json
```

It ranks every query with all 56 configurations and pools each top-10 document that has no label. It writes a pool the task 1.4 runner reads, then prints the new pairs and the projected Muse spend, at the 1.4 tie-break rate of 13.6 percent and $0.0161 per tie-break pair. When the projection is over `--cap-usd` (default 10), it exits with `SPEND_OVER_CAP` and judging waits for the operator. A pair that already has a label is never pooled. After judging, `additive --existing <labels> --added <new labels>` refuses any new row that repeats an existing pair (`LABEL_REGRADED`).
