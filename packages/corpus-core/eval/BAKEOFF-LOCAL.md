# Local-tier rig (task 2.4)

The `local` tier embeds on the machine's own CPU, in process (openspec `aidb-hybrid-search`, design D0 and D3). This rig scores its three candidates the way the tier would run them, never through the GPU runtime: identity includes the runtime (D12). It reuses the GPU rig's vector format, planning and scan (`BAKEOFF.md`). Vector and model files are data and never enter the repository.

## Runtime

Every adapter runs on `onnxruntime-node` 1.30.0 (CPU provider) with `@huggingface/tokenizers` 0.2.0, from fp32 ONNX exports. Pooling, templates and normalization live in the adapter, not in a library default. Passages are embedded one at a time: batching measured no faster on the CPU.

The runtime is imported only when a local runtime opens. corpus-core also resolves fastembed's `onnxruntime-node` 1.21, and a process that loads both aborts at exit (exit 134 or 139, `mutex lock failed`). That happens in either order, while each one alone exits 0. `local-runtime-import.test.ts` fails if the engine registry starts importing the runtime.

## Adapters

`local-adapters.ts` pins one adapter per candidate:

| Adapter | Export | Pooling | Query / passage template | Dimensions | Context |
|---|---|---|---|---|---|
| `local-bge-small-en-v1.5` | Xenova/bge-small-en-v1.5 | CLS | `Represent this sentence for searching relevant passages: {text}` / raw | 384 | 512 |
| `local-qwen3-embedding-0.6b` | onnx-community/Qwen3-Embedding-0.6B-ONNX | last token (the EOS the tokenizer appends) | the GPU adapter's instruction / raw | 512, 1,024 | 2,048 |
| `local-embeddinggemma-300m` | onnx-community/embeddinggemma-300m-ONNX | the export's `sentence_embedding` (mean pooling and dense layers) | `task: search result \| query: {text}` / `title: none \| text: {text}` | 512, 768 | 2,048 |

- **What the digest covers.** Each adapter pins the repository, the revision and the SHA-256 of every file the runtime loads. It also pins the runtime and tokenizer library versions, the ONNX file and output, the empty key-value cache a decoder export takes, the templates, the pooling, L2 normalization, the native dimension, the context, the Matryoshka dimensions (D3's rule) and truncation with renormalization. `localAdapterDigest` hashes every field.
- **Qwen3's context.** It is 2,048 tokens, not the card's 32,768, which a CPU cannot reach. `LOCAL_ADAPTER_NOTES` records the measurements, and the embed job copies them into the manifest.
- **What the runtime refuses, by name:**
  - a missing or wrong artifact file (`ARTIFACT_MISSING`, `ARTIFACT_MISMATCH`), before it loads anything;
  - a runtime or tokenizer library reporting another version (`RUNTIME_MISMATCH`);
  - an input over the context (`INPUT_OVER_CONTEXT`);
  - any vector that is not finite and unit length.

## Embed job

```
cd packages/corpus-core
pnpm exec tsx eval/local-bakeoff.ts embed --adapter local-embeddinggemma-300m --corpus <pinned corpus> \
  --expect-manifest sha256:5e56e2ecde53e78f7fd48a487730e93475a79dc4818a7138c163b3ac25dc3e79 \
  --queries eval/queries/v1/queries.jsonl --models <models dir> --out <dir> [--targets 256,400,512] [--threads 8]
```

- Models load from `<models>/<repository>/<revision>/<file>`.
- The job refuses a corpus whose manifest is not `--expect-manifest` before it opens the runtime.
- Output is the GPU job's layout: `manifest.json`, then per set `set.json`, `plan.json`, `rows.jsonl` and float32 shards. Writes are atomic, and the job resumes per shard and per set. A leftover shard is reused only when `plan.json` names the same plan and adapter; otherwise it is removed and embedded again.
- Token counts are the adapter's tokenizer over the text the model sees, passage template included. Whole documents are cut at the adapter's context.
- A chunk target above the context is skipped, and it is listed under `runtimeInfo.skippedTargets`.
- `runtimeInfo` also holds the loaded runtime, the verified files, the thread count, each set's wall time with its load averages and peak RSS, and the adapter's notes.
- A later run with other `--targets` keeps the sets an earlier run finished, as long as their files still hash as recorded.

## Engine and latency

- **The engines.** `local-engine.ts` registers 35 engines in `engines.ts`, all with `mcp: null`. They are named `<adapter>-<mode>-d<dimension>`, with the GPU rig's modes. Each engine checks the manifests like the GPU engine, then embeds each query in process with the CPU adapter. If the job stored that query's vector, the live one must agree at cosine 0.999 or above. The engine then scans with the GPU rig's best-chunk logic. The query embedding and the scan are timed apart.
- **Environment.** `CAIRN_BAKEOFF_VECTORS` names the vectors directory and `CAIRN_LOCAL_MODELS` names the models directory.
- **Latency.** `latency` measures the single-query embedding and scan, warm and one query at a time, with default threads:

```
pnpm exec tsx eval/local-bakeoff.ts latency --configuration local-bge-small-en-v1.5-chunks-400-d384 --vectors <dir> \
  --corpus <pinned corpus> --models <models dir> --queries eval/queries/v1/queries.jsonl --out <file> [--count 200] [--warmup 5]
```

## Unjudged top 10

```
pnpm exec tsx eval/local-bakeoff.ts unjudged --vectors <dir> --corpus <pinned corpus> --models <models dir> \
  --queries eval/queries/v1/queries.jsonl --labels <labels.jsonl>[,<labels.jsonl>] --out <pool.json> \
  [--configurations <name>[,<name>]] [--cap-usd 10]
```

It pools through the same `collectUnjudged` as the GPU rig's `bakeoff.ts unjudged`; here each local configuration ranks the queries in process, one session at a time. The pool file is in the format the task 1.4 runner reads, and its summary counts the new pairs per split. With no `--configurations`, all 35 configurations run; a configuration whose vector set was never embedded fails by name. After judging, `bakeoff.ts additive` checks the new labels against every existing label file.
