## ADDED Requirements

### Requirement: Corpus canonical under git
The corpus's canonical home SHALL be a git repository (host per the user-chosen-host requirement below; GitHub private at sprint time); machine-local corpus directories become clones of it. The move MUST preserve full content, verified by a hash manifest comparison between the pre-move corpus and the post-move checkout.

#### Scenario: Authenticity verification
- **WHEN** the corpus move completes
- **THEN** a manifest comparison shows every pre-move document present and byte-identical in the canonical repository, and the verification output is retained as evidence

### Requirement: Every consumer repoints to the canonical
Every corpus consumer (the MCP server's corpus root, the backup pipeline's source, and any path-bearing configuration) SHALL be repointed to the new canonical in the same change window as the move; the backup pipeline MUST be verified to snapshot the new location, not the old path.

#### Scenario: Backup follows the move
- **WHEN** the first post-move backup runs
- **THEN** its snapshot contains a document written after the move, proving the source was repointed rather than silently snapshotting the abandoned path

#### Scenario: MCP serves the canonical
- **WHEN** a document is committed to the canonical repository
- **THEN** the MCP server serves that document's new content from its repointed corpus root

### Requirement: Governed writes survive the move
Corpus writes SHALL continue to flow through the convention-enforced MCP write path after the move. New agent documents require staging unless the canonical root policy permits direct publication and the return path supports its receipt. The direct path validates the published bytes and writes atomically: a create never replaces a file. Under the same policy an update of a live document SHALL be published directly, under the document lock, and SHALL replace only the text it was based on, compared again before each replace attempt. `replace` and `replace_section` SHALL name that text by the `sha256` `aidb_get` reports (none for a redacted document); `append_section` works on the text read under the lock. A direct update that removes more than half of a longer document SHALL be refused unless `allow_wipe` is set. A copy already waiting in the inbox stays there, is named in the reply, and is refused at promotion as out of date. Whether a write is live is stated by the host's reply. Handoffs keep their own route, and `aidb_write` with a handoff's name is refused there. A new topic SHALL be published with its document under the same policy: the document first, then the topic under the topic's own lock, holding only live documents, never empty, and secret-scanned whole. A topic that cannot be published SHALL be named in the reply with the way to repeat it.

#### Scenario: Write path unchanged
- **WHEN** a document is created through the MCP write path after the move
- **THEN** it passes convention validation and lands in staging by default. A policy-authorized create is searchable without promotion and reports live publication.

#### Scenario: Two writers read the same text
- **WHEN** the policy permits direct publication and a second `replace` names the `sha256` of a text that a first update has since replaced
- **THEN** it is refused with the reason, and the first writer's text stays live

#### Scenario: A document with a new topic
- **WHEN** the policy permits direct publication and a write names a topic that does not exist with `create`
- **THEN** the document and the topic are both live when the tool answers, and the inbox holds neither

### Requirement: Fleet-wide agent access through the Cairn MCP
Agents on every fleet machine SHALL reach the corpus through the Cairn MCP (R1 as amended by operator ruling, 2026-09-01: "the cairn mcp, specifically anything regarding the corpus, is part of v1"). The access mechanism (per-machine replica, central proxy through the sidecar, or synced clone) MUST be settled by a recorded topology decision before any access implementation lane opens, and the chosen mechanism MUST NOT introduce any write path outside the convention-enforced MCP write path and its approval policy.

#### Scenario: Non-canonical machine reads the corpus
- **WHEN** an agent on a fleet machine that is not the canonical host queries the Cairn MCP for a document committed after the move
- **THEN** the document's current content is returned, and the read is observed (not inferred from configuration) as part of the access task's verification

#### Scenario: No second write path
- **WHEN** any fleet machine attempts to author a corpus document outside the MCP write path
- **THEN** no sanctioned route exists for that write: the access mechanism documents and exposes read access only, and governed writes remain the sole authoring route

### Requirement: Read-only corpus reader for the operator
The operator SHALL have a read-only corpus reader in the web control plane, scoped by the task 3.0 design pass. The reader MUST render each document's verification state honestly (an unverified or stale replica is labeled as such, never presented as verified), and MUST expose no write, promote, or bulk-action affordances.

#### Scenario: Reader shows honest verification state
- **WHEN** the operator opens a document whose replica state is unverified or stale
- **THEN** the reader displays that state explicitly alongside the content rather than presenting the copy as canonical

### Requirement: Sidecar corpus reads are snapshot-pinned
The sidecar SHALL expose `corpus.read` and `corpus.status` to the browser message leg as read-only operations over `paths.corpusRoot`. Each request SHALL include `nodeId` and be served only when it equals `config.daemon.nodeId`; a foreign nodeId SHALL return `machine-not-local` before any filesystem access. Each request SHALL resolve `current` to an absolute snapshot, create a lease at `<corpus-home>/leases/<sha>/<pid>-<nonce>`, re-read `current` and repin once if it moved, read only through the pinned snapshot, and remove the lease in all outcomes. A lease creation failure SHALL refuse the request. Paths outside the pinned snapshot and every path under `_inbox/` SHALL be refused without serving content. The installer SHALL write `<corpus-home>/fetch-status.json` on every run with `{ "lastAttemptAt": ISO, "lastSuccessAt": ISO | null, "outcome": "fetched" | "unchanged" | "failed" | "skipped", "fetchedTip": sha | null, "error"?: string }`; only `fetched` and `unchanged` runs update `lastSuccessAt` and `fetchedTip`, while failed and skipped runs preserve them. The snapshot metadata file SHALL retain its four fields, and its `fetchedAt` SHALL be immutable and SHALL NOT clock freshness.

#### Scenario: Read returns the pinned document and verification state
- **WHEN** the browser sends `corpus.read` for a document in the active snapshot
- **THEN** the sidecar returns `corpus.document` with the document content, the snapshot commit and materialization time, both freshness axes, and no active lease remains after the response settles

#### Scenario: Snapshot infrastructure is unavailable
- **WHEN** `current` or the lease store cannot be read or written, or a document read encounters unreadable snapshot metadata
- **THEN** the sidecar returns `corpus-unavailable` with a concrete reason and never serves document content; a status request with unreadable snapshot metadata returns `corpus.state` with `snapshot: null` and `snapshotFreshness` unknown with reason `snapshot metadata unreadable`

### Requirement: Corpus freshness uses two independent axes
Corpus responses SHALL carry `freshness.snapshotFreshness` and `freshness.publication` as separate values. Axis 1 SHALL derive from `.snapshot.json` and `fetch-status.json` in this order: `unknown` with reason `no fetch history` when fetch status is missing or malformed; `unknown` with reason `fetch failed` for a failed latest fetch while retaining the prior success fields; `unknown` with reason `fetch expired` when `lastSuccessAt` is outside the configured freshness window; `current` when the snapshot commit equals `fetchedTip` inside the window; `diverged` when the snapshot commit is not an ancestor of `fetchedTip`; `behind` with `behindBy` only when the snapshot commit is an ancestor and the count is available inside the window; and `unknown` with reason `count unavailable` when ancestry or the count cannot be computed. The route SHALL never report a count-less `behind` state. Unreadable snapshot metadata SHALL remain `unknown` with reason `snapshot metadata unreadable` and SHALL refuse document reads with `corpus-unavailable`. `publication` SHALL report lag rather than a standing unknown, as an estimate read fresh from git at each collection on the canonical machine. The pending set is the paths outside `_inbox` with uncommitted changes in the authoring checkout, together with the paths outside `_inbox` that `HEAD` changes relative to its merge base with the corpus remote's `main`. `publication` SHALL report `lag` when the pending set is not empty. Local-only commits that change nothing outside `_inbox` SHALL be reported as `current`: a local-only merge that introduces no content outside `_inbox` is current. The lag is measured from the older of two labelled estimates: the committer time of the oldest commit the remote's `main` lacks, when committed paths are pending, and the oldest modification time among uncommitted paths, where a deleted path is dated by its nearest existing parent directory's modification time, an approximation rather than a recovered deletion time. Because these are estimates, a file edited again reads from its last edit and so reads short, a file that kept an older modification time reads long, and a timestamp later than the collection counts as zero and is flagged as clock skew. A diverged history SHALL be reported as diverged with the counts of local-only and remote-only commits. `current` SHALL be reported only from a collection no older than 180 seconds that read both the uncommitted changes and the remote's `main` and found the pending set empty; no other evidence SHALL yield `current`, including missing, unreadable, unparsable, malformed, foreign, future-dated or expired evidence, a read of a tree other than the observed checkout, and a client on an older protocol. `unknown` SHALL carry a named reason when this reader cannot ask the canonical machine or the evidence cannot decide: the checkout is missing or is not the configured one; `git status` failed, which is `unknown` even when local-only commits exist; or the remote's `main` could not be read while nothing uncommitted is pending. When the remote's `main` cannot be read and uncommitted changes exist, `publication` SHALL report `lag` from those changes and name the failed commit check. A reader MAY reuse a result for at most 10 seconds and SHALL derive its age again on every response, so reuse never extends the 180-second bound. A failed snapshot read SHALL NOT change the publication result, and a state that rests on a collection SHALL carry that collection's age.

#### Scenario: Expired fetch stays distinct from publication state
- **WHEN** the snapshot metadata is valid but `lastSuccessAt` in `fetch-status.json` is outside the freshness window and no pause record exists
- **THEN** the response reports `snapshotFreshness.state` as `unknown` with reason `fetch expired`, and `publication` reports its own state (lag, `current`, or `unknown` with a named reason) independent of the fetch

### Requirement: Corpus host is user-chosen configuration
The corpus repository's host SHALL be user-owned configuration resolved through the config module: GitHub private at sprint time, with home-lab hosts (NAS or self-hosted git) and AWS-hosted git as supported relocation targets. Changing host MUST be a configuration change plus a recorded remote-migration procedure (mirror pushed, canonical flipped, consumers verified), never a code change, and every operator machine MUST be able to reach whichever host is configured.

#### Scenario: Canonical relocation by configuration
- **WHEN** the operator points the configured corpus remote at a new host and runs the migration procedure
- **THEN** the canonical moves (mirror pushed, configuration flipped, a post-flip write observed flowing through every consumer) with no code change anywhere

### Requirement: The MCP read root fails closed on an invalid fleet config
The Cairn MCP SHALL decide which corpus its read tools serve from the machine's config, and when that config is missing, unreadable or invalid, or names no canonical machine on a machine that is a fleet member, the read tools MUST refuse with a named error instead of falling back to the authoring tree. Reading the authoring tree directly SHALL require that the config name this machine as the canonical corpus node (its canonical node id equals its own daemon node id); the authoring directory SHALL be the one that machine's corpus writers resolve, SHALL be verified to exist, to be a directory and to sit outside the snapshot store before it is served, and the response SHALL name that selection, so a broken or copied config never silently serves a different corpus than the one the machine is configured for.

#### Scenario: A fleet machine's config does not load
- **WHEN** an agent on a fleet machine calls a corpus read tool and the machine's config file is missing or fails validation
- **THEN** the tool refuses with an error naming the config problem, and returns no document from the authoring tree

#### Scenario: The canonical machine reads its authoring tree
- **WHEN** a machine's config names that machine as the canonical corpus node and the authoring directory passes verification
- **THEN** the read tools serve the authoring tree and name that selection in their response

#### Scenario: A config copied to another machine
- **WHEN** a config that names machine A as the canonical corpus node is loaded on machine B, whose own node id differs
- **THEN** the read tools read machine B's snapshot or refuse, and never serve the authoring tree

### Requirement: Handoffs and promotions get the same secret scan as staged writes
A handoff SHALL stay live on write, and SHALL pass the same secret scan staged writes pass before it becomes live. Promotion SHALL scan the entry again before it lands. A scanner that errors, times out or cannot run SHALL fail the write or the promotion, never pass it.

#### Scenario: A handoff carrying a secret
- **WHEN** an agent creates a handoff whose body contains a credential the scanner detects
- **THEN** the handoff is refused with the scanner's finding named, and nothing is written live

#### Scenario: The scanner cannot run
- **WHEN** the secret scanner errors during a promotion
- **THEN** the promotion fails naming the scanner error, and the entry stays staged

### Requirement: Concurrent promotions of one document cannot both land, and retries cannot land twice
Two promotions of the same document racing each other SHALL result in exactly one landing, and the losing proposal SHALL be kept in the inbox with a stale-base refusal, never discarded. Every routed write SHALL carry an operation ID chosen by the caller, and a retry with the same operation ID served by the same canonical connector process SHALL return the first attempt's recorded result without applying the write again. Losing that connector process loses replay protection; durable operation records and recovery belong to CAI-2071.

#### Scenario: Two promotions race
- **WHEN** two promotions of the same document start from the same base at the same time
- **THEN** exactly one lands, the other is refused as stale, and its proposal remains in the inbox

#### Scenario: A retry after a lost reply
- **WHEN** a routed write's reply is lost and the caller retries with the same operation ID through the same canonical connector process
- **THEN** the write is recorded once, and the retry returns the first attempt's recorded result; losing that process loses replay protection until CAI-2071 supplies durable operation records and recovery

### Requirement: A write is acknowledged only after it is durably recorded
The canonical machine SHALL reply to a routed write only after the write is durably on disk in the inbox or the live tree, and a routed write whose canonical machine cannot be reached SHALL fail with a named, retryable error rather than a generic failure or an early acknowledgement.

#### Scenario: The canonical machine is offline
- **WHEN** an agent on a member machine writes while the canonical machine is unreachable
- **THEN** the write fails with the named retryable error, and nothing reports it as accepted

#### Scenario: The canonical machine dies mid-write
- **WHEN** the canonical machine's process exits after receiving a write and before it is durably recorded
- **THEN** the caller receives no acknowledgement for that write

### Requirement: Reads and search report the snapshot revision and the search mode used
Every corpus read and search response SHALL carry the snapshot commit it was served from, and every search response SHALL name the search mode it actually ran (for example keyword only when semantic search was unavailable), so a caller never mistakes a degraded search for a full one.

#### Scenario: Semantic search is unavailable
- **WHEN** a search runs while the embedding index cannot be used
- **THEN** the response names the keyword-only mode it used and the snapshot commit, rather than presenting the results as a full search

### Requirement: The canonical writer runs on an always-on host
The canonical corpus machine SHALL be a fleet host that stays up, not a laptop that sleeps or travels: `corpus.canonicalNodeId` moves from the Mac to host-a once the plane runs under OS supervision (design decision 25). After the move, every other machine, the Mac included, SHALL read snapshots, and each one's read SHALL be observed rather than inferred from config (design decision 27).

#### Scenario: The Mac after the move
- **WHEN** the canonical role has moved to host-a and an agent on the Mac reads a document committed after the move
- **THEN** the document's current content is returned from the Mac's snapshot, and that read is recorded as observed

### Requirement: One corpus MCP registration per lane
Each lane SHALL have exactly one MCP server exposing corpus tools, reading this machine's own snapshot or authoring tree locally, and the MCP host for the review and research tools SHALL be the machine the user chose at onboarding, never a hard-coded one.

#### Scenario: A new lane's tool list
- **WHEN** a lane starts on any fleet machine
- **THEN** its MCP configuration exposes the corpus tools from one server, and no second server offers the same corpus tools

### Requirement: Promotion applies the proposed metadata, and refusals carry no filesystem paths
Promoting an inbox entry SHALL apply the proposed topics and status along with the body, confirmed by reading the canonical document back after a live promotion. Refusal text returned to agents or the browser SHALL NOT contain absolute filesystem paths or raw filesystem error text.

#### Scenario: Promotion readback
- **WHEN** an entry with proposed topics and a proposed status is promoted on the deployed plane
- **THEN** the canonical document's frontmatter carries those topics and that status

#### Scenario: A refusal from a filesystem error
- **WHEN** a staged write is refused because of a filesystem error on the canonical machine
- **THEN** the refusal names the failure kind without an absolute path or the raw error text

### Requirement: Corpus content returned to agents carries its provenance
Corpus content returned to an agent SHALL carry its author, its source and its review state, and a handoff SHALL be labelled as agent-written, so an agent can tell reviewed material from unreviewed text. This holds for every MCP server that serves corpus tools to agents, whichever repository builds it. Where the stored metadata cannot establish a label, the response SHALL say so with a reason rather than omit the label or infer it from a writer's chosen name.

#### Scenario: Reading a handoff
- **WHEN** an agent reads a handoff through the MCP
- **THEN** the response labels it agent-written and unreviewed, with its author

### Requirement: Inbox and store backups go to the user's own GitHub repository
One scheduled backup job per role SHALL copy into a private GitHub repository the user owns, each role to its own branch `backup/<nodeId>/<role>`: the canonical role, on the canonical host, the AIDB inbox and a consistent snapshot of `corpus-write-lock.db`; the app-store role, on any machine that holds the desktop app's `aidb-hub.db`, a consistent snapshot of it. A machine that holds both SHALL register both. The job SHALL read only those inputs and SHALL copy no credential file or machine key; it SHALL scan every copied inbox file and every copied store value for recognized credential patterns and refuse the run on a match, and SHALL copy no deleted database rows. This is a bounded policy, not proof that user-written text holds no secret. A run that copies less than it should SHALL exit non-zero and say what it missed. Machine config is rebuilt by the installer rather than backed up. One restore drill of the canonical role's branch onto another machine SHALL pass before any tester gets access (design decision 26).

#### Scenario: A backup run cannot copy a store
- **WHEN** the backup job cannot take a consistent snapshot of one SQLite store
- **THEN** the run exits non-zero naming the store, and no partial snapshot is pushed as if complete

#### Scenario: Restore drill
- **WHEN** the backup repository is restored onto a machine other than the host and the installer rebuilds its config
- **THEN** an inbox entry staged before the backup is present and promotable after the restore

### Requirement: The canonical machine saves the agent document approval policy

With Access, the canonical connector SHALL read and save the policy for the authorized authoring root. A missing policy requires approval. A save SHALL require the current mutation fence and the root identity returned by the read. The connector SHALL durably record the verified Access identity, root, prior state, requested state, time, and outcome outside the corpus. A connector without a supported policy store SHALL keep approval required. This holds on macOS, Linux and Windows; on Windows the rights on the policy are read from their access lists.

Without Access, the sidecar SHALL read and save the policy itself if its node is the canonical corpus node. It SHALL use one queue for policy reads and saves and require the current host process epoch and the root identity returned by the read. It SHALL durably record the same fields, using the identity "local operator". If a request reaches its deadline before its reply, a read SHALL return refused and a save SHALL return unknown. The writer SHALL retain its place in the queue until the operation settles.

A stored policy that cannot be proved (damaged, linked twice, for another root, readable as off but with rights that fail or time out) SHALL keep approval required, and a write staged for that reason SHALL say so. A read SHALL answer it as approval off with the reason it is unproved. An invalid policy SHALL be preserved, except by a save that turns approval on: that save SHALL need no rights check, SHALL replace the policy where the folder can be written, and SHALL NOT record the prior state as off. An unsafe policy folder SHALL refuse the save with its reason.

The settings page SHALL show how many documents still wait while approval is off, from a listing of its own, and SHALL say when the listing cannot be read.

An accepted save ID SHALL replay its recorded outcome. An intent without a recorded outcome SHALL return unknown without applying the save again. A read SHALL wait for any earlier issued save to settle. A successful save restoring approval SHALL govern later create admissions. A create that already read the policy SHALL keep the mode it selected.

#### Scenario: A reply is lost after the connector records a save

- **WHEN** the caller repeats the same save ID after restoring approval in a later save
- **THEN** the connector returns the earlier outcome without changing the current policy

### Requirement: Only a verified operator can change the approval policy

With Access, the sidecar SHALL route approval requests to the named current canonical connector only when the connection negotiated approval support and has a live, verified application assertion matching the configured operator email. The connector SHALL verify the signed Access assertion against its configured issuer and audience and derive the identity from the verified claims. A save SHALL also require the current mutation fence. The assertion SHALL travel only on the direct loopback connector leg and SHALL NOT appear in replies or audit records.

#### Scenario: A request has no current operator assertion

- **WHEN** the canonical connector receives a save with a missing, expired or service-token assertion
- **THEN** it refuses before writing the policy or its audit

#### Scenario: A local code sign-in changes the policy

- **WHEN** Access is absent, the host is canonical, and the caller has a live local operator sign-in
- **THEN** the host handles the request without waiting for a connector and checks that the sign-in is still live at the write

#### Scenario: A local sign-in ends during the save

- **WHEN** the local operator sign-in is no longer live at the write
- **THEN** the host refuses the policy write. If it already recorded an intent, the audit may contain that intent and its outcome
