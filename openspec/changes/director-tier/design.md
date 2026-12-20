## Context

The Linear project "Director tier" grew ticket by ticket, with no OpenSpec change behind it. On Dec 18 2026 it had 25 open tickets, 53 done and 4 canceled. Tracked Work reads a project's plan only from a keel, so the open tickets showed outside any wave map. This change records the open tickets as they stand in Linear. It does not change their scope or file new tickets.

The open work falls into five tracks:

- Management nodes (container CAI-4926): directors and orchestrators get their own node, the plane fixes each node's role and crew at admission, saves launches, checks management actions, and brokers GitHub operations. The director inbox (CAI-5205 and its agent-config follow-up CAI-6099) sits under the same container.
- The host rulings store (container CAI-5888): CAI-5942 switches every agent-config caller to the store at once.
- The GitHub write lockdown (containers CAI-4792, CAI-4793 and CAI-4794 under the finished CAI-4788): the remaining work is OPS on GitHub settings and machine tokens.
- Director dispatch: CAI-6169 starts new orchestrators with no parent. Its Cairn CLI prerequisite is in another project.
- One standalone bug: CAI-5886, `cairn ask get` on a member.

## Goals / Non-Goals

**Goals:**

- Every open ticket in the project appears exactly once in the keel, so Tracked Work shows none outside.
- Every keel edge is a Linear "blocks" relation, so Tracked Work reports no dependency disagreement and the ready set matches what an orchestrator would dispatch.

**Non-Goals:**

- Re-scoping, re-classing or splitting tickets. Class labels are copied from Linear as they stand.
- Recording the 57 finished or canceled tickets; the keel tracks open work only.

## Decisions

- Containers are rows, not only headings. The repository's convention is that group headings are containers, but the operator asked for every open ticket to be bound, and six open tickets are pure containers whose work lives in their children (CAI-4926, CAI-4948, CAI-5888, CAI-4792, CAI-4793 and CAI-4794). Each is an OPS row with no PR whose Done condition is that its children have landed. Alternative rejected: omitting containers, which leaves them off the wave map.
- A container depends on its open children, and so does CAI-4804, an OPS ticket whose child CAI-4904 is its first step. That is 17 edges. Tracked Work reads dependencies only from Linear "blocks" relations, so on Dec 18 each of those 17 edges was also added to Linear as "child blocks parent". With the 13 "blocks" relations that already linked open tickets, the keel's 30 edges and Linear agree one to one. Alternative rejected: keeping the parent edges in the keel only, which would show 17 standing disagreement notes on the project page.
- CAI-5205 is a parent with work of its own, and its child CAI-6099 is the agent-config follow-up that uses the inbox, not a prerequisite. CAI-5205 therefore does not depend on CAI-6099, and no relation was added between them; a blocks relation there would stop a CAI-5205 lane from starting.
- Blockers outside the open set are left out of the block. All 19 of them are done or canceled tickets in this project. CAI-6169's prerequisite, the Cairn CLI change, lives in another project, so that edge stays in Linear only.
- Class labels come from Linear (`judgment`, `standard`). The gate is `none` for OPS and container rows and for agent-config work (CAI-6099, CAI-5942, CAI-6169), and `mutation` for Cairn PR rows. Mutation testing stays paused until Web V1 ships, so the gate span is zero for now.
- CAI-5942 is in review and CAI-4803, CAI-4804, CAI-4815 and CAI-5205 are in progress. Their boxes stay unchecked until Linear marks them done.

## Risks / Trade-offs

- [A container row reads as dispatchable work] → each container row notes it has no PR and closes when its children land. It becomes ready only after they are all done, and then the project's orchestrator closes it; no lane is dispatched for it.
- [The keel drifts from Linear as tickets move] → tracker relations govern dispatch; the keel is updated in the same PR as any new ticket or relation in this project.
- [An OPS parent is held behind its child] → CAI-4804 waits for CAI-4904, which is the switchover's first verification step and has no open blocker of its own.
