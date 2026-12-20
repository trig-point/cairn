## ADDED Requirements

### Requirement: Each release archive is published at a public URL with its checksum
Each Cairn release archive and its checksum SHALL be published at a public URL that needs no sign-in. The source repository SHALL stay private; only the built archive and its checksum are public.

#### Scenario: Fetching without an account
- **WHEN** a person with no GitHub account requests the release archive URL
- **THEN** the archive and its checksum download

### Requirement: The bootstrap fetches Cairn by URL and checks it
The bootstrap SHALL download the release archive by URL, verify it against the published checksum before unpacking, and refuse by name, stating both values, when they differ. It SHALL need neither the GitHub CLI nor a GitHub sign-in, and setup's prerequisite list SHALL no longer include the GitHub CLI. A bootstrap started for a given build SHALL still install exactly that build.

Replaces, in `openspec/changes/cross-machine-control-plane/specs/beta-onboarding/spec.md`: line 19, "GitHub CLI" in the list of prerequisites setup checks. It retires the GitHub CLI lookup and sign-in at `scripts/bootstrap-tools.mts:73-82`, the `gh release view` and `gh release download` calls at `scripts/bootstrap-checkout.mts:130-148`, and the GitHub CLI check at `packages/cli/src/setup-prerequisites.ts:29`.

#### Scenario: A clean machine with no GitHub CLI
- **WHEN** a person runs the bootstrap on a clean machine without the GitHub CLI
- **THEN** Cairn downloads, the checksum matches, and setup starts without asking for GitHub

#### Scenario: A corrupted download
- **WHEN** the downloaded archive does not match its checksum
- **THEN** the bootstrap stops before unpacking, naming the expected and actual checksums
