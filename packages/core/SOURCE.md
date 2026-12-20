# Source

Imported the shared parsing and document utilities from a standalone knowledge-base application at `0e66c913eadfa160e070d8ed31cc5b093e206fe0`, `packages/core`, on 2026-09-23 (CAI-1903, spec task 5.15).

## What came along

The 13 modules `@cairn/corpus-core` imports, measured with a TypeScript AST walk over its imports (51 symbols), and their tests: `aidb-parser`, `bm25`, `corpus-write-lock-contract`, `disposition-parser`, `doc-edit`, `doc-status`, `doc-taxonomy`, `markdown-toc`, `slug-match`, `suggestions`, `topic-parser`, `topic-writer`, `wikilink`, plus `test-fixtures/` and `index.ts`. The code, tests, `tsconfig.json` and `vitest.config.ts` match the source. `index.ts` drops the re-exports of the modules that were left out.

## What was left out

- `cost-contract`, `vendor-fitness-contract`, `frontmatter-tags`, `verdict-parser` and `review-run-state`, with their tests. They belong to the review and research services, which stay in the source application for now (CAI-1895).
- `parser-seams.property.test.ts`, which imports `review-run-state`.
- The Stryker config, because mutation testing is paused until Web V1.

## Why vitest

The imported suites keep the runner they were written for, so they still prove the import is faithful. Only the imported packages (`@cairn/core`, `@cairn/corpus-core`, `@cairn/mcp`) use vitest in this repo.
