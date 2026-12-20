> Cancelled with CAI-1162 on Dec 20 by operator decision: almost every corpus document is written by
> an AI. This capability is kept for its history; no task builds it and nothing depends on it.

## ADDED Requirements

### Requirement: Mining requires a positive authorship signal, and its absence yields nothing
The importer MUST derive observations only from artifacts with a positive, checkable signal that the operator
wrote the content. Assistant authorship, agent commits made under his name, and dictated text inside
assistant-written files are NOT such a signal.

The previous revision banned assistant-authored artifacts and supplied no way to tell them apart. In
this corpus most documents are co-authored, much is dictated into files the assistant wrote, and
agents commit under the operator's name, so an authorship test based on commit attribution would admit exactly
the artifacts the ban exists to exclude.

A run that finds no qualifying artifacts and emits nothing is a correct run, not a failed one.

#### Scenario: No positive signal
- **WHEN** an artifact carries no checkable signal of the operator's authorship
- **THEN** no observation is emitted from it, and the skip is reported with its reason

#### Scenario: An empty but correct run
- **WHEN** no artifact in the corpus carries a qualifying signal
- **THEN** the importer reports zero extracted and the reason, and this is not treated as failure

### Requirement: Mined observations are weak and calibration-era
Every observation the importer emits MUST carry the mined source kind, the lowest reliability weight
on the scale, and the calibration-era flag.

#### Scenario: Mining cannot manufacture confidence
- **WHEN** a subject's only evidence is mined
- **THEN** the estimate reports low confidence, and the contract glosses terms on that subject

### Requirement: A mined observation records its source artifact as a structured field
Each mined observation MUST record the source artifact in a structured, queryable field, not only
inside its free-text evidence statement.

Idempotency and wholesale retraction both need to find every observation from one artifact, and
neither can be implemented against free text.

#### Scenario: Re-run over an unchanged artifact
- **WHEN** the importer runs again and the artifact's content is unchanged
- **THEN** nothing is appended for that artifact, and the run reports that

#### Scenario: Re-run after an edit
- **WHEN** an artifact's content has changed since the last run
- **THEN** only observations whose extracted content differs are appended
- **AND** an unrelated edit elsewhere in the artifact does not re-emit its other observations

### Requirement: The importer reports what it did without a count threshold
The importer MUST report what it extracted and what it skipped, with reasons, and MUST NOT gate
success on a minimum number of observations.

#### Scenario: Extraction reports honestly
- **WHEN** the importer completes
- **THEN** it reports the counts extracted and skipped with reasons, distinguishably from a run that
  failed to execute
