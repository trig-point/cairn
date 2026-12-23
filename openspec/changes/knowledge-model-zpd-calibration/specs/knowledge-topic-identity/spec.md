## ADDED Requirements

### Requirement: Topics join the existing corpus topics through their slug
Every topic SHALL get a minted opaque id as its identity. Its corpus topic slug is a nullable, mutable,
unique attribute, and it is the join to the corpus topic slugs already used by the research and review
surfaces. A topic for a subject the corpus already names MUST carry that slug, so a consumer holding
the slug can resolve it. A topic whose slug is null is not yet joined.

Without the join the store is an explanation-shaped side table: the other surfaces key on corpus
topics, so a store they cannot reach by slug would have to be migrated before they could read it.

#### Scenario: A subject the corpus already names
- **WHEN** a topic is created for a subject that has a corpus topic slug
- **THEN** it is minted with an opaque id and carries that slug as its corpus slug attribute
- **AND** a consumer holding the corpus slug can read this store's estimate for it

#### Scenario: A subject the corpus does not name
- **WHEN** a topic is created for a subject with no corpus slug
- **THEN** it is minted with an opaque id and a null corpus slug, which is what not yet joined means
- **AND** the unjoined state is queryable, so the gap is visible rather than silent

### Requirement: Familiarity is keyed to a term in a topic, never to a bare word
An observation about a term MUST be keyed to the pair of the term and the topic it names in that
context. A term's familiarity MUST NOT be readable as a single value spanning every topic it names.

The word "projection" names derived state, a linear-algebra operation, and a relational operation.
Familiarity earned in one of those does not transfer to the others, and a design that lets it transfer
reproduces the incident this change exists to prevent, one grain below where the previous revision
stopped.

#### Scenario: Familiarity does not bleed across senses
- **WHEN** a term reads `known` familiarity in one topic and has no observations in another topic it
  also names
- **THEN** reading it in the second topic's context returns `NO_DATA`
- **AND** does not return the first topic's familiarity

#### Scenario: The contract reads a sense, not a word
- **WHEN** a consumer resolves a term while discussing a known topic
- **THEN** it receives the familiarity for that term in that topic

### Requirement: Terms and topics share one identity space
A term SHALL be a distinct kind of entity from a topic, and both SHALL live in one identity space so
that a single resolver answers for either. A term MUST record which topics it names, and a term with
no topic MUST NOT be creatable.

That list is **frozen at creation**. No later event amends it, so correcting a wrong list means
minting a new `TermId` rather than editing an existing one.

Freezing it is what keeps membership single-owned. If the list stayed mutable, a later whole-record
write would fold as last-write-wins and silently drop a topic id, which defeats the tombstone-only
rule below from the other side of the store: the rule would hold on the key while the list quietly
removed the membership the key depends on. Two owners for one fact is how that rule gets undone
without anyone editing it.

#### Scenario: A term's topic list is wrong after creation
- **WHEN** a term should name a different set of topics than it was created with
- **THEN** a new term id is minted
- **AND** no event amends the original term's list

#### Scenario: Term with no topic
- **WHEN** a term is submitted naming no topic
- **THEN** the write is rejected

### Requirement: A surface form is defined, and normalization is one shared function
A **surface form** is any written string by which a topic or term may be named: its display name, an
alias, or whatever a caller happened to type. Comparison SHALL happen on a **normalized** surface
form, produced by exactly one shared function that every write and every read calls.

That function SHALL, at minimum, apply Unicode NFC, trim leading and trailing whitespace, collapse
internal whitespace runs to one space, and case-fold. It MUST NOT stem, spell-correct, or perform any
fuzzy transformation, because the resolver's contract forbids a nearest match and a lossy
normalization would smuggle one in below the resolver.

The stored form is kept as written; normalization applies to the comparison key, not to what is
displayed back.

One function, not a rule each caller implements, is the whole point. If a write normalizes differently
from a read, a term is stored under a key nothing will ever look up, and the store reports `unknown`
for something it holds. That failure is silent and it looks exactly like a cold record.

#### Scenario: The same subject typed two ways
- **WHEN** two surface forms differ only in case, surrounding whitespace, internal whitespace runs, or
  Unicode composition
- **THEN** they normalize to the same key and resolve to the same entity

#### Scenario: Normalization does not guess
- **WHEN** two surface forms differ by spelling, stemming, or any non-normalizing edit
- **THEN** they do not normalize to the same key

### Requirement: Resolution returns a three-way typed result
An informal surface name MUST be resolved to a canonical id before any comparison, lookup, or
aggregation. Direct string comparison against a display name is not conforming. The resolver SHALL
return exactly one of three outcomes, distinguishable by type: a **match** tagged with which kind of
entity it found, **unknown**, or **ambiguous** carrying its candidate ids.

It MUST NOT return a nearest match, MUST NOT choose among candidates by insertion order or any other
implicit rule, and MUST NOT report an ambiguity as unknown.

A two-way result silently violates this spec, because one surface form can name both a topic and a
term, and two entities can collide on an alias. Reporting either case as unknown to a caller that
stated no kind hides what the store holds, so placement could not tell the operator about it.

A topic name MAY match a term. A caller that states a kind SHALL consider only candidates of that
kind: one is a match, several are ambiguous, and none is unknown for that kind. For a caller that
says "topic", a name only a term holds means that no topic has this name, and creating one mints no
duplicate, because a topic and a term are different entities. A caller that says "term" looks only at
terms, within its topic. A caller that states no kind still receives every candidate.

#### Scenario: Two surface forms, one topic
- **WHEN** two different surface forms of one subject are recorded
- **THEN** the derivation aggregates them into a single estimate

#### Scenario: Unresolvable name
- **WHEN** a name resolves to no known topic or term
- **THEN** the resolver reports unknown, which is the trigger for placement

#### Scenario: A caller states the kind
- **WHEN** a surface form names one topic and also a term, and the caller asks for a topic
- **THEN** the topic is the match and the term does not block it
- **AND** a caller asking for a term receives the term and not the topic

#### Scenario: One surface names both a topic and a term
- **WHEN** a surface form resolves to both a topic and a term and the caller states no kind
- **THEN** the resolver reports ambiguous with both candidates
- **AND** does not report unknown and does not pick one

#### Scenario: Colliding aliases
- **WHEN** a surface form is an alias of more than one entity of the same kind
- **THEN** the resolver reports ambiguous with every candidate id

### Requirement: Ids are opaque and minted; the corpus slug is an attribute
Canonical ids SHALL be opaque minted values, validated as branded types. A corpus topic slug is a
**nullable, mutable attribute** of a topic and MUST NOT be used as its identity.

The corpus namespace evolves independently of this store, so binding identity to it would make an
upstream rename an identity change here. The set of corpus slugs MUST NOT be encoded as a closed type.

A **non-null slug SHALL be unique among topics**, enforced both when it is set and when the log
is folded, failing loudly on a second live claim. A slug names one flat corpus file, so two topics
holding it makes "read this store's estimate for that slug" ambiguous, which is precisely the join
this requirement exists to guarantee. The caller is placement (CAI-1166) assigning a slug that some
topic already holds.

A loud failure here has no automatic repair path, deliberately, and it matches how a truncated record
is already handled. A duplicate slug cannot arrive through the write path, which rejects it, so its
presence in the log means the log was edited by hand or written by a defect. Neither is a case for the
store to guess its way through: refusing to load is what makes the corruption visible, and repair is a
human reading the log.

#### Scenario: A second topic claims a slug that is already held
- **WHEN** a non-null corpus slug is set on a topic while another topic holds the same slug
- **THEN** the write fails loudly
- **AND** the same failure occurs when such a pair is encountered while folding the log

#### Scenario: Corpus slug changes
- **WHEN** a topic's corpus slug is changed or cleared
- **THEN** its canonical id is unchanged and every observation keyed to it still resolves

#### Scenario: The corpus gains a slug this store has never seen
- **WHEN** a slug outside the set known at build time is recorded
- **THEN** it is accepted, because the slug set is not a closed type

### Requirement: A term-in-topic key enforces membership and survives it
Minting a term-in-topic key MUST validate that the term actually names that topic, and MUST raise the
shared contract error when it does not. Once a key exists, that membership is **append-only or
tombstone-only**: it MUST NOT be removed outright.

Removing a membership would silently strand every historical observation keyed to that pair, which is
the unfalsifiable-stale-entry failure the append-only log exists to prevent, relocated into the
identity layer.

Topic is V1's disambiguation boundary. Two distinct meanings that live inside one topic will still
share a key, and that limit is stated rather than left to be discovered.

#### Scenario: Minting against a topic the term does not name
- **WHEN** a term-in-topic key is requested for a topic absent from the term's list
- **THEN** minting is rejected with the shared contract error

A tombstone SHALL be terminal and readable. From its tombstone forward a pair is **inactive**: the
resolver MUST NOT return it as a match and MUST NOT list it among ambiguous candidates, and minting
MUST reject **that pair**. The rejection is scoped to the pair alone: the term stays usable and may
still be asserted against any other topic in its frozen list. The key nevertheless remains a legal
reference, so observations already stored under
it still resolve and are never cascade-deleted. There is no un-tombstone, because no V1 caller needs
revival; correction is a new `TermId`.

Without the read half stated, tombstoning is decorative. A resolver that still matches a tombstoned
pair keeps the wrong association live, which is the failure the tombstone was appended to fix.

#### Scenario: A membership stops being true
- **WHEN** a term should no longer name a topic it has observations under
- **THEN** the membership is tombstoned rather than removed
- **AND** the historical observations keyed to that pair remain resolvable

#### Scenario: A term with one tombstoned pair is still usable elsewhere
- **WHEN** a pair is tombstoned and the same term is asserted against a different topic in its list
- **THEN** that assertion succeeds
- **AND** only the tombstoned pair is rejected

#### Scenario: Resolving a term whose only membership is tombstoned
- **WHEN** a surface form's only candidate pair is tombstoned
- **THEN** the resolver reports unknown, which is the trigger for placement
- **AND** does not report the tombstoned pair as a match or as an ambiguous candidate

### Requirement: The event grammar is closed, and membership folds as a union
The log SHALL carry exactly these events and no others, each carrying the fields named here:

| event | carries | effect on the fold |
|---|---|---|
| `topic-created` | topic id, display name, surface forms, corpus slug or null | creates the topic; a duplicate id fails loudly |
| `topic-joined` | topic id, corpus slug or null | sets or clears that topic's corpus slug, subject to the uniqueness rule above |
| `topic-named` | topic id, one surface form as written | adds that form to the topic's names |
| `term-created` | term id, written form, a non-empty topic id list | creates the term with that list frozen; a duplicate id fails loudly |
| `term-in-topic-asserted` | term id, topic id | adds the pair to the membership union; rejected if the topic is absent from the term's frozen list, or if the pair is already tombstoned |
| `term-in-topic-tombstoned` | term id, topic id | marks that pair inactive; terminal |

A duplicate id means a second **creation** of an id that already exists. A later event that
legitimately references an existing id is not a duplicate.

Membership SHALL fold as a **union of assertions with tombstones applied as status**, never as
whole-record replacement. No fold step may remove an id.

Stating the rule without the grammar is what let the previous revision undo itself. The spec said
membership was append-only or tombstone-only, and the design still carried a topic list on the term
that a later record could rewrite, so the rule held in prose and the mechanism defeated it. A closed
event list is what makes the rule checkable: any write that is not one of these six is rejected, and
there is no path by which a membership disappears.

Only `topic-joined` and `topic-named` change a topic after it is created. A host older than
`topic-named` cannot load a log that holds one, so the release that adds the event ships before
anything writes it, and that release is the oldest a host can go back to afterwards.

Adding a seventh event is a spec change, deliberately. The grammar is small because V1's callers are
small, and the store interface below is what keeps growing it cheap.

#### Scenario: An event outside the grammar
- **WHEN** a record whose type is not one of the six is appended or encountered at load
- **THEN** it fails loudly rather than being skipped

#### Scenario: A later event cannot remove a membership
- **WHEN** the log is folded over every event for a term
- **THEN** each asserted membership is present unless a tombstone applies to it
- **AND** no event replaces the membership set wholesale

### Requirement: A topic's name belongs to one topic when it is written
A write that gives a topic a name SHALL be refused when another topic already answers to the same
normalized form. This covers the display name and surface forms of `topic-created` and the form of
`topic-named`, and the refusal carries the other topic's id and name. Terms never take part: a topic
may share a name with a term.

The rule applies when the append is planned, not when the log is folded. Two topics that already share
a name still load, and that name reads as ambiguous. Refusing at load would make the whole log
unreadable over a name.

Naming a topic with a form it already holds, its display name included, SHALL append nothing and
report that the name was already recorded, once the line that holds it is synced. A name MUST NOT be
removed in V1, so the operator is told that before he confirms one.

#### Scenario: Another topic holds the name
- **WHEN** a new topic, or a new name for a topic, uses a form another topic answers to
- **THEN** the write is refused with that topic's id and name
- **AND** nothing is appended

#### Scenario: The topic already has the name
- **WHEN** a confirmed name is sent again after a lost reply
- **THEN** the write reports that the name was already recorded and appends nothing

#### Scenario: An older log holds a collision
- **WHEN** the log already holds two topics with one name
- **THEN** it loads, and that name reads as ambiguous

### Requirement: Storage sits behind a store interface
Identity persistence SHALL sit behind a minimal store interface of load and append, so the on-disk
format never leaks into the identity API. Records are events folded at load. A duplicate id and a
malformed or truncated record MUST fail loudly rather than being skipped.

#### Scenario: A truncated trailing record
- **WHEN** the log ends in a partially written record
- **THEN** the load reports it rather than skipping it silently

#### Scenario: The format is replaceable
- **WHEN** the on-disk format is swapped behind the store interface
- **THEN** no identity type or resolver signature changes

### Requirement: V1 does not support concurrent identity writes, and says so
Every write to this store is downstream of one human's attention: placement and the host knowledge recorder may create a topic only after the operator confirms the new
topic. Every live observation requires a confirmed observable event. Seeding and the importer run are dropped (CAI-1162 was
cancelled on Dec 20); topics grow from use.

**One human gates when a write starts, not how long the process runs.** the operator can start a long write
and then answer a placement question before it exits, so "there is one the operator" does not by itself prove
that two processes never overlap. The operational claim is narrower and is the one this
requirement makes: V1 does not ship overlapping writers, and **exclusive workflow execution is a
stated precondition** of every appending caller rather than a property the store enforces.

The identity store SHALL require caller exclusion. The host recorder holds one corpus write lock
across all three stores.

This is a deliberately narrow contract. Multiple MCP server processes do exist, eight were counted
live on 2026-08-23, but a process that could write is not a writer. Building a locking protocol for a
collision no caller performs is the defect this requirement exists to avoid, and it has a worked
precedent in this repo: CAI-1148 invented a concurrency contract nothing required and spent eight
review rounds hardening machinery that was then deleted.

When a second real writer is named, this requirement is what changes, and the store interface above is
what keeps that change small.

#### Scenario: The limitation is discoverable
- **WHEN** a consumer reads the store's contract
- **THEN** the absence of concurrent-write support is stated, not left to be inferred from silence

Each append SHALL place **one complete line** on disk or fail. The record is serialized as compact
JSON with no pretty-printing, plus one trailing newline; its encoded length is measured with
`Buffer.byteLength` and rejected against a named cap **before** any write; and the store's public
`append` returns only once that whole line is on disk. Whether the implementation issues a single
write or loops over a short write is its own choice, so long as a partial write never returns success.

"One logical record is one `write(2)`" is NOT the contract, because it is false: a write to a regular
file may return short on `EINTR`, on a full disk, or on a large buffer, and `PIPE_BUF` atomicity
applies to pipes rather than files. A spec that asserted kernel-level atomicity would be asking the
lane to rely on something it cannot have. What is knowable at write time is the encoded byte count,
which is why the cap is expressed that way. The torn tail that survives a crash mid-line is already
covered: the store interface above makes it a loud load failure rather than a skipped record.

Pretty-printing is called out because it is the one encoding choice that turns a single record into
several lines with no second writer involved.

#### Scenario: A record too large to write in one call
- **WHEN** a record's encoded byte length exceeds the named cap
- **THEN** the write is rejected before any bytes are written, rather than split, because a split
  record is the one way this contract breaks without a second writer

#### Scenario: A write that does not complete
- **WHEN** an append cannot place the whole line on disk
- **THEN** it reports failure
- **AND** never reports success for a partially written line

### Requirement: Resolution never mints
Resolving a surface form SHALL be a pure read over a loaded fold. It MUST NOT create a topic, a term,
or a membership, not even for a name it cannot find. An unresolvable name reports unknown, and
placement is what acts on that.

This is what keeps the requirement above true. Reads come from many processes, and CAI-1171 exposes
this store to sessions in unrelated repositories. If resolution minted on a miss, every one of those
sessions would be a writer, the single-writer narrowing would be false, and it would be false in the
way that is hardest to notice: no caller would have asked to write.

#### Scenario: Resolving a name the store has never seen
- **WHEN** a surface form matches no topic and no term
- **THEN** the resolver reports unknown
- **AND** nothing is created

### Requirement: An absent log is empty state, not a failed load
A first load with no file present SHALL return empty state. Any other failure to read the log, such as
a permissions error, SHALL fail loudly. The two MUST be distinguishable by type.

The caller is the first mint after install, when no file exists yet. Collapsing these two cases in
either direction is the same defect wearing opposite clothes: "no file yet" reported as a failure
blocks a store that is working, and a read error reported as empty state hands back a confidently
empty answer for a store whose contents were never seen.

#### Scenario: No log file yet
- **WHEN** the log is loaded and no file exists
- **THEN** empty state is returned

#### Scenario: The log exists but cannot be read
- **WHEN** loading fails for any reason other than the file being absent
- **THEN** the failure is reported
- **AND** is not reported as empty state

### Requirement: A stale in-memory view is refreshed, not assumed fresh
A reader that has loaded the log MUST define when it re-reads. It MUST NOT serve a view it cannot
justify as current.

**V1 satisfies this by not caching.** `load()` SHALL read the file and fold it on every call, so its
result includes every event on disk at that moment, including events this process appended since its
last load. The store holds no fold between calls, so there is no stale view for this package to serve. This requirement therefore
binds consumers that cache on their own, such as the MCP transport in CAI-1171, rather than the store
itself.

The reason to name that now is a same-process caller, not a distributed one: placement mints a topic
and then resolves it inside one process. A store that appended to disk while leaving an in-memory
fold untouched would report `unknown` for a topic that exists. At 32 corpus topics and a small term
set, folding on every load is the whole V1 cost, and a cache is machinery with no V1 caller asking
for it.

A later cache is permitted only with a justification it can be held to: a fold whose file size and
mtime still match, or one that already includes this process's own append.

This survives the narrowing above: a single writer in another process still makes a cached fold
stale, and that is an ordinary sequential case rather than a race.

#### Scenario: The log grew since the last load
- **WHEN** the log has been appended to since a reader's fold was built
- **THEN** the reader's refresh contract determines whether it re-reads, and it does not silently
  serve the older fold as current

### Requirement: Prerequisite edges are out of scope for V1
The taxonomy SHALL NOT ship prerequisite relations between topics in this change. Nothing in V1 reads
them.

#### Scenario: No consumer, no feature
- **WHEN** the V1 surface area is reviewed
- **THEN** no prerequisite relation type is present
