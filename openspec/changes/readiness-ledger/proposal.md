## Why

Most of the proof that a change is ready exists today, and none of it stops a merge. GitHub requires two checks on main and neither reads a review. An agent types in the result of a review, and it often belongs to the crew whose change was reviewed. The readiness ledger answers one question from facts the host read itself: may this commit merge? When a proof is missing, old or unreadable, the answer is no.

The operator wants 1.0.0 to wait for it, and wants it "as small as 'really stops work when a proof is missing' allows".

It has to be worth something for one person with one computer and one login, whichever it is: Claude, Codex or Gemini. It needs no second company, no web address, no second machine, and no gateway beyond what setup installs. More models and machines make it stronger; the first green check doesn't need them.

## What Changes

- The review panel's own command stores each reviewer's answer on the host, and the host counts the result. **BREAKING** for scripts: at the end, `review_record` refuses a typed verdict or result.
- The host knows which checks a branch requires and judges each one by name, on its newest run for the exact commit. It can read one pull request fresh when asked.
- The host asks "may this ticket start?" at every start, from the command line or the web, and at first only records what it would have refused.
- One answer to "may this merge?", for one commit. It stops for three things: a required check that isn't green or can't be read, code without the review it needs, and a serious finding nobody has answered.
- A decision of the operator about how a product is built stands in the ledger with their words. Work that goes against it stops from the first day, at a start and in Cairn's merge command, until they have answered. Nobody else can end a decision.
- Whatever rests on the operator's words names the message they come from. The host finds that message and compares the words, and a stop or a ruling counts only once it has found them.
- The host knows which running agent works on each open pull request. A review for one that nobody works on doesn't start, so nothing is paid for it, and the board shows it.
- Cairn's own GitHub app sets that answer as a check on the commit of every open pull request. The operator makes the check required, per repository, after a trial. Cairn's own merge command asks once more right before it merges.
- Only the operator lifts a stop, for one pull request at one commit, with a reason. A setting can give one named agent that right for 1, 3, 7 or 14 days.
- On one login, Claude, Codex or Gemini, a review counts with two different models of that company. Cairn says plainly that this is a reduced setup, and what to add, until a second company is set up. Setup leaves the computer ready to review, and Cairn brings the instructions an agent needs.
- While the ledger can't be read, no commit gets a new yes, and the merge command stops. GitHub's own merge button still works for a commit that already had one; no check on GitHub can take that back.

After a repaired review one model that isn't the author's reads what changed, and the host keeps one receipt for that commit. The ledger starts to stop work when it has earned it: 200 merges in a row, at most two wrong stops, every planted mistake caught, and the operator's yes. Two things stop at once: work against a design decision, and a review for a pull request that no agent works on.

## Capabilities

### New Capabilities

- `readiness-ledger`: the host-written review record, the named checks, the start question, the answer to "may this merge?", its check on GitHub, lifting a stop, the operator's design decisions, the receipt for the operator's words, the agent that works on each pull request, and the trial before the ledger stops anything else.

### Modified Capabilities

_none_ (the board's rule about a repaired review changes in `tracked-work-items`, with CAI-7365)

## Impact

Code: `packages/review-store`, `packages/contract`, `packages/cli` (review panel, tracked-work command), `packages/sidecar` (GitHub reader, board, starts, a new answer and its store), `packages/mcp`, `apps/web` (start form, stops, one setting), and agent-config (review scripts, lane check, and the merge script, which then calls Cairn's command). Operations: one GitHub app and one changed rule per repository. It uses the review level from `move-pr-review-service` (CAI-5069) and needs the no-admin logins from `director-tier` (CAI-4804) before anything is stopped.
