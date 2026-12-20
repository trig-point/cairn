## ADDED Requirements

### Requirement: Verified byte-fidelity transfer
The movement script SHALL transfer a session between machines with content verified by hash comparison after path rewriting, and MUST resume under the original session id with its recorded model restored. A hash mismatch MUST abort the transfer with the target cleaned up.

#### Scenario: Clean round trip
- **WHEN** a session is moved from machine A to machine B and resumed
- **THEN** the transferred content matches the source by hash (after deterministic path rewriting), the session id is unchanged, and the resumed session runs on the model stamped at export

#### Scenario: Corrupted transfer
- **WHEN** the post-rewrite hash comparison fails on the target
- **THEN** the script aborts loudly, removes the partial target state, and leaves the source untouched and resumable

### Requirement: Source tombstone at transfer commit
On successful transfer the script SHALL tombstone the source's resume handle (rename it and leave a marker naming the session's new home) so a bare resume against the stale source fails visibly instead of forking the session. The tombstone MUST be written only after the transfer is verified.

#### Scenario: Stale resume after movement
- **WHEN** anyone runs a bare resume against the source copy after a completed movement
- **THEN** the resume fails with the tombstone's pointer to the new home, and no stale session starts

#### Scenario: Failed transfer leaves no tombstone
- **WHEN** a transfer aborts before verification completes
- **THEN** the source resume handle is untouched and the session remains fully usable at the source

### Requirement: Movement repoints source-side consumers
The movement script SHALL update every source-side registry or index that names the session's location, so no consumer is left pointing at the tombstoned copy.

#### Scenario: Registry consistency after movement
- **WHEN** a movement completes
- **THEN** enumerating sessions on the source shows the moved session as relocated (not present-and-runnable), and enumerating on the target shows it as live
