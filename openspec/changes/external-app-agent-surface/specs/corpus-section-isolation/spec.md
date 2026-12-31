## ADDED Requirements

### Requirement: Operator-defined corpus sections enforce fail-closed allowlist isolation

The host corpus reader SHALL enforce operator-defined `CorpusSectionDefinition` records strictly on `canonicalNodeId` behind `CorpusSectionPort`. Every app definition SHALL default to zero corpus grants (`corpusGrants: []`). V1 app corpus access SHALL be read-only and Markdown-only (`.md`), exposing only scoped `search`, `get`, and `list` operations without `regex`, `logSearch`, `includeStatus`, `backlinks`, `graph`, `topics`, `find_duplicates`, `suggest_bridges`, `suggest_labels`, `knowledge_*`, or `index_status`. Path matching SHALL use segment-boundary, case-folded normalized POSIX prefixes with precedence: built-in reserved roots (`_inbox`, `_topics`, `_knowledge`, `_agent-profiles`) and host `corpus.protectedPrefixes` override section `excludedPrefixes`, which override section `allowedPrefixes` and `includedPaths`. If `corpus.protectedPrefixes` is unset or a section's allowlist is empty, all reads SHALL fail closed.

#### Scenario: Directory symlink inside an allowed section points to a protected document

- **WHEN** an app requests `corpus/doc` for a path inside its allowed prefix whose intermediate directory is a symlink or Windows junction resolving inside `corpus.protectedPrefixes`
- **THEN** `readMarkdownDoc` re-checks the post-`realpath` root-relative path against `CorpusSectionScope` and returns `NOT_FOUND` identically to a missing file

#### Scenario: Out-of-scope document added does not perturb scoped search

- **WHEN** a protected document matching a query is added outside an app's granted section and scoped search runs in either warm-up order (global search first or scoped search first)
- **THEN** the section-isolated BM25 and vector indexes keyed on `(bodies, scopeFingerprint)` return identical hits, ordering, scores, and counts with zero global cache pollution

#### Scenario: Section grant is narrowed or withdrawn during a warm conversation

- **WHEN** the operator narrows or removes a corpus section grant on an app definition
- **THEN** the effective grant version increments, fencing active turns and replay on affected conversations and queueing affected transcripts for purge

#### Scenario: App sends regex or oversized query to scoped search

- **WHEN** an app submits `regex: true` or a query exceeding 512 characters to scoped corpus search
- **THEN** Harborwall rejects the request with `400 validation_failed` without executing a regular expression against the corpus
