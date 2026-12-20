# Tracked work deploy status archive

CAI-5374 removes deploy status from the tracked work state before V1. The operator decided on Dec 6, 2026 that V1 has no deploy status: an item is Done when every linked PR of its completed members is merged, and Waiting for deploy goes. CAI-5451 brings deploy status back once each release tag records the tickets and PRs it shipped. CAI-5275 (the deploy record read) was never built; it stays in the backlog, related to CAI-5451.

The same change takes Unreachable out of the item state, because trust is now shown per source (CAI-5410), so the per-read reports and the last known result that explained Unreachable are removed with it.

## Restore point

- Commit: `18d92462bba61e9ca64677a04528bd21689a40b7`.
- Origin branch: `archive/tracked-work-deploy-status`, SHA `18d92462bba61e9ca64677a04528bd21689a40b7`.
- Origin tag: `archive-tracked-work-deploy-status`, SHA `18d92462bba61e9ca64677a04528bd21689a40b7`.

Restore the reducer, its tests and the spec text below from the tag, then reapply them on the current state rules. Do not replace the current files wholesale: the state now comes from each scope's latest confirmed result, not its latest attempt.

## What stays in the code

The merged contract keeps the deploy evidence role, its snapshot and refresh scope schemas, and `DEPLOY_RECORD_CONNECTION_ID` (`packages/contract/src/tracked-work.ts`). The store keeps its deploy subject and target checks (`packages/sidecar/src/tracked-work-store.ts`). Nothing writes or reads deploy rows today. CAI-5451 can reuse them.

## Removed from the reducer

From `packages/sidecar/src/tracked-work-state.ts` at the restore point:

- `ItemEvidence.deploy`, `WalkInput.deploySubject`, and `Chain.deploy` and `Chain.merged`.
- The deploy view in `walk()`, which built a deploy scope only from a complete set: every listed member present, every completed member's links read, and every linked PR read alike by each member that links it.
- `Coverage` and `coverageOf()`: one verified coverage entry per repository; two entries for one repository, or an entry with no ancestry answer for a revision in its scope, gave Unreachable with an `inconsistent` request.
- `mergedRevisions()`: the distinct repository and revision pairs of the merged PRs.
- Step 6 in `decideDelivery()`: the deploy read under the required-read rule, then Done when every delivered revision was covered and Waiting for deploy otherwise.
- The deploy entry in `Evaluation.reportRemaining()`.
- The policy's `refreshIntervalMs.deploy` and `deployTargetKey` (`packages/contract/src/tracked-work.ts`), and the `waiting-for-deploy` state.

Removed with Unreachable in the same change: `requiredRead()`, the `Evaluation` class and its read reports (`ReadReport`, `reportRemaining`, `reportKey`, `readOrderKey`, `byMember`), `lastUsable()` and the `lastKnown` result with its `previous` input, and the `unreachable` state.

The done check `merged-prs-deployed` is renamed `merged-prs`. No stored item used the old value: items are registered only through CAI-5279's API, which is not built.

## Removed tests

From `packages/sidecar/test/tracked-work-state.test.mts` at the restore point:

- "deploy reads and absences expire one millisecond past their interval": a deploy read or absence current at the interval and stale 1 ms past it.
- "deploy coverage: shared revisions, rollbacks, conflicting entries, missing ancestry answers and dangling links": two PRs delivering one revision, a rollback that waits, conflicting entries in either order, a missing ancestry answer, an uncovered repository, and a dangling link beside a merged PR.
- "a member confirmed absent holds the saved deploy read as earlier evidence and builds no partial scope".
- In "the last usable result survives repeated unavailable results and later reads stay visible": an open PR that merges moves Done to Waiting for deploy.
- In "spec scenarios decide state at the right step": only the merged replacement of a superseded PR needs deployment, and an abandoned item keeps a failed deploy read visible.
- In the model test: the `deploy` event, `deployState()`, the fixed red control (a merged PR beside a readable deploy record without its revision is Waiting for deploy, never Done), and the fixed history where a second PR merges after the deploy read.

Removed with Unreachable: "each member's last merge result on a shared PR stays visible after one member reopens" (read reports) and the last usable result checks.

## Removed spec text

From `openspec/changes/tracked-work-items/specs/tracked-work-items/spec.md` at the restore point, with the same text in `design.md`:

- "V1 SHALL accept only the typed done check that verifies deployment for every merged PR found at step 5."
- "The deployment reader SHALL read the host deploy record on the host through a read-only adapter and report a missing record separately from an unreadable record." and the scenario "The host deploy record cannot be read".
- "The typed done check SHALL distinguish origin evidence from deployment evidence."
- "Deploy evidence must cover the current deployment target and be within its refresh interval."
- "Use the current verified deployment for the matching repository. Its deployed revision must equal or descend from the delivered revision according to the revision ancestry used by the host deploy reader. A verified rollback replaces earlier coverage."
- The step 6 rows:

| Step | Evidence | Observation | Result |
| --- | --- | --- | --- |
| 6 | Host deploy record | Required read is unread, stale, failed, or confirmed absent | Apply the required-read rule. |
| 6 | Host deploy record | A merged PR's repository is outside the record's coverage | Waiting for deploy with `No deploy evidence for <repo>`. |
| 6 | Host deploy record | A covered repository lacks a current verified deployment containing a delivered revision | Waiting for deploy. |
| 6 | Host deploy record | Every delivered revision is covered by a current verified deployment | Done. |

- Scenarios removed: "A readable deploy record has no matching deployment", "No matching proof of deployment", "A repository is outside deployment coverage", "A later verified deployment contains the delivered revision" and "A rollback drops the delivered revision".
- Scenarios narrowed to merge only: "Review, merge, and deploy are distinct", "A deployed PR does not complete an open member", "The operator abandons work awaiting deployment", "The operator abandons an item during a failed deploy read", "Deployment evidence is unavailable while work is open" and "A completed issue links to an open PR that later merges".
- From `design.md`: the risk "A merge can look like completion" and the open question on which deploy record fields prove coverage for a squash merge, a rollback, or a project covering several repositories.

## Removed task

Task 1.4 leaves V1. From `openspec/changes/tracked-work-items/tasks.md` at `2c5285b3e` (the keel block conversion):

- [ ] 1.4 Collect verified deployment observations from the host deploy record with repository coverage and revision ancestry through a read-only adapter on the host

Its keel block entry, whose only edge was 1.4 depending on 1.1 (no task depended on 1.4):

```json
{ "task": "1.4", "ticket": null, "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "mutation" }
```

Removed with it: "For 1.3 and 1.4, smoke the real read boundaries ... Resolve the deploy record question in the design before implementing 1.4.", task 2.1's "a typed deploy check for merged PRs" and its red flip "that accepts merge without deployment", the ancestry rule reference, and the tasks.md copy of the step 6 rows listed above.

## Open finding for CAI-5451

The R1 review of #2657 found that the restored reducer can bring Done back after a verified rollback: a real store replay read Done for revision r1, Waiting for deploy after a rollback under {r1, r2}, then Done again with no refresh request once the second link was removed. A newer verified rollback must invalidate older coverage for the same target and repository. Any deploy status built for CAI-5451 needs that rule and a test for it.
