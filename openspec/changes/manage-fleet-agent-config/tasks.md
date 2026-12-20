Every gate is `none` while mutation testing is paused for Web V1. Each task is one pull request. Each build ticket needs its own Web V1 freeze approval before work starts.

Production cutover requires admitted target members (CAI-4171) and live backup proof (CAI-4121). Capacity placement and review service cutovers use the interfaces owned by CAI-2492 and CAI-4172.

## 1. Host profile

- [ ] 1.1 Add the host profile revision store with validation before every write. Prove forbidden drafts are rejected, restore preserves history under a fresh epoch and generic corpus surfaces exclude the profile.
- [ ] 1.2 Expose the validated revision operations through Cairn CLI. Prove a real managed lane can submit a proposal and cannot approve publication, rollback or live restore. Prove operator confirmation binds the reviewed action and profile identity, plus the verified backup digest for live restore.
- [ ] 1.3 Add inventory-based import for the first slice using the host validator. Prove forbidden sources and malformed entries are rejected, then preview the shared rules and orchestrator inventory against current source.

## 2. Fleet delivery

- [ ] 2.1 Serve approved revisions over the authenticated fleet connection. Prove a connected member reads the desired revision, obsolete epoch replies and receipts are rejected, and revoked members are refused.
- [ ] 2.2 Reconcile verified revisions in local member storage. Prove a missed publication is recovered, superseded staging is discarded and interrupted staging retains the last verified files.
- [ ] 2.3 Install the Claude Code adapter. Prove native discovery, required hook refusal, drift detection and pinned late skill reads in a real Claude process.
- [x] 2.4 Install and check the macOS Codex adapter against the verified member cache. Qualify native discovery, persisted trust, required-handler startup refusal and readiness drift. Follow-ups: CAI-4231 (native hook runner faults), CAI-4232 (exclusive skill pin), CAI-4233 (interactive pin and resume, task 3.2), CAI-4234 (Windows and non-shell tool coverage).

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
    { "task": "4.5", "ticket": null, "noPr": null, "dependsOn": ["3.3"], "complexity": "judgment", "gate": "none" }
  ]
}
```
