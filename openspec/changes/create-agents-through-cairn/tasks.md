Each task is one pull request and one Linear ticket. Checked tasks cite their merged receipt PRs. External prerequisites are named separately. No task turns these reports into readiness, prompt acceptance or input refusal.

## 1. Capture what each agent really reports

- [x] 1.1 Record Claude Code hook and status-line evidence and its limits (CAI-4609, PR #2386)
- [x] 1.2 Record Codex hook, model and interrupt evidence and its limits (CAI-4610, PR #2385)
- [ ] 1.3 Reuse provider-settings lifecycle receipts and capture only missing Antigravity status-line fixtures: prove per-launch injection, status-line passthrough, pre-first-prompt idle, and working/model/effort values, or record the gap
- [ ] 1.4 Add `fresh-sign-in-events.jsonl` and `fresh-sign-in-receipts.md` under `packages/connector/test/fixtures/fresh-sign-in/`: sanitized Claude Code and Codex receipts by kind, Windows/macOS test platform, CLI version and launch policy; capture sign-in, trust, real input acceptance, launch briefs and abandonment, label each route pass, fail or unsupported, and change no product code

## 2. Contract and reporting path

- [x] 2.1 Define report and feed fields for typed facts, diagnostics and model/effort source, with old-peer downgrades; add no readiness or settlement fields (CAI-4612, PR #2398)
- [ ] 2.2 Add the bounded local reporter, unreadable and oversize receipt diagnostics, and fail-open behaviour on socket loss
- [ ] 2.3 Define and verify the private test-launch carrier at the bounded local socket; use fixture-injected proof to reject old, unproven or subagent reports without storing raw input, and leave live carrier production to 3.2
- [ ] 2.4 Forward typed facts and integrity status to the sidecar; reconcile reconnects without old-session replay or claiming a reporting lease
- [ ] 2.5 Count generic receipt failures with fixed labels and expose them to the fleet diagnostics pipe before any vendor adapter is needed
- [ ] 2.6 Persist ordered, current per-fact readings with turn/session checks and reset; cover delayed, duplicate, interleaved and lost events, including failed or interrupted turns with no Stop
- [ ] 2.7 Publish enrolled adapter validation counts and unverified-version flags through the diagnostics pipe, with Claude Code and Codex fixtures; live Gemini diagnostics join through 3.8

## 3. One state source per agent kind

- [ ] 3.1 Define the per-kind fact adapter and independent closed-kind coverage; give Muse an explicit no-source row with unchanged behaviour
- [ ] 3.2 Mint and inject the private carrier only for qualified opt-in test launches; compose Claude Code reporting using one verified settings file and prove the original status line and normal launches stay unchanged when the reporter is missing
- [ ] 3.3 Map and validate captured Claude Code facts and the checked version range; prove a bounded real connector receipt on a qualified test route without classifying input readiness
- [ ] 3.4 Map events from the captured isolated Codex receipt and validate versions; record Interrupt and no live effort without changing managed-profile hook trust or Windows launch support
- [ ] 3.5 Register reporting against the existing Gemini kind, presence checks and conversation binding from provider-settings; change no launch or refusal policy
- [ ] 3.6 Map sanitized Antigravity status-line fixtures to typed facts and validate event shape and version without running an agent or claiming live support
- [ ] 3.7 Produce opt-in Antigravity launch proof on an already qualified private provider-settings route: preserve the user's status command while injecting the wrapper and private carrier, and verify the current process and root conversation; record unsupported if either proof is missing
- [ ] 3.8 Prove a live bounded Antigravity receipt, diagnostics and Fleet value display against 3.7's verified injection and process/root proof; do not dispatch on an unsupported receipt or enable a normal launch route

External prerequisites: `provider-settings` 3.1, 3.2, 3.3, 3.7 and 3.8 supply kind, presence and lifecycle evidence for 1.3 and 3.5. Task 3.7 requires the private pilot and a qualified installed route (provider-settings 5.1 and 5.2 or the route-specific equivalent); those alone do not prove reporting injection or process binding. Record these dependencies on the implementation tickets.

## 4. Show reported values

- [ ] 4.3 Publish the model and effort of a Claude, Codex or Gemini agent's last answer, read from its session file in file order, else the at-start value, each with its source; mark effort unconfirmed after an effort key until a later request answers, without changing recorded launch or restart inputs
- [ ] 4.4 Show model and effort sources, unknown counts and unverified versions in the fleet; do not change readiness or show an enforcement decision

## 5. Add CLI commands for lanes

- [ ] 5.1 Add remote `cairn lane prompt --file`; preserve automation origin, composer guard and existing lease and delivered/pending/accepted outcomes, with no implicit takeover
- [ ] 5.2 Add `cairn lane read` by reusing the bounded recent-pane reader for authenticated operators authorized for the verified current managed occurrence; prove lane-only and replaced-target requests disclose no text, with no new member-wide grant
- [ ] 5.3 Add `cairn lane close` for authenticated operators authorized for the verified managed target; delegate to Remote agent kill for the session or occurrence lease, explicit takeover and reported outcomes, proving no close under a foreign lease without takeover, no close of a replacement, no success on acknowledgement alone and no worktree change
- [ ] 5.4 Add one authenticated fleet resolver for the new commands; require a complete fleet only for bare names, recheck the exact occurrence, and leave existing caller routes, the no-brief `--pane` form and the approval adapter unchanged

## 7. Observe existing writes

- [ ] 7.1 Count known managed, known unmanaged and unproven inputs at existing boundaries; count unanswered origin and unsupported routes separately, and treat a missing marker or older peer as unproven without changing any admission
- [ ] 7.4 Expose already proven POSIX launch evidence bound to the marked process, birth, generation and leg; a missing marker, older peer or unreadable record is unproven, not unmanaged, and no Windows proof or input authorization is added

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "1.2", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "1.3", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "1.4", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "2.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null },
    { "task": "2.2", "ticket": null, "noPr": null, "dependsOn": ["2.1"], "complexity": "standard", "gate": null },
    { "task": "2.3", "ticket": null, "noPr": null, "dependsOn": ["2.1", "7.4"], "complexity": "judgment", "gate": null },
    { "task": "2.4", "ticket": null, "noPr": null, "dependsOn": ["2.6"], "complexity": "judgment", "gate": null },
    { "task": "2.5", "ticket": null, "noPr": null, "dependsOn": ["2.2", "2.3"], "complexity": "standard", "gate": null },
    { "task": "2.6", "ticket": null, "noPr": null, "dependsOn": ["2.3"], "complexity": "judgment", "gate": null },
    { "task": "2.7", "ticket": null, "noPr": null, "dependsOn": ["2.5", "3.3", "3.4"], "complexity": "standard", "gate": null },
    { "task": "3.1", "ticket": null, "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": null },
    { "task": "3.2", "ticket": null, "noPr": null, "dependsOn": ["1.1", "2.2", "2.3"], "complexity": "judgment", "gate": null },
    { "task": "3.3", "ticket": null, "noPr": null, "dependsOn": ["2.6", "3.1", "3.2"], "complexity": "standard", "gate": null },
    { "task": "3.4", "ticket": null, "noPr": null, "dependsOn": ["1.2", "2.2", "2.6", "3.1"], "complexity": "judgment", "gate": null },
    { "task": "3.5", "ticket": null, "noPr": null, "dependsOn": ["1.3", "3.1"], "complexity": "standard", "gate": null },
    { "task": "3.6", "ticket": null, "noPr": null, "dependsOn": ["3.5"], "complexity": "standard", "gate": null },
    { "task": "3.7", "ticket": null, "noPr": null, "dependsOn": ["3.2", "3.5", "7.4"], "complexity": "judgment", "gate": null },
    { "task": "3.8", "ticket": null, "noPr": null, "dependsOn": ["2.7", "3.6", "3.7", "4.4"], "complexity": "judgment", "gate": null },
    { "task": "4.3", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "standard", "gate": null },
    { "task": "4.4", "ticket": null, "noPr": null, "dependsOn": ["2.7", "4.3"], "complexity": "standard", "gate": null },
    { "task": "5.1", "ticket": null, "noPr": null, "dependsOn": ["5.4"], "complexity": "judgment", "gate": null },
    { "task": "5.2", "ticket": null, "noPr": null, "dependsOn": ["5.4"], "complexity": "judgment", "gate": null },
    { "task": "5.3", "ticket": null, "noPr": null, "dependsOn": ["5.4"], "complexity": "judgment", "gate": null },
    { "task": "5.4", "ticket": null, "noPr": null, "dependsOn": ["7.4"], "complexity": "judgment", "gate": null },
    { "task": "7.1", "ticket": null, "noPr": null, "dependsOn": ["7.4"], "complexity": "judgment", "gate": null },
    { "task": "7.4", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": null }
  ]
}
```
