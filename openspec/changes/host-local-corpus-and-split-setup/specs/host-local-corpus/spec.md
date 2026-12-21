## ADDED Requirements

### Requirement: The corpus lives in a folder on the host
The corpus SHALL live in one folder on the machine that `corpus.canonicalNodeId` names (the host). Cairn SHALL create no remote repository, SSH key, deploy key or known_hosts entry for the corpus, SHALL record no deploy key, and SHALL run no job that commits or pushes it. Setup SHALL ask no corpus repository question. Corpus init SHALL create the template layout and conventions file in that folder and write the canonical corpus block into the host's config, all on the host with no network call. A folder that already holds a corpus this install did not create SHALL be refused by name, as today. Moving the corpus to another machine means copying the folder and changing `corpus.canonicalNodeId`; this change automates neither, and letting the person choose where the corpus lives is out of scope.

Replaces, in `openspec/changes/cross-machine-control-plane/specs/corpus-git-canonical/spec.md`: lines 3-8 (Corpus canonical under git) and lines 64-69 (Corpus host is user-chosen configuration). In `openspec/changes/cross-machine-control-plane/specs/beta-onboarding/spec.md`: line 19, the words "the corpus repository" in the host question list, "creating the corpus repository and its deploy keys", and the sentence on recording GitHub deploy keys (CAI-3238); line 75, "in their own private GitHub repository"; line 82-83, "against an empty private repository" and "the repository holds"; lines 86 and 90, "one corpus repository" (one deployment still serves one person and one corpus).

#### Scenario: A clean host is set up
- **WHEN** setup runs on a clean host with no GitHub CLI signed in
- **THEN** the corpus folder holds the template layout and conventions file, the host's config names it as the canonical corpus, and setup made no call to GitHub and wrote no SSH key or known_hosts line

#### Scenario: A write lands on the host
- **WHEN** an agent writes a document through the Cairn MCP after setup
- **THEN** it lands in the host's corpus folder (inbox or live tree, under the existing write rules) and nothing commits or pushes it

### Requirement: Other machines read and write over the Cairn connection
A member's Cairn MCP SHALL forward each corpus read tool to the host over the Cairn connection that writes already use (the member's connector, the uplink to the sidecar, the host's connector). The corpus read tools are every name in `CORPUS_MCP_TOOL_NAMES` (`packages/contract/src/corpus-mcp-tools.ts:5-23`) except the five forwarded writes (`aidb_write`, `aidb_update`, `aidb_propose_topic`, `create_handoff`, and `knowledge_record`) and `cockpit_handoff`, which writes a local pickup file and does not touch the corpus (`packages/corpus-core/src/register-tools.ts:947-960`). The host SHALL answer relayed reads through one long-lived helper process and SHALL NOT start a process per call; while that helper restarts, a relayed read SHALL return a named, retryable status, never an empty result. Every relayed reply SHALL be capped at 1 MiB (the largest measured reply was 265,168 bytes, task 6.1), and a reply over the cap SHALL refuse by name rather than arrive cut short. Reads SHALL have their own in-flight limit per machine and SHALL NOT count against the write limit; a read over its limit SHALL be refused by name at once. Authors submit document content through the Cairn MCP. Browser clients can list, promote, and discard staged changes.

Replaces, in `openspec/changes/cross-machine-control-plane/specs/corpus-git-canonical/spec.md`: line 29, the open choice of access mechanism (settled here); lines 126-131, "every other machine, the Mac included, SHALL read snapshots" and the Mac snapshot scenario; line 134, "reading this machine's own snapshot or authoring tree locally" (a member's one corpus MCP server now forwards reads to the host).

#### Scenario: A member searches the corpus
- **WHEN** an agent on a member calls `aidb_search` while the host is reachable
- **THEN** the results come from the host's corpus folder, and the member holds no corpus copy

#### Scenario: A reply over the cap
- **WHEN** a relayed read would return more than the reply cap
- **THEN** the member's tool returns a named refusal stating the cap, and returns no partial reply as if complete

### Requirement: A member with no reachable host says so
When a member cannot reach the host, its corpus read tools SHALL return a named host-unreachable status that names the host's node ID, never a stale copy and never an empty result that reads as "no documents". The web app SHALL show the same named status for that member. Writes keep the named retryable error of `openspec/changes/cross-machine-control-plane/specs/corpus-git-canonical/spec.md:108-117`, unchanged.

#### Scenario: The host is down
- **WHEN** an agent on a member calls `aidb_get` while the host machine is off
- **THEN** the tool returns the host-unreachable status naming the host, and no document text

### Requirement: The web reader reads the host's folder
The sidecar SHALL serve corpus read and status requests from the host's authoring folder, with the same node ID check and the same refusal of paths outside the folder and under `_inbox/` as today. It SHALL use no snapshot, lease or fetch-status file. Each response SHALL name its source as the host's folder and the time it was read, and SHALL NOT claim a snapshot commit or a fetch freshness axis it no longer has. A document read is whole, because corpus writes replace files by rename; a listing paged across a write MAY show a mix of before and after, and each page SHALL carry its read time.

Replaces, in `openspec/changes/cross-machine-control-plane/specs/corpus-git-canonical/spec.md`: lines 46-55 (Sidecar corpus reads are snapshot-pinned), lines 57-62 (Corpus freshness uses two independent axes), and, for responses served from the host's folder, line 120's "snapshot commit it was served from" (the search mode stays required).

#### Scenario: The operator opens a document
- **WHEN** the operator opens a document in the web reader
- **THEN** the content comes from the host's authoring folder, and the page shows that source and the read time, not a commit or a fetch state

#### Scenario: A path under the inbox
- **WHEN** the browser asks for a path under `_inbox/`
- **THEN** the sidecar refuses it without reading the file, as before

### Requirement: Backup is the user's job
Setup and the host install SHALL register no backup job. The install docs SHALL tell the user which state to copy to back up the corpus (the authoring folder, including `_inbox`, and the corpus write-lock database) and to stop Cairn first so the copy is consistent. No restore drill SHALL gate tester access. The `cairn backup` command's code stays until after Web V1; deleting it is out of scope.

Replaces, in `openspec/changes/cross-machine-control-plane/specs/corpus-git-canonical/spec.md`: lines 158-167 (Inbox and store backups go to the user's own GitHub repository) and the backup clause and scenario of lines 10-15. In `openspec/changes/cross-machine-control-plane/specs/beta-onboarding/spec.md`: line 4, "register the backup job in the first host-install PR on macOS only" and the checklist item "the corpus deploy key on GitHub"; line 120, "The backup restore drill SHALL also have passed."

#### Scenario: A host install with a backup job file
- **WHEN** the host install runs on a machine where an earlier `cairn backup init` left a job file
- **THEN** no backup service is registered, and the install output does not claim a backup exists

### Requirement: Old member snapshot folders are removed
When the member snapshot producer is gone, member setup and uninstall SHALL remove the folders earlier builds left under the member's corpus root (`snapshots/`, `leases/`, `repo/`, and the `current` pointer, or `current.json` on Windows) and name each path removed. They SHALL never remove or change the host's authoring folder: when the corpus root is, contains or sits inside the configured authoring folder, they SHALL refuse by name and remove nothing. Evidence for the need: on the operator's member Mac on Nov 11 2026, `snapshots/` held 275 snapshots totalling 32 GB with 1,468 lease files, while the live snapshot was 123 MB.

#### Scenario: A member upgraded from an earlier build
- **WHEN** member setup runs on a machine whose corpus root holds `snapshots/`, `leases/`, `repo/` and `current` from an earlier build
- **THEN** those paths are gone, the output names each one, and nothing else under the corpus root changed

#### Scenario: A host folder beside the corpus root
- **WHEN** the same cleanup runs on a machine that also holds a host authoring folder beside the corpus root, with neither path inside the other
- **THEN** the cleanup removes the old folders and the authoring folder is unchanged, byte for byte

#### Scenario: A host folder that overlaps the corpus root
- **WHEN** the corpus root is, contains or sits inside the authoring folder
- **THEN** the cleanup refuses by name and removes nothing
