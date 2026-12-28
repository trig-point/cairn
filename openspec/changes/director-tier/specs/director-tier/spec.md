## ADDED Requirements

### Requirement: Management nodes act only within their role and crew

The plane SHALL fix each node's role and crew at admission, from the operator's join approval, and SHALL check every action a management node takes against that role and crew. A management node SHALL only stage corpus items, never write them live.

#### Scenario: A management node acts outside its crew

- **WHEN** an orchestrator node asks the plane to act on a lane or node outside its crew
- **THEN** the plane refuses the action and names the role and crew it checked

#### Scenario: A member node is offered a management target

- **WHEN** a launch or report addressed to a management role reaches a member node
- **THEN** the member refuses it, and lanes report through the plane instead

#### Scenario: The operator adds a management node

- **WHEN** the operator runs `cairn setup --add-management` on the machine chosen for management nodes
- **THEN** setup builds the management image and opens management joins, and each node joins only after the operator approves its role and crew

### Requirement: The plane records every launch it dispatches

The plane SHALL save every launch before it dispatches it, SHALL let a director or orchestrator node hold at most one launch at a time, and SHALL declare a launch's successor only through its restart, resume and move paths, as a saved transfer that recovers after a crash.

#### Scenario: The plane restarts mid-transfer

- **WHEN** the plane stops after saving a transfer and before the successor starts
- **THEN** on restart it finishes or rolls back that transfer, and the node still holds one launch

### Requirement: GitHub changes reach main only through reviewed, green PRs

A host-side broker SHALL run typed GitHub operations for orchestrator nodes, with merge off unless GitHub itself enforces the reviewed verdict at the write. Main SHALL accept changes only through PRs with green required checks, and lane machines SHALL push with tokens that cannot administer the repository.

#### Scenario: An orchestrator asks the broker to merge

- **WHEN** an orchestrator node requests a merge and GitHub does not enforce the reviewed verdict for that repository
- **THEN** the broker refuses the merge

#### Scenario: A PR changes a workflow file

- **WHEN** a PR to main changes a file under `.github/workflows`
- **THEN** new workflow text reaches the branch only by the operator's press of Send to GitHub in Cairn, which is their approval of exactly the shown files; the required checks still apply
- **AND** workflow text that is already in the repository, also an older one, can be put on a branch again and merged without a press

#### Scenario: A lane machine tries an admin action

- **WHEN** a lane machine's token attempts a repository settings change
- **THEN** GitHub refuses it, because no lane machine holds an admin login

### Requirement: Orchestrators reach the director through its inbox

An orchestrator on any machine, the host included, SHALL reach the director through the director inbox with ask routing, and `cairn ask get` on any machine SHALL find an ask posted on the host.

#### Scenario: A member reads a host ask

- **WHEN** an orchestrator on a member machine runs `cairn ask get` for an ask posted on the host
- **THEN** it receives the ask instead of "Ask not found"

### Requirement: One rulings store binds every machine

Operator rulings SHALL live in one store on the Cairn host, and every agent-config reader and writer of rulings SHALL use that store, so a ruling made on any machine binds agents on every machine.

#### Scenario: A ruling is made on a member

- **WHEN** the operator records a ruling from a member machine
- **THEN** agents on every other machine read the same ruling from the host store

### Requirement: Only the operator takes a session from its holder

Taking a session away from its holder, and every other operator-only action, SHALL require the operator's verified Access identity.

#### Scenario: An agent tries to take a session

- **WHEN** an agent or a member without the operator's verified identity asks to take a session away from its holder
- **THEN** the plane refuses, and the session stays with its holder
