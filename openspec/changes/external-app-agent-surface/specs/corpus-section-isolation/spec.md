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

### Requirement: App keys read documents in their selected topics

For a key with corpus read permission, the canonical corpus host SHALL resolve the saved topic slugs on every request using the current `docs` entries in those topics' `_topics/<slug>.md` manifests. Only the authenticated key's saved topic selection SHALL reach the host as scope. A request SHALL NOT supply scope. A document SHALL be eligible if at least one selected topic names its exact Markdown path. Missing, unreadable, and empty manifests contribute no paths. An invalid entry SHALL be skipped individually. A directory path SHALL confer no access to its contents.

Reserved roots and configured protected prefixes SHALL still override topic membership. An unset or empty `protectedPrefixes` setting adds no protected paths for key reads. Existing protected-prefix requirements for app definitions still apply. Key reads SHALL preserve secret redaction and filesystem containment checks. Missing and out-of-scope documents SHALL have the same response. A single-document read SHALL open only the requested document in addition to the selected topic manifests.

#### Scenario: The host reads a picked topic from a key

- **WHEN** a key selects one topic and requests a document named by that topic
- **THEN** the host returns the redacted document if its path passes the scope and file checks
- **AND** a request for a document named only by another topic returns the same `NOT_FOUND` as a missing document

#### Scenario: A picked topic changes while a key stays active

- **WHEN** the only selected topic naming a document removes it or its manifest becomes unavailable
- **THEN** the next get, list or search omits the document without changing the key
