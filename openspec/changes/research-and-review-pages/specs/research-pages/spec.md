## ADDED Requirements

### Requirement: The run list shows settled runs and says so
The run list SHALL show settled runs only, newest first, and SHALL carry the visible label "Only settled runs are listed".

#### Scenario: The label shows
- **WHEN** the run list opens
- **THEN** the line "Only settled runs are listed" shows above the list

### Requirement: The run page leads with the tally and shows the report
The run page SHALL show the research question, the tally (claims checked, distinct sources, verified, thrown out split into quote not on page, no citation, unreadable and rejected by the guard, needs a human, Other, and contradictions as "not checked" unless a contradiction check ran), then the newest report version rendered as text. Every claim checked SHALL fall in exactly one of verified, thrown out, needs a human and Other, so those four figures add up to claims checked. A claim ruled supported SHALL count in verified and a claim ruled unsupported in thrown out, each shown as ruled apart from the quote checks, so after rulings thrown out has a fifth group, "ruled unsupported". Other SHALL count only a claim resolved as dismissed and a claim with an outcome the page does not recognise, and SHALL be shown, with its reasons, whenever it is not zero. A roster claim with no verification outcome was not checked: it SHALL NOT count in claims checked or in any of the four figures, and when there is one the tally SHALL show "N claims not checked" beside claims checked. Quote verification SHALL be described as the quote being found on the cited page, never as the claim being true. No provider SHALL get a score or rank.

#### Scenario: The real escape-rate run
- **WHEN** the page opens the run with 48 claims, 30 sources, 28 quote verified, 5 not on page, 7 no citation, 2 unreadable, 0 rejected and 6 needing a human
- **THEN** those numbers show, Other reads 0 and is not shown, contradictions read "not checked", and the report follows

#### Scenario: Dismissed and unrecognised outcomes are counted
- **WHEN** a run's roster has 11 claims: 6 quote verified, 2 needing a human, 1 resolved as dismissed through the CLI, 1 whose outcome is `FUTURE_KIND`, and 1 with no verification outcome
- **THEN** Verified reads 6, Needs a human reads 2, Other reads 2 with "1 dismissed" and "1 unrecognised outcome", Thrown out reads 0, the four figures add up to 10 claims checked, and the tally shows "1 claim not checked"

#### Scenario: A run with no recorded report
- **WHEN** the run has no version 1
- **THEN** the page shows the tally and says the report was not recorded, never an empty report

### Requirement: Each tally opens its claims
Every tally figure SHALL link to the list of claims behind it, grouped by outcome, each with provider, claim, source and excerpt, and a missing citation or excerpt shown as missing.

#### Scenario: Thrown out drill-down
- **WHEN** the operator opens Thrown out on the escape-rate run
- **THEN** 14 claims show in four groups, and the rejected-by-guard group shows zero with its label

### Requirement: Each claim has a receipts screen
Selecting a claim in any drill-down or on the ruling screen SHALL open its receipts screen, showing the claim text, its verdict (the check's outcome, or the ruling when one exists), each source it cites with that source's URL (a source with no URL reads "no URL recorded"), the verifier's note, and its ruling history. Each ruling history row SHALL show the resolver, the ruling, the note (or "no note") and the report version that ruling produced; a ruling that produced no version (one the CLI recorded on a run with no report) SHALL read "no version". The history SHALL show rulings recorded at research-runs.db revision 2 as well as 3. A claim with no ruling SHALL say it has not been ruled.

#### Scenario: A ruled claim's receipts
- **WHEN** claim 2 (`42`) of verify run `S:verify-1` cites one source `https://example.org/tank-spec`, it needed a human, its verifier note is the judge's rationale `the page gives 42 for the 2024 model only`, it was ruled supported by `operator` with note `checked the spec sheet`, and that ruling produced version 2, and the operator opens its receipts screen
- **THEN** the screen shows claim text `42`, verdict "Ruled supported", the source `https://example.org/tank-spec`, the note `the page gives 42 for the 2024 model only`, and one ruling history row reading `operator`, supported, `checked the spec sheet`, version 2

#### Scenario: An unruled claim's receipts
- **WHEN** the operator opens the receipts screen of a needs-a-human claim with no ruling and one source with no URL
- **THEN** the verdict reads "Needs a human", the source reads "no URL recorded", and the ruling history says the claim has not been ruled

### Requirement: Versions show what changed
The page SHALL show the newest version by default, a way to read version 1 unchanged, and a What changed list that names each ruling (claim, ruling, note, resolver, version) and the report lines it changed. Human rulings SHALL be labelled as rulings, apart from quote checks, in the tally and in the text. When the run's report is also a published AIDB document, the link to it SHALL be labelled as version 1, because rulings never change the published document.

#### Scenario: After rulings
- **WHEN** five claims of the escape-rate run have been ruled, four supported and one unsupported
- **THEN** the newest version is version 6, Verified reads 32 split 28 quote found and 4 ruled, Thrown out reads 15 split 14 and 1 ruled unsupported, Needs a human reads 1, Other reads 0, and version 1 still reads as first recorded

#### Scenario: The published document stays version 1
- **WHEN** a run with a published AIDB document receives a ruling
- **THEN** a new stored version appears, the document link is still labelled version 1, and the document's text is unchanged

### Requirement: The ruling screen settles needs-a-human claims
The ruling screen SHALL list the run's needs-human claims with each claim's text, excerpt, source, provider, the plain-English reason it needs a human and the judge's rationale. For a claim whose verify run has a recorded report (version 1), it SHALL offer Supported, Unsupported (each with an optional note) and Skip. For a claim whose verify run has no recorded report, it SHALL show the line "No report recorded for this run" in place of the ruling controls and SHALL send no action for it. Each ruling SHALL send one `research.rule` action and SHALL show every outcome its row in the wire contract (`design.md`) names: `version-written` as the new version with a link to it; `refused` as the refusal with its reason; `bundle-missing` as "Not configured: <key>" with no retry; the not-confirmed error as "not confirmed"; and the not-sent error as "Not sent: <cause>". After "not confirmed" and "Not sent" the screen SHALL offer a retry that reuses the same ruling id. The screen SHALL show how many claims wait across all runs.

#### Scenario: A ruling lands
- **WHEN** the operator rules one claim supported on a run with a recorded report
- **THEN** the claim shows as ruled, and the screen names the new version with a link to it

#### Scenario: A claim on a run with no report is not rulable
- **WHEN** the ruling screen lists claim 1 of verify run `S:verify-3`, which has no recorded report
- **THEN** the claim shows "No report recorded for this run" in place of Supported, Unsupported and Skip, and no `research.rule` action can be sent for it

#### Scenario: A refusal shows
- **WHEN** the action is refused because the claim was already resolved
- **THEN** the screen shows the refusal and leaves the claim's state as the store reports it

#### Scenario: A no-report refusal shows
- **WHEN** a ruling sent while the page still showed controls is refused with `no-report-version`
- **THEN** the screen shows the refusal, the claim stays in the list as not ruled, and its controls are replaced with "No report recorded for this run"

#### Scenario: The research host is not configured for rulings
- **WHEN** a ruling's reply is `bundle-missing` naming `researchReview.aidbMcp.serverPath`
- **THEN** the screen shows "Not configured: researchReview.aidbMcp.serverPath", leaves the claim open, and offers no retry

#### Scenario: Not confirmed
- **WHEN** no acknowledgement arrives for a sent ruling
- **THEN** the screen shows "not confirmed", never "refused", and its retry sends the same ruling id

#### Scenario: A busy research host
- **WHEN** a ruling's answer is the not-sent error with cause `busy`
- **THEN** the screen shows "Not sent: busy", leaves the claim open, and its retry sends the same ruling id
