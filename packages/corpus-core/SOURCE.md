# Source

Imported the corpus storage and tool modules from a standalone knowledge-base application at `0e66c913eadfa160e070d8ed31cc5b093e206fe0` on 2026-09-23 (CAI-1903, spec task 5.15).

## What came along

- All of `packages/corpus-core/src` and its tests, with the source's `tsconfig.json`, `vitest.config.ts` and `vitest.setup.ts`.
- `ops/corpus-snapshot/current-pointer.mts`, `config.mts` and `current-pointer.test.mts` under `src/snapshot/`, with `config.mts` trimmed to `CorpusPaths` and `corpusPaths`, the only part the pointer module imports. `corpus-lease.ts` imports the pointer module, so it moved in with the package, and `corpus-lease.ts` and its test now import it from `./snapshot/`.

## What changed on import

- Lines this import adds carry no em dash.
- Example keys in the secret-scan tests are joined-string literals, which the config guard accepts.
- The publisher config path comes from `DEFAULT_CORPUS_PUBLISHER_CONFIG_RELATIVE_PATH` in `@cairn/contract/config`.
- `registerCorpusTools` gains the optional `forwardWrite` hook that `@cairn/mcp` supplies.

## What was left out

- The rest of `ops/corpus-snapshot` (installer, fetch, cleanup and launch agents). It is not imported by this package.
- The Stryker configs and the `produce` and `logbook:lint` package scripts. The modules those scripts run are still here.

## Why vitest

The imported suites keep their runner so they still prove the import is faithful. Eleven files use vitest module mocking, which `node --test` supports only behind an experimental flag. `src/snapshot/current-pointer.test.mts` was already a `node:test` file, so the package test script runs both runners.
