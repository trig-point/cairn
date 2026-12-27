Every gate is `none` while mutation testing is paused for Web V1. Each task is one pull request. Each build ticket outside the approved projects in `scripts/lane-allowlist.json` needs its own entry with reason `operator-request` or `install-run-fix`.

Production cutover requires admitted target members (CAI-4171) and live backup proof (CAI-4121). Capacity placement and review service cutovers use the interfaces owned by CAI-2492 and CAI-4172.

## 1. Host profile

- [ ] 1.1 Add the host profile revision store with validation before every write. Prove forbidden drafts are rejected, restore preserves history under a fresh epoch and generic corpus surfaces exclude the profile.
- [ ] 1.2 Expose the validated revision operations through Cairn CLI. Prove a real managed lane can submit a proposal and cannot approve publication, rollback or live restore. Prove operator confirmation binds the reviewed action and profile identity, plus the verified backup digest for live restore.
- [ ] 1.3 Add inventory-based import for the first slice using the host validator. Prove forbidden sources and malformed entries are rejected, then preview the shared rules and orchestrator inventory against current source.

## 2. Fleet delivery

- [ ] 2.1 Serve approved revisions over the authenticated fleet connection. Prove a connected member reads the desired revision, obsolete epoch replies and receipts are rejected, and revoked members are refused.
- [ ] 2.2 Reconcile verified revisions in local member storage. Prove a missed publication is recovered, superseded staging is discarded and interrupted staging retains the last verified files.
- [ ] 2.3 Install the Claude Code adapter. Prove native discovery, required hook refusal, drift detection and pinned late skill reads in a real Claude process.
- [x] 2.4 Install and check the macOS Codex adapter against the verified member cache. Qualify native discovery, persisted trust, required-handler startup refusal and readiness drift. Follow-ups: CAI-4231 (native hook runner faults, merged: agent-config #711), CAI-4232 (exclusive skill pin), CAI-4233 (interactive pin and resume, task 3.2), CAI-4234 (Windows and non-shell tool coverage).

## 3. First workflow

- [ ] 3.1 Ship the ticketed orchestrator launch workflow over the existing Cairn lane command. Prove the existing approval refuses before spawn relay and approved starts preserve grouping and observed brief delivery.
- [ ] 3.2 Carry the profile identity through managed spawn. Prove the CLI and operator web paths supply it and that missing, unsupported or locally unverified identities are refused before creating a workspace.
- [ ] 3.2.1 Order final launch authorization with publication and restore at the host. Prove both publication orderings and that a resume verifies the original recorded pin before launch.
- [ ] 3.3 Record the first-slice cutover in the migration runbook. The rollout owner records the off-host restore receipt, native pilot, launch checks, production switch, offline catch-up and rollback proof.

## 4. Later coverage

- [ ] 4.1 Publish the remaining migration inventory in reviewable groups. Record the owner, disposition and native proof needed for each remaining skill or hook before filing its migration PR ticket.
- [ ] 4.2 Qualify Muse against the profile contract. Demonstrate native discovery and hook behavior, then record supported surfaces and any gaps.
- [ ] 4.3 Qualify Grok against the profile contract. Demonstrate whether Claude compatibility loads Cairn-managed content and enforces required hooks, then record supported surfaces and any gaps.
- [ ] 4.4 Qualify Gemini against the profile contract. Demonstrate native discovery and hook behavior, then record supported surfaces and any gaps.
- [ ] 4.5 Add the web profile editor against the CLI-backed revision operations. Prove the operator can review the exact diff and an agent with proposal authority is denied publication.

## 5. What leaves the shared agent configuration

The operator sorted the shared configuration on Dec 22, 2026. Nothing leaves before its new place works. Published text stays public for good, so only tools that serve building Cairn come into this repository.

- [x] 5.1 Every Claude model compacts at one default size, a new one included (CAI-6619) (merged: agent-config #678)
- [ ] 5.2 Two private tools leave for places of their own (CAI-6622)
- [ ] 5.3 The tools that only serve building Cairn move into this repository (CAI-6623)
- [ ] 5.4 A private model gateway leaves once provider settings carry it (CAI-6624)
- [ ] 5.5 One team's own skills get a private place of their own (CAI-6626)
- [ ] 5.6 The operator's personal skills, programs and rules move into the host profile (CAI-6625)
- [x] 5.7 A fix list for a lane goes out through one command that adds the approved lines (CAI-6629) (merged: agent-config #683)
- [x] 5.8 The hourly sync installs Codex's hooks, skills and helpers on every machine, or reports red (CAI-5842)
- [x] 5.9 A failed hourly sync on Windows or WSL tells the director and shows as failed, instead of result 0 and an ask to the operator (CAI-6648) (merged: agent-config #713)
- [x] 5.10 Claude hooks on native Windows start node directly, so one hook start costs 2 processes instead of about 15 (CAI-5420) (merged: agent-config #709)
- [x] 5.11 Native Windows no longer registers two Claude hooks that do nothing there: the Herdr state feed and kill-guard's session start (CAI-6710) (merged: agent-config #706)
- [x] 5.12 A hook that sends two telemetry events reads the key file and the repository once, not twice (CAI-6711) (merged: agent-config #707)
- [x] 5.13 A guard in Codex answers and ends before its telemetry is sent, so a refusal is not lost when time runs out (CAI-6709) (merged: agent-config #708). A guard that fails now blocks the command (CAI-4231, listed under 2.4)
- [x] 5.14 The Claude status line on native Windows starts node directly (CAI-6712) (merged: agent-config #710)
- [x] 5.15 The local telemetry log stays under a size limit instead of growing without end (CAI-6716) (merged: agent-config #712)
- [x] 5.16 The reminder to write a handoff ends once the session has written it, also on the machine that holds the corpus (CAI-6687) (merged: agent-config #715)
- [x] 5.17 The runner switch, first part of 5.3, is deleted instead of moved, since nothing reads it any more (CAI-6741) (merged: agent-config #716)
- [x] 5.18 The Mac install tests run the disposable-guest tool from this repository, second part of 5.3 (CAI-6743) (merged: #488)
- [ ] 5.19 The Windows install runs use the disposable-guest tool that this repository builds (CAI-6747)
- [ ] 5.20 agent-config drops its copy of the disposable-guest tool (CAI-6748)
- [x] 5.21 The keystroke probe runs from this repository against a Herdr it starts itself, third part of 5.3 (CAI-6769). The capacity benchmark stays out: task 1.1 of fleet-capacity-admission brings it here (merged: #521)
- [x] 5.22 agent-config drops its copy of the keystroke probe (CAI-6772) (merged: agent-config#723)
- [x] 5.23 The dry run of the shared-agents installer names the removal of a retired hook as its own action on a first install (CAI-5125) (merged: agent-config #725)
- [x] 5.24 A guard's telemetry sender ends within its time limit, instead of staying behind for a day (CAI-5843) (merged: agent-config #732)
- [x] 5.25 The Codex hook installer names the step and the kind of error that failed (CAI-5848) (merged: agent-config #727)
- [x] 5.26 The Claude installer removes its own link for every path that the install manifest drops, with no second list to edit (CAI-5890) (merged: agent-config #729)
- [x] 5.27 Grok's ticket-sizing check runs on node with the shared TypeScript check, instead of a deleted python file (CAI-5575) (merged: agent-config #738)
- [x] 5.28 Grok's drift-inventory and burn-window hooks run on node alone (CAI-5577) (merged: agent-config #741)
- [x] 5.29 The ticket checks react to Linear's current tools for saving a ticket, not only to the old one (CAI-6846) (merged: agent-config #740)
- [x] 5.30 The agent that files a ticket gets the ticket-sizing warning itself, not only the terminal (CAI-6855) (merged: agent-config #743)
- [x] 5.31 Grok's drift check compares with agent-config instead of the retired claude-config repository (CAI-6856) (merged: agent-config #744)
- [x] 5.32 Muse's and OpenCode's drift checks compare with agent-config through the shared inventory (CAI-6861) (merged: agent-config #746)

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": null, "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.2", "ticket": null, "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "none" },
    { "task": "1.3", "ticket": null, "noPr": null, "dependsOn": ["1.2"], "complexity": "judgment", "gate": "none" },
    { "task": "2.1", "ticket": null, "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "none" },
    { "task": "2.2", "ticket": null, "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none" },
    { "task": "2.3", "ticket": null, "noPr": null, "dependsOn": ["2.2"], "complexity": "judgment", "gate": "none" },
    { "task": "2.4", "ticket": null, "noPr": null, "dependsOn": ["2.2"], "complexity": "judgment", "gate": "none" },
    { "task": "3.1", "ticket": null, "noPr": null, "dependsOn": ["1.3"], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": null, "noPr": null, "dependsOn": ["2.3", "2.4", "3.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.2.1", "ticket": null, "noPr": null, "dependsOn": ["3.2"], "complexity": "judgment", "gate": "none" },
    { "task": "3.3", "ticket": null, "noPr": null, "dependsOn": ["3.2.1"], "complexity": "judgment", "gate": "none" },
    { "task": "4.1", "ticket": null, "noPr": null, "dependsOn": ["3.3"], "complexity": "judgment", "gate": "none" },
    { "task": "4.2", "ticket": null, "noPr": null, "dependsOn": ["3.3"], "complexity": "judgment", "gate": "none" },
    { "task": "4.3", "ticket": null, "noPr": null, "dependsOn": ["3.3"], "complexity": "judgment", "gate": "none" },
    { "task": "4.4", "ticket": null, "noPr": null, "dependsOn": ["3.3"], "complexity": "judgment", "gate": "none" },
    { "task": "4.5", "ticket": null, "noPr": null, "dependsOn": ["3.3"], "complexity": "judgment", "gate": "none" },
    { "task": "5.1", "ticket": "CAI-6619", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.2", "ticket": "CAI-6622", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.3", "ticket": "CAI-6623", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.4", "ticket": "CAI-6624", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.5", "ticket": "CAI-6626", "noPr": null, "dependsOn": ["5.4"], "complexity": "standard", "gate": "none" },
    { "task": "5.6", "ticket": "CAI-6625", "noPr": null, "dependsOn": ["3.3"], "complexity": "standard", "gate": "none" },
    { "task": "5.7", "ticket": "CAI-6629", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.8", "ticket": "CAI-5842", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.9", "ticket": "CAI-6648", "noPr": null, "dependsOn": ["5.8"], "complexity": "standard", "gate": "none" },
    { "task": "5.10", "ticket": "CAI-5420", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.11", "ticket": "CAI-6710", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.12", "ticket": "CAI-6711", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.13", "ticket": "CAI-6709", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.14", "ticket": "CAI-6712", "noPr": null, "dependsOn": ["5.10"], "complexity": "standard", "gate": "none" },
    { "task": "5.15", "ticket": "CAI-6716", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "5.16", "ticket": "CAI-6687", "noPr": null, "dependsOn": [], "complexity": "mechanical", "gate": "none" },
    { "task": "5.17", "ticket": "CAI-6741", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.18", "ticket": "CAI-6743", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.19", "ticket": "CAI-6747", "noPr": null, "dependsOn": ["5.18"], "complexity": "standard", "gate": "none" },
    { "task": "5.20", "ticket": "CAI-6748", "noPr": null, "dependsOn": ["5.19"], "complexity": "standard", "gate": "none" },
    { "task": "5.21", "ticket": "CAI-6769", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.22", "ticket": "CAI-6772", "noPr": null, "dependsOn": ["5.21"], "complexity": "mechanical", "gate": "none" },
    { "task": "5.23", "ticket": "CAI-5125", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.24", "ticket": "CAI-5843", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.25", "ticket": "CAI-5848", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.26", "ticket": "CAI-5890", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.27", "ticket": "CAI-5575", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none", "waitsFor": "CAI-5470 is merged; it brings the shared TypeScript sizing check." },
    { "task": "5.28", "ticket": "CAI-5577", "noPr": null, "dependsOn": ["5.27"], "complexity": "standard", "gate": "none" },
    { "task": "5.29", "ticket": "CAI-6846", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none", "waitsFor": "CAI-5470 is merged; both change the same ticket-sizing files." },
    { "task": "5.30", "ticket": "CAI-6855", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "5.31", "ticket": "CAI-6856", "noPr": null, "dependsOn": ["5.28"], "complexity": "standard", "gate": "none" },
    { "task": "5.32", "ticket": "CAI-6861", "noPr": null, "dependsOn": ["5.31"], "complexity": "standard", "gate": "none" }
  ]
}
```
