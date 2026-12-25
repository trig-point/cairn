## Context

The project runs replace-then-retire: build and prove the replacement, cut the fleet over, tag v1.0.0, then delete what no live machine or caller uses. The threat model is a single operator: guard against agent mistakes and unauthenticated internet access, not a hostile local user.

## Decisions

- One ticket is one PR. CAI-6028 and CAI-6030 are operations tasks with a recorded result instead of a merge.
- CAI-6024 lands first because the v0.24.0 cutover (CAI-6028) needs it, and ticketed lane starts after the cutover light up Tracked Work.
- CAI-6029 had to wait for three good automatic install runs in a row on the home guests after CAI-6026. They passed on Dec 25, 2026, and the operator confirmed that the cloud route goes. CAI-7033 goes first, because the private install workflows still call the code that CAI-6029 deletes.
- CAI-5692 is a judgment ticket and gets an approach pass before its lane. It is also blocked by CAI-5273 in another project; that edge stays in Linear only, because the keel block lists edges between this change's tasks.
- The dependency edges in the keel block match Linear's blocked-by relations one to one.

## Risks

The cutover touches every member. CAI-6030 re-verifies the live lane matrix and fresh Mac and Windows installs before the tag.
