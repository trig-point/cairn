## Why

Test diet closes with original per-package validity outcomes and merged PR evidence for later test files, a passing Linux `journeys` job from scheduled Nightly on main, and PR and package timing receipts. The timing receipts include a complete green scheduled Nightly with both Windows test steps. While any proof is missing, Test diet stays open and the closeout names the owning ticket. [Completion spec](specs/test-diet-completion/spec.md#requirement-the-project-closes-with-evidence-for-all-three-done-conditions)

## What Changes

- Use Nightly for the Linux journeys and package timing evidence. Keep the shared 150-second file ceiling and record the PR job timings.
- Track the deployed pairings and the Windows window watcher (CAI-3826) outside Test diet; CAI-3826 is in the Setup, uninstall and deploys project. The tickets first filed for the pairings (CAI-3324 and CAI-4459) are canceled. Installed product supplies their receipts after the nightly Install check.
- Record the disposition of each remaining Test diet issue and any open external blocker. CAI-3545 remains separate.

## Capabilities

### New Capabilities

- `test-diet-completion`: evidence for the remaining journey, time ceiling and validity conditions.

### Modified Capabilities

None under `openspec/specs/`. The predecessor diet change remains active. The deployed journey requirement in this change names the scheduling, runner and machine provisions it supersedes.

## Impact

Future tasks touch the Install runs workflow and its public-boundary journey drivers, the affected test packages, and the final evidence record. Sources for the predecessor rules are in [test-validity](../ci-and-codebase-diet/specs/test-validity/spec.md) and [CI pipeline](../ci-and-codebase-diet/specs/ci-pipeline/spec.md).
