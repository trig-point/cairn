## ADDED Requirements

### Requirement: Operator-defined corpus sections enforce fail-closed allowlist isolation

The host corpus reader SHALL enforce operator-defined `CorpusSectionDefinition` records strictly on `canonicalNodeId` behind `CorpusSectionPort`. Every app definition SHALL default to zero corpus grants (`corpusGrants: []`). V1 app corpus access SHALL be read-only and Markdown-only (`.md`), exposing only scoped `search`, `get`, and `list` operations without `regex`, `logSearch`, `includeStatus`, `backlinks`, `graph`, `topics`, `find_duplicates`, `suggest_bridges`, `suggest_labels`, `knowledge_*`, or `index_status`. Path matching SHALL use segment-boundary, case-folded normalized POSIX prefixes with precedence: built-in reserved roots (`_inbox`, `_topics`, `_knowledge`, `_agent-profiles`) and configured protected prefixes override section `excludedPrefixes`, which override section `allowedPrefixes` and `includedPaths`. Task `2.2` SHALL take a required `protectedPrefixes` input on `CorpusSectionScope` without reading the config schema. Task `3.1` SHALL add optional `protectedPrefixes: string[]` under `corpus` in the strict config schema, default unset. App corpus reads SHALL fail closed while the setting is unset or empty, or the section allowlist is empty.

#### Scenario: App corpus reads with unset protected prefixes

- **WHEN** an app with a section grant requests a corpus read before the operator configures protected prefixes
- **THEN** the host returns `NOT_FOUND` without invoking the scoped reader

#### Scenario: Directory symlink inside an allowed section points to a protected document

- **WHEN** an app requests `corpus/doc` for a path inside its allowed prefix whose intermediate directory is a symlink or Windows junction resolving inside `corpus.protectedPrefixes`
- **THEN** `readMarkdownDoc` re-checks the post-`realpath` root-relative path against `CorpusSectionScope` and returns `NOT_FOUND` identically to a missing file

#### Scenario: Out-of-scope document added does not perturb scoped search

- **WHEN** a protected document matching a query is added outside an app's granted section and scoped search runs in either warm-up order (global search first or scoped search first)
- **THEN** the section-isolated BM25 and vector indexes keyed on `(bodies, scopeFingerprint)` return identical hits, ordering, scores, and counts with zero global cache pollution

#### Scenario: Section grant is narrowed or withdrawn during a warm conversation

- **WHEN** the operator narrows or removes an app definition’s `corpusGrants`, narrows a referenced `CorpusSectionDefinition` through its `allowedPrefixes`, `includedPaths`, or `excludedPrefixes`, adds a protected prefix in the host config, or clears the configured list by unsetting or emptying it
- **THEN** the effective grant version increments and overrides the pinned `definitionVersion`, fencing active turns and replay on affected conversations and queueing affected transcripts for purge

#### Scenario: App sends regex or oversized query to scoped search

- **WHEN** an app submits `regex: true` or a query exceeding 512 characters to scoped corpus search
- **THEN** Harborwall rejects the request with `400 validation_failed` without executing a regular expression against the corpus
