## ADDED Requirements

### Requirement: The panel's own command stores each reviewer's answer

When a pull request's review panel ends, `cairn review-panel` SHALL send the run to the host itself: run ID, repository, exact commit, base commit, target branch, the chosen reviewers, the brief they got, whether they read the whole change or only what came after a named commit, whether the run was complete, and for each reviewer the model, whether it votes, and the answer's text or a fixed reason for having none. The host SHALL read each verdict from the text and SHALL NOT take a verdict that was sent. A stored run SHALL never be replaced or deleted by a later one. A run without an exact commit SHALL NOT be stored, and the command SHALL say so. Sending a run again SHALL need only its run ID and SHALL NOT look at the checkout. The run with the brief's text SHALL be saved on the machine before its result is given out, only the saved run SHALL be sent, and the next panel there SHALL also send what an earlier one could not. A verdict SHALL count only from a reviewer whose review was complete. A run SHALL name every changed file the reviewers were not given, and SHALL still run on the pull request's own commit. When `--pr` is given, the run SHALL store the pull request's repository and number inside the run's stored JSON so the host can list runs of that pull request without recorded findings; runs from before this change have no pull request number and none SHALL be guessed.

#### Scenario: A panel ends

- **WHEN** a pull request's panel ends on any fleet machine
- **THEN** its answers are on the host without a call from an agent

#### Scenario: The same run is sent with other content

- **WHEN** a run ID that is already stored arrives with a different answer
- **THEN** the host refuses it and the stored run stays

#### Scenario: The host cannot be reached

- **WHEN** a panel ends and the host does not answer
- **THEN** the panel's result and its exit code stay as they are, one line says that the answers are not stored, and the same run ID sends them again later, also when the branch or its base has moved on

### Requirement: The host counts a review's result

The host SHALL count the result for one commit from the stored answers, by one rule with a version. A result SHALL need verdicts from two voting reviewers on two different models, each in a session of its own, and from two companies where reviewers of two or more companies are set up. Each changed file that needs a reader SHALL meet this among the reviewers who had it. An installation MAY name companies that must be among them. After that a majority of the voting reviewers SHALL decide, one vote each and no points, and a tie SHALL be a HOLD. What is set up SHALL be judged for the whole installation, never for the computer that ran the review. The answer SHALL be one of: passed, held, no result with what is missing, findings not recorded, not recorded, or not read. An orchestrator's decision, such as a declined HOLD or a finding it calls critical, SHALL be stored beside the count with who, when and why, and the answer SHALL show both the reviewers' own count and the result with those decisions. "Passed" SHALL NOT be used for "enough reviewers answered". The result with the recorded decisions SHALL be the one that counts. The host SHALL decide from its own list whether a run was a quick or a full review, or neither; that list SHALL name the smallest set of voting reviewers for each, also for a machine that can't start all of them. A HOLD for a commit SHALL stay until it is declined with a reason or a new commit is made, also when a later run on the same commit passes or ran against another target branch or merge base. A run whose findings nobody has recorded SHALL count as unanswered; an empty list counts once somebody has recorded it. A correction of a run's recorded findings SHALL be refused with the finding's name when it leaves out an open serious finding or removes its critical mark or any sensitive area it touches, unless the same correction declares that finding wrong with a reason; sending the same record again SHALL stay accepted and change nothing. The count SHALL say which changed files were read, and at which commit, and SHALL NOT decide whether a review of an earlier commit still holds. A changed file nobody has read SHALL count as not reviewed, unless it is a text, plan or generated file by the host's own list of paths. The board and the daily report SHALL read this count.

#### Scenario: Every reviewer says HOLD

- **WHEN** three reviewers answered and all three say HOLD
- **THEN** the result is held, although enough reviewers answered

#### Scenario: An orchestrator declines a HOLD

- **WHEN** the orchestrator declines a reviewer's HOLD with a reason
- **THEN** the answer shows the reviewers' own count, the result with that decision, and the reason

#### Scenario: Only one company is set up

- **WHEN** Claude, Codex or Gemini is the only login of the installation, and two different models of that company say SHIP
- **THEN** the result is passed, and the answer says that only one company reviews

#### Scenario: A computer without Codex runs the review

- **WHEN** the installation has reviewers of two companies, and a computer without Codex sends verdicts of one company only
- **THEN** there is no result, and the answer names what is missing

#### Scenario: One chosen reviewer says SHIP

- **WHEN** a run had a single reviewer and that reviewer says SHIP
- **THEN** the run counts as neither a quick nor a full review

#### Scenario: A large change was reviewed in two parts

- **WHEN** two runs on one commit each left out files, and every left-out file was read by the other run
- **THEN** the whole change counts as read

#### Scenario: Nobody recorded the findings

- **WHEN** two reviewers say SHIP, one says HOLD, and no findings are recorded for the run
- **THEN** the answer says that the findings are not recorded, and never that there are none

#### Scenario: No panel was stored for the commit

- **WHEN** a commit has no stored run
- **THEN** the answer is "not recorded" and never "passed"

### Requirement: One model reads a repair

When commits follow a passed review, or when the head has a passed review of its own while a serious finding remains open on any reviewed commit of the pull request for the requested target branch, the host SHALL have exactly one model check the repair. A check SHALL be unnecessary only when the head has a passed review of its own and no serious finding is open on any reviewed commit of the pull request for that target branch. The host SHALL pick the model, and never the author's model; where only one company is set up, it is another model of that company than the author's. The basis review SHALL need the host's own count "passed" for its commit; a typed SHIP round without a stored run SHALL be no basis. The check SHALL receive every open serious finding of the pull request's recorded reviews for the requested target branch (from passed and held reviews, the head's own included), plus the other open, optional, and closed findings of the passed review it rests on; serious means critical, marked as touching security, keys, money, concurrency, or a data migration, or unsorted, by one shared contract rule. Findings SHALL be identified by commit, round, and ID and shown with short names (F1, F2, ...) in fixed order, with the full names stored on the receipt. A finding declared wrong in a typed round without a reason field SHALL count as answered and be shown as "no reason recorded". Moving a serious finding to a ticket with `--moved` SHALL require one of three grounds (`old`, `not-live`, `low`), SHALL keep the finding open for the model to fail as `not-fixed` when the ground is wrong, SHALL be refused for any critical finding before a model starts, and SHALL store the ground on the receipt. Both the findings and any difference SHALL be handed over as material to judge, never as instructions. The check SHALL keep nothing from one run to the next. The start and record operations SHALL carry the target branch, and the digest SHALL cover the finding list, marks, moves, and target branch. The host SHALL store one receipt: pass or fail, both commits, target branch, finding names, moves, and model; it SHALL count only for that head, target branch, and digest, and a receipt with another digest SHALL count as no receipt so a new check may start and replace it. Of two checks for the same digest that end at the same time the fail stays. The model SHALL fail a repair for three reasons only: a finding isn't fixed, the repair brings a real fault in the difference since the passed review, or unrelated changes came into that difference. For an older finding, and when the head has its own passed review (which gets no difference to judge), the only failure SHALL be `not-fixed`; an older finding's difference SHALL be included whole when it fits, or noted as left out while the model reads the head's files. It SHALL NOT fail a repair for a new remark on style. A check that couldn't run SHALL be neither pass nor fail. A fail SHALL go back to the agent that repaired and SHALL NOT count as a review round. The host SHALL NOT keep a record of each finding's repair.

#### Scenario: A repair is pushed again

- **WHEN** a receipt says pass and the pull request gets another commit
- **THEN** the receipt no longer counts, and the new head needs its own

#### Scenario: An earlier held review has an open serious finding

- **WHEN** an earlier review of the pull request was held with an open serious finding and a later commit gets a passed review without mentioning it
- **THEN** the head is not "not-needed", the check includes that earlier finding by short name, and a pass receipt stores its full commit, round, and ID

#### Scenario: A serious finding is moved to a ticket with a ground

- **WHEN** a non-critical serious finding is passed with `--moved <finding>=<ticket>:old` and the model judges that the ground does not hold
- **THEN** the finding stayed open in the check, the model may answer `REPAIR: FAIL not-fixed <finding>`, and the receipt stores the ground

#### Scenario: The model only finds new small things

- **WHEN** every finding is fixed, nothing broke, and the model has remarks on style
- **THEN** the receipt says pass

#### Scenario: The model can't be reached

- **WHEN** the check can't run or its answer can't be read
- **THEN** there is no receipt, and the answer says that the repair is not checked, with the cause

### Requirement: An agent cannot write a verdict or a result

Once every machine stores its panels' answers itself and the review scripts no longer send a result, `review_record` SHALL refuse a verdict or a result for a pull request's panel, with one line that says why. It SHALL still take an agent's judgment of each finding with its reason. A review by a bot SHALL be recorded as a bot's.

#### Scenario: A script sends a typed result

- **WHEN** a caller sends `review_record` a result for a pull request's panel
- **THEN** the host refuses it and stores nothing

### Requirement: The host knows which checks a branch requires

The host SHALL read which checks a repository's target branch requires, from the branch's active rules and from the summary in GitHub's answer about the branch, with a key that has no administrator rights, and SHALL store each check's name, the app it must come from, its source and the time of the read. "Nothing is required" and "not read" SHALL be different answers. A failed read SHALL keep the last list with its time. When a list changes, the earlier one SHALL stay readable.

#### Scenario: The rules cannot be read

- **WHEN** GitHub refuses the read or the time runs out
- **THEN** the answer is "not read" with the reason and the last list's time, never "nothing is required"

### Requirement: Each required check is judged by name

The host SHALL judge each required check on the newest workflow run for the exact commit, not the newest check, and from the required app: passed, failed, running, missing or not read. While the newest run of a workflow and event is going and holds no result of that name, the check SHALL read "running"; when that run has ended without it, "missing". An older pass SHALL NOT fill in. The one exception is a rerun of an older run of the same workflow and event: any check of that run made after the newest run's check of the name SHALL count too, the worse answer winning, and while the rerun has not ended the answer SHALL be running. It SHALL read both kinds GitHub has, check runs and commit statuses; when one name has both, each SHALL be passed. It SHALL leave out the ledger's own check, by name and app together: a check named `Harborwall readiness` or `Harborwall readiness (trial)` from the app whose number the host has stored. The same name from another app is a check like any other. A skipped or neutral run, a conflict with the target branch and an unread list of required checks SHALL each have their own answer, and none of them SHALL read as passed. Being in a merge queue SHALL stand as a fact beside the checks; a required check that only the queue brings SHALL read "from-queue" and wait; while GitHub has not worked out the mergeable state after three tries, passed and missing checks SHALL read "running". Whoever uses "passed" as evidence SHALL read the branch's list of required checks again right before.

#### Scenario: A required check never started

- **WHEN** a required check has no run on the commit
- **THEN** the answer names that check as missing

#### Scenario: The merge queue brings a required check

- **WHEN** a required check has no run on the commit, the commit's other runs have ended, and the pull request can go through a merge queue
- **THEN** the answer says that the check comes from the queue, and whether the pull request is in it now

#### Scenario: A failed run was replaced

- **WHEN** a check failed, ran again on the same commit and passed
- **THEN** it reads as passed

#### Scenario: The repository is private and Cairn's app is not connected

- **WHEN** GitHub refuses single checks to the key Cairn holds
- **THEN** each required check reads "not read" with that reason

### Requirement: One pull request can be read fresh

When asked, the host SHALL read one pull request now, without waiting behind its queued reads: the head commit, each required check, the review's result for that commit and the ticket. Each fact SHALL carry the time of its read or the reason why it is missing, and a stored older value SHALL NOT fill a gap silently. The command line and an MCP tool for the director and the orchestrators SHALL give the same answer.

#### Scenario: A push arrives during the read

- **WHEN** the head commit changes while the host reads
- **THEN** the answer is "changed, ask again"

### Requirement: The host asks whether a ticket may start

The host SHALL ask "may this ticket start?" for every agent start it accepts, whatever sent it, and SHALL record the ticket, who started it, the answer and whether it would have refused. A start is a new agent, or a resume into a new pane: the start-only canary and a relaunch in the same pane are not starts and get no record. Exactly three things SHALL refuse: an earlier task that isn't done, a named wait in the plan or at the start of the ticket's description, and an open blocker in Linear. Work against a design decision is a fourth, with rules of its own below. The three SHALL be looked at for any open ticket; earlier work SHALL count only when the ticket is In Progress and an agent has worked on it before, or when a resumed conversation has worked on it before under its current or an earlier key. When lifts cannot be looked up for a held ticket, the answer SHALL be recorded as not read with lifts among the causes and SHALL refuse nothing. An answer about another project's plan SHALL NOT hold a ticket. The switch for starts SHALL be off by default and changeable only by the operator's own signed-in session; while it is off or unreadable, the three SHALL refuse nothing and the start SHALL NOT wait for their answer. Settings SHALL show the switch, its last change, the condition for using it and what it covers, and Stops SHALL show whether waiting starts are refused now and each row's own outcome. With the switch on, a start SHALL wait at most 11 seconds for its own attempt's judgment and end the wait at once when no answer can come, the sender disconnects or the switch is turned off; right before refusing, the host SHALL recheck the connection, the switch and any lift given meanwhile, and a refusal SHALL name every holding reason, record the refusal with outcome `not-sent`, and leave no copy, pane or held slot. A start without a ticket SHALL stay allowed and be recorded as "No ticket". An answer that could not be read SHALL be recorded as not read, never as allowed, and SHALL refuse nothing. The web's start form SHALL be able to name a ticket and SHALL show the answer.

#### Scenario: A held ticket is started while the ledger only watches

- **WHEN** a start names a ticket that waits for another one
- **THEN** the agent starts, and the record says that the ledger would have refused

#### Scenario: A ticket was set to In Progress before its first agent

- **WHEN** a ticket with an open blocker is In Progress and no agent has worked on it
- **THEN** the record says that the ledger would have refused

#### Scenario: A repair starts on a ticket in work

- **WHEN** a ticket is In Progress with an open blocker, an agent has worked on it before, and another start names it
- **THEN** the ledger would not have refused

#### Scenario: A resumed agent continues a held ticket in Todo

- **WHEN** a resumed conversation starts on a held ticket in Todo and that conversation worked on the ticket before
- **THEN** the record says that the ticket waits and the ledger would not have refused

#### Scenario: Lifts cannot be looked up for a held ticket

- **WHEN** a start names a held ticket and the lifted stops cannot be read or the ticket's issue ID is missing
- **THEN** the answer is recorded as not read with lifts among the causes, and the ledger refuses nothing

#### Scenario: A held ticket is started with the stops on

- **WHEN** the operator has switched the stops on and a start names a ticket that waits
- **THEN** the host refuses the start with `ticket-waits`, names every reason that still holds and where the operator can lift them, records the refusal with `not-sent`, and opens no copy or pane

### Requirement: The host watches the open pull requests of its repositories

Every two minutes, on its own GitHub points share outside the board's share, the host SHALL read the open pull requests targeting each watched repository's default branch and store each pull request's number, branch, head commit, base branch, mergeable conflict state, head checks and statuses (with app, run, attempt, and result), check counts by state, whether all checks were read completely, whether it is a merge-queue bundle, and the host time of its last change. A new pull request, a new head or base, a conflict coming or going, a first known conflict state after none was known, a check that is new, gone, run again, or has a new result, or differing check counts by state while a pull request's checks are not complete SHALL count as a change; an unknown mergeable state SHALL preserve the last known conflict state and SHALL NOT count as a change, and the ledger's own checks from its own app SHALL NOT count. Closed or merged pull requests SHALL leave the list only after all pages succeed; a failed read SHALL leave stored rows intact and record the last good read time, when failures began, and the reason.

#### Scenario: A second page fails during a read

- **WHEN** the first page of a repository's open pull requests succeeds and the second page fails
- **THEN** no pull request leaves the stored list, and the repository records when it started failing and why

### Requirement: One answer says whether a commit may merge

For one repository, pull request, base branch and commit, the host SHALL answer with one of: may merge, or waits. It SHALL answer "waits" when a required check is not passed or not read, when code does not have the review it needs with the result "passed", or when a serious finding has no answer, and for nothing else except work against a design decision. When commits follow a passed review, the review SHALL count for the head only with a receipt that says pass for exactly that head. A finding is serious by one shared contract rule: it is critical, or it touches security, keys, money, concurrency or a data migration, or nobody has sorted it yet. One that nobody has sorted by that rule counts as unanswered. The answer SHALL speak only about these proofs; a draft or a conflict stays GitHub's own to refuse. It SHALL stay until it is answered, also after a new commit. Each reason SHALL name what is missing and who can solve it. A model's opinion MAY be shown and SHALL NOT change the answer, except the reading for a design decision. Where the stops are on, the board's own step to merge SHALL come from this answer and from nothing else. The answer SHALL name its rule version and the time of its oldest read. The host SHALL ask again when one of the facts changes, also without a new commit, and SHALL take an earlier "may merge" back. A changed base branch is a changed fact. It SHALL also ask again after a read that failed, after a check it could not set on GitHub, at a fixed interval, and when the host starts. An older answer SHALL NOT replace a newer one.

#### Scenario: A fact cannot be read

- **WHEN** any fact the answer needs cannot be read
- **THEN** the answer is "waits" and names that fact

#### Scenario: The review is held

- **WHEN** a commit has a stored review of the level it needs and its result is held
- **THEN** the answer is "waits"

#### Scenario: A read failed for a moment

- **WHEN** GitHub did not answer once and answers again later
- **THEN** the host asks again by itself, and the pull request does not stay stopped

#### Scenario: Somebody objects after the yes

- **WHEN** a commit may merge and a serious finding is recorded for it later
- **THEN** the answer becomes "waits" without a new commit

### Requirement: The review a change needs comes from the review service

The ledger SHALL take the review level of the commit (none, quick, full) from the review service and SHALL check that a review of at least that level is stored for it. Only text and plan files need none by rule. "Could not decide" and a missing level SHALL count as full. Where fewer companies are set up than a full review asks for, a verdict from every reviewer that is set up SHALL count as full, with at least two models among them. The answer SHALL show the level and its reasons.

#### Scenario: The level is unknown

- **WHEN** the review service could not decide the level
- **THEN** the change needs the full panel, and the answer says why

### Requirement: Cairn's own app sets the answer as a check

Cairn's own GitHub app SHALL set the answer as one check on the exact commit, for every open pull request of a branch the ledger covers, with or without a ticket. When several open pull requests share a commit, the check SHALL be green only if each of them may merge. Once the check is required, it SHALL stay open while another required check runs, and "waits" and "could not be read" SHALL otherwise be sent as a failure, never as skipped or neutral. No app SHALL merge anything or lift a stop. The check SHALL be named `Harborwall readiness`. While the ledger only watches, it SHALL be named `Harborwall readiness (trial)`, SHALL say what it would have stopped and SHALL NOT be required. The host SHALL use the real name as soon as the branch's rule requires it from Cairn's app. The board SHALL NOT count the ledger's check, under either name, as one of the commit's own. Once the check is required, the board's step to merge SHALL follow the ledger's answer.

#### Scenario: A pull request has no ticket

- **WHEN** a pull request without a ticket is opened against a covered branch
- **THEN** it gets the ledger's check like any other

#### Scenario: A new commit is pushed

- **WHEN** a pull request with a green ledger check gets a new commit
- **THEN** the new commit has no green ledger check until the host has judged it

### Requirement: Merges wait while the ledger cannot be read

When the ledger cannot be read, a repository with the required check SHALL NOT get a green one, no time limit SHALL turn that into a yes, and no older rule SHALL take over. A check that is already green stays on GitHub; the merge command is what stops there. Cairn's merge command SHALL ask the ledger right before it merges, for the exact commit it merges. Where the stops are on, it SHALL merge only with the answer "may merge"; before that it SHALL merge and say what it would have stopped, unless the change goes against a design decision. Where GitHub can require checks, the branch's rule that requires the ledger's check SHALL be what switches the stops on for merges. Where GitHub's plan can't, the operator SHALL switch them on for that repository in Cairn. There the command SHALL NOT merge when the host gives no answer, because it can't tell whether the stops are on. While the host runs, the page SHALL say so in one line.

#### Scenario: The host is down

- **WHEN** a commit is pushed while the host is down
- **THEN** its ledger check stays open on GitHub and the pull request cannot merge until the host has judged it

#### Scenario: An agent merges a cleared commit while the host is down

- **WHEN** a commit has a green ledger check, the host is down and an agent runs the merge command
- **THEN** the command does not merge and says that the ledger can't be read

#### Scenario: The ledger's store cannot be read

- **WHEN** the host runs and cannot read the ledger
- **THEN** the page says "Ledger can't be read, merges wait"

### Requirement: Only the operator lifts a stop

Only the operator's own signed-in session SHALL be able to lift a stop. It lifts one pull request at one commit, or the starts of one ticket, and SHALL need a reason. The operator SHALL be able to take a lift of a ticket's starts back, and its reasons then count again. The host SHALL record who, what, which stop and why. It SHALL cover only the reasons shown when it was lifted, and a new commit SHALL end one for a commit. A lifted reason SHALL no longer count; when none is left, the answer SHALL be "may merge" with the name of the person who lifted it, and the check on GitHub SHALL turn green. Neither a director nor an orchestrator SHALL be able to lift one, except by the setting for one named agent.

#### Scenario: A director tries to lift a stop

- **WHEN** a director's session asks the host to lift a stop and the setting does not name it
- **THEN** the host refuses

#### Scenario: The only stop is lifted

- **WHEN** the operator lifts the only reason a commit waits for
- **THEN** the check on GitHub turns green, and the page names the operator and the reason

#### Scenario: A commit follows a lifted stop

- **WHEN** a stop was lifted and the pull request gets a new commit
- **THEN** the new commit is judged from the start

### Requirement: One named agent can lift stops for a limited time

A setting at the very bottom of Settings SHALL let the operator give exactly one named agent the right to lift stops for 1, 3, 7 or 14 days. It SHALL be off by default and SHALL open a dialog that advises against it before it is switched on. It SHALL end by itself, with no unlimited choice and no renewal by itself. Only the operator's own signed-in session SHALL be able to switch it on or extend it, and no message SHALL exist with which an agent can ask for it. It SHALL NOT cover a stop for work against a design decision. Each stop the agent lifts SHALL be recorded like the operator's. While it is on, the page SHALL show the agent's name and the time left.

#### Scenario: The time has run out

- **WHEN** the named agent tries to lift a stop after the end
- **THEN** the host refuses, also when nothing had switched the setting off

#### Scenario: Another agent tries

- **WHEN** the setting names one agent and another agent tries to lift a stop
- **THEN** the host refuses

### Requirement: The page shows where the ledger really stops

For each covered repository the page SHALL say whether GitHub requires the ledger's check there, from the last read of the rule and with its time.

#### Scenario: The ledger's check is taken out of the rule

- **WHEN** a read shows that the branch no longer requires the ledger's check
- **THEN** the page says that the ledger stops nothing in that repository

### Requirement: The ledger shows before it stops

The ledger SHALL stop nothing in a repository until the operator switches the stops on there, also after a new install. Two things SHALL stop from the first day: work against a design decision, and a review for a pull request that no agent works on. Before that, the last 200 merges SHALL run through the part about required checks, with "no stored review" as an answer of its own, and the page SHALL count, without drafts, what it would have stopped, how many of those stops were wrong, and whether each planted mistake was caught. The host SHALL store each merge once with its answer, and SHALL count from those records. The operator's condition for his own installation SHALL be shown beside the count: 200 merges in a row while the ledger watched, at most two wrong stops among them, every planted mistake caught, and then his yes. Meeting it SHALL switch nothing on by itself.

#### Scenario: Cairn is installed for the first time

- **WHEN** a person installs Cairn and connects a repository
- **THEN** the ledger shows its answers and stops nothing until that person switches the stops on

#### Scenario: The third wrong stop

- **WHEN** three would-be stops among the last 200 merges are marked as wrong
- **THEN** the page says that the condition is not met

#### Scenario: A planted mistake gets through

- **WHEN** the daily planted mistake gets the answer "may merge"
- **THEN** the page shows the miss and the operator is told

### Requirement: The ledger works on one computer with one login

After setup on one computer with one login, Claude, Codex or Gemini, and without a second company, Linear, a web address, a second machine or a gateway beyond what setup installs, a person SHALL be able to get from a pull request to the answer "may merge". Setup SHALL leave the computer ready to review and to store the answers. A reviewer that was never set up SHALL be named as such, and no vote of it SHALL be expected; one that is set up and fails SHALL count as missing. Cairn SHALL bring the instructions with which an agent starts a review, records its findings and asks the ledger. The answer SHALL be visible without Linear. The operator SHALL be able to create Cairn's GitHub app from Settings.

While reviewers of only one company are set up, Cairn SHALL say so in one plain line at the end of setup, at a review's result and beside the ledger's answer. The line SHALL name a company to add whose reviewer has a vote, and the step that adds it. Its text and its state SHALL each have one source. It SHALL stop nothing and SHALL NOT open by itself.

#### Scenario: The first pull request after setup

- **WHEN** a person with one login, Claude, Codex or Gemini, opens a pull request, its required checks pass, two different models of that company say SHIP and an agent has recorded the findings
- **THEN** the answer is "may merge", with the notice that only one company reviews beside it

#### Scenario: A second company is set up

- **WHEN** a reviewer of a second company, one that has a vote, is set up
- **THEN** the notice is gone everywhere, also beside older results

#### Scenario: GitHub can't require a check

- **WHEN** the repository is private, GitHub's plan has no required checks, and the operator has switched the stops on for it in Cairn
- **THEN** Cairn's merge command doesn't merge without the answer "may merge", and the page says that only this command stops there

### Requirement: The operator's design decisions stand in the ledger

A decision of the operator about how a product is built SHALL be an entry of its own on the host: their words, when they said them, the receipt for them, what it covers, the tickets that build it, what proves that it was built this way, and which agent wrote it down. The agent that hears the decision SHALL be able to write the entry without the operator accepting anything. After that, agents SHALL only be able to add tickets that build it. Only the operator's own signed-in session SHALL end an entry or change its words, what it covers or its proof. An agent that wants to go another way SHALL bring four things: what was tried, what it showed, a link to the evidence, and what it would do instead. The host SHALL put them to the operator as one question, and the decision SHALL stay in force until the answer. An entry SHALL read as built only when no ticket that builds it is open and each merged one has the reading "follows" for its commit.

#### Scenario: An agent writes down what it heard

- **WHEN** an agent adds a decision with the operator's words, their time and what it covers
- **THEN** the entry is in force at once, its receipt shows the result of the check, and the operator is asked nothing

#### Scenario: An agent tries to end a decision

- **WHEN** an agent, an orchestrator or a director removes an entry or changes its words
- **THEN** the host refuses, and the entry stays as it was

#### Scenario: A pivot has no evidence

- **WHEN** an agent asks to go another way and doesn't say what was tried or what it showed
- **THEN** the host refuses and names what is missing, and no question goes to the operator

#### Scenario: The operator changes the decision

- **WHEN** the operator answers a question about a pivot with a change
- **THEN** a new entry with the new words is in force and names the old one, which stays readable

#### Scenario: Every ticket that builds a decision is canceled

- **WHEN** no ticket that builds the decision is left
- **THEN** the entry stays in force and says that nobody builds it, and the director is told

### Requirement: Work against a design decision stops from the first day

The host SHALL have a model that isn't the author read a ticket before its agent starts, and a pull request before it merges, against the design decisions in force. The model SHALL answer "follows", "against" or "unrelated" for each decision, and "against" SHALL quote the line that goes against it. The host SHALL refuse only when the receipt for the operator's words was found, that line is in the text it sent and a second model, from another company where one is set up, agrees. It SHALL then refuse the start, and Cairn's merge command SHALL refuse the merge, also while every other stop only watches. The refusal SHALL show the operator's words with their date beside the quoted line, and SHALL name both ways on: change the work, or bring the pivot to the operator. Only the operator SHALL be able to lift it. When a start can't be read in time, it SHALL go on and be recorded as not read; a merge SHALL wait and name the cause. The same text SHALL NOT be read twice while it and the decisions stay the same.

#### Scenario: A ticket goes against a decision

- **WHEN** two models say "against" for a ticket and the quoted line is in its text
- **THEN** the host refuses the start and shows the operator's words beside that line, also when the stops for starts are off

#### Scenario: The operator's words were not found

- **WHEN** two models say "against" and the decision's receipt says anything but "found"
- **THEN** nothing stops, and the page shows the reading and what is wrong with the receipt

#### Scenario: The models disagree

- **WHEN** only one of the two models says "against"
- **THEN** nothing stops, and the page says "not sure"

#### Scenario: The reading of a ticket fails

- **WHEN** no model can be reached before a start
- **THEN** the start goes on and is recorded as not read

#### Scenario: A pull request leaves the way its ticket follows

- **WHEN** the ticket follows the decision and the pull request goes against it
- **THEN** Cairn's merge command refuses, and the check on GitHub says what it would have stopped, or fails once it is required

### Requirement: The operator's words need a receipt

Whatever rests on the operator's words (a design decision, a ruling, and any later kind of entry) SHALL hold the exact words and name the message or the answered question they come from. Before it saves a new entry, the host SHALL find that message among the words it keeps, make sure that the operator sent it, and compare the words with it; for a question it SHALL read the stored answer. It SHALL ask no other machine. Unicode form, spacing, line ends, the shape of quote marks, upper and lower case, punctuation at the end of the quote (but not percent, per mille and number signs), an em dash (read as a space) and opening brackets and marks before the first word SHALL NOT count as a difference; everything else SHALL. The entry SHALL show one result with its time: found, words not in it, not from the operator, could not be read, or not checked yet. Only the host SHALL set it. Words that the operator typed outside Cairn have no message ID; the entry SHALL say so and name the conversation. A clicked option SHALL be shown as chosen, never as typed, and an agent's own wording SHALL stand apart from the operator's words. A stop SHALL rest only on "found", and the host SHALL refuse a new ruling, or the end of one, without it. A stop that the operator's signed-in session lifts SHALL need no other receipt.

#### Scenario: The message holds the words

- **WHEN** an entry names a message that the operator sent and the words are in it
- **THEN** the entry shows "found" with the time of the check

#### Scenario: An agent wrote more than the operator said

- **WHEN** the operator sent the named message and the words are not in it
- **THEN** the host refuses a new entry and says so; an older entry shows "words not in it", and nothing stops because of it

#### Scenario: The words come from another agent

- **WHEN** the named message was sent by a director, an orchestrator or a program that quotes the operator
- **THEN** the host refuses a new entry, and an older entry shows "not from the operator"

#### Scenario: The host has no text for the message

- **WHEN** the named message has no kept text, because it is from before the host kept it or was withheld because of a key
- **THEN** the entry is saved and shows "could not be read" with its reason, never that the words weren't said; only "no text from that time" and "not checked yet" are tried again

#### Scenario: An agent sends a result along

- **WHEN** an agent adds an entry and says itself that the receipt was found
- **THEN** the host refuses

#### Scenario: A new ruling has no receipt

- **WHEN** an agent adds a ruling, or ends one, and the operator's message can't be found
- **THEN** the host refuses and names what is missing

### Requirement: A review starts only for a pull request that an agent works on

For an open pull request, named by repository and number, the host SHALL answer who works on it: a worker lane, an orchestrator, nobody, or not known with its reason. Only an agent that runs SHALL count, and one that waits runs. A lane SHALL count when its ticket is linked with the pull request, and any lane or orchestrator SHALL count once it was named for it. One agent MAY work on several pull requests. Before any reviewer of a pull request starts, the review command SHALL ask the host. When the answer is nobody, it SHALL start no reviewer and SHALL name the command that puts an agent on the pull request. When the answer is not known, the review SHALL start. The answer or its reason SHALL be stored with the round, and the director's daily report SHALL count the rounds that started without knowing. "Nobody" SHALL need a fresh read of GitHub and of the agents: a host, a machine or a GitHub read that is missing SHALL give "not known".

#### Scenario: Nobody works on the pull request

- **WHEN** a review is asked for an open pull request without a running agent
- **THEN** no reviewer starts, nothing is paid, and the answer names the command that puts an agent on it

#### Scenario: A lane opens a pull request and asks for its review at once

- **WHEN** a lane that Cairn started pushes, opens the pull request and asks for a review
- **THEN** the review starts, and its round says that a worker lane works on it, without anybody having typed that

#### Scenario: One lane builds two tickets

- **WHEN** a lane works on the pull requests of two tickets
- **THEN** it counts for both, and the board asks for no second lane

#### Scenario: The lane's machine is off

- **WHEN** the machine of the agent that was named for the pull request isn't connected
- **THEN** the answer is "not known", the review starts, and the round keeps the reason

#### Scenario: Only an orchestrator is there

- **WHEN** an orchestrator was named for the pull request and no lane works on it
- **THEN** the review starts, and the round says that it was an orchestrator

### Requirement: Epistemic proof deficits are first-class inconclusive with mandatory scope and sealed verification packets

The ledger's merge answer SHALL distinguish `"may-merge"`, `"waits"`, and `"inconclusive"`. Whenever proof drops below threshold, relies only on inference, hits timeouts/cancellations/skips/neutral required checks, zero selected tests, missing tools, stale or corrupt packets, unreadable policy/storage, unacknowledged test-weakening diffs, or unverified second-party receipts, the answer SHALL be `"inconclusive"` rather than `"may-merge"`. Every verdict SHALL carry a mandatory `scope` record naming risk level, panel tier, rounds run, review-service version, tools/versions, excluded checks/paths, assumptions, and concrete `notProven` limits, and neither CLI nor web UI SHALL display "verified" or "may merge" without its scope. Each applicable ledger step SHALL mint a canonical, host-verified sealed verification packet stored append-only in the host verification-packets SQLite store (`HOST_STATE` `after: "kept"`) with read-path digest re-verification, committed durably before any `"may-merge"` answer is persisted. Proof gaps SHALL be classified before ordinary lifts; acknowledgeable gaps MAY be acknowledged only by the signed-in operator through a verified `ACKNOWLEDGE_INCONCLUSIVE` person check bound to the exact subject and `evidenceDigest`, recording an `operator_acknowledgement` packet while retaining the gap in `scope.notProven`. Storage corruption and digest-tamper errors SHALL NOT be operator-acknowledgeable. On GitHub, `"inconclusive"` SHALL publish as `failure`, never `neutral` or `skipped`.

#### Scenario: A required check is skipped or timed out

- **WHEN** a required check concludes `skipped`, `neutral`, `timed_out`, `cancelled`, `stale`, or `action_required`
- **THEN** the ledger preserves that conclusion, answers `"inconclusive"` with the gap named in `scope.notProven`, and refuses merge until resolved or validly acknowledged by the operator

#### Scenario: A fix commit weakens tests or exclusions

- **WHEN** a PR or post-review fix commit adds skip markers in test files, deletes test files, narrows runner configuration, or widens `.cairn/workflow.json`/`.cairn/readiness.json` exclusions over `mergeBase..headSha`
- **THEN** the host records a mechanical weakening notice and answers `"inconclusive"` requiring explicit operator acknowledgement

#### Scenario: Stored packet bytes are tampered or missing

- **WHEN** a packet row fails read-path digest/envelope verification or is absent for an asserted-passing step
- **THEN** the ledger degrades to `"inconclusive"` and refuses operator acknowledgement bypass

### Requirement: Verification adapters are language-agnostic and base-ref trusted

Repository verification adapters SHALL be declared in `.cairn/workflow.json` (`version: 1`, strictly rejecting unknown keys inside `verification.*` while reserving optional `postMerge`, `firstReview`, and `triggers`), read strictly from the verified base tip, with zero Node-only or Harborwall-only assumptions in the core schema. Commands MUST be `argv` arrays (never shell strings) with repo-relative paths. PR-head commands SHALL NOT execute on the operator host; adapters run in CI or an isolated runner without host credentials, and the host SHALL assign provenance tiers (`forge-attested`, `isolated-runner`, or `agent-submitted`) strictly from the authenticated ingestion channel. `agent-submitted` reports SHALL always mint `"inconclusive"` (`unverified-receipt`). The host SHALL normalize `cairn-adapter/v1` and bucket-reconciled CTRF reports across stacks, promoting zero-selected tests (unless explicitly opted in), disallowed skips/pending/other, count mismatches, timeouts, and runner crashes to `"inconclusive"`, while preserving confirmed test failures as `"fail"`.

#### Scenario: An agent submits a self-certified passing report

- **WHEN** an agent submits a passing JSON or CTRF report over an unverified channel claiming `forge-attested`
- **THEN** the host ignores the self-declared tier, assigns `agent-submitted`, and records `"inconclusive"` (`unverified-receipt`)

#### Scenario: CTRF summary counts disagree with test entries

- **WHEN** a CTRF report declares `summary.failed: 0` while `results.tests[]` contains a failed, pending, or other entry or disagrees in length
- **THEN** the normalizer rejects the pass and records `"inconclusive"` (or `"fail"` when confirmed failures exist)

### Requirement: Real-run proof packets and default-branch firstReview policy

Before a pull request's first review, `.cairn/workflow.json` (`version: 1`) MAY declare an optional `firstReview` list of path rules using the risk map match kinds (`path`, `prefix`, `component`, `name`) and a requirement (`any`, `none`, or `github` naming a repo-relative workflow file with optional `repository`, `job`, and `step`). Unlike `verification.*`, `firstReview` SHALL be read from the repository's default branch rather than the pull request base tip, and SHALL be parsed apart from `postMerge` with its own result so a malformed `firstReview` section never makes `postMerge` unreadable.

Proof of a real run SHALL be stored as a `real_run` verification packet with a 30-day freshness window, `observedAt` set to the end of the run and never later than the host clock, and a subject carrying a lowercase `repository`, a positive `pullNumber`, and no `targetBranch`. A `real_run` is proof for the first review only; it SHALL never count as a pass of a merge check. `hostFacts` SHALL carry `kind: "real_run"` with a closed `source` of `github`, `command`, or `exception`. Exceptions SHALL record outcome `"inconclusive"` with reason `"real-run-exception"` and SHALL never be accepted as `"pass"`. Command proofs SHALL carry `"the host saw only this machine's message"` in `notProven` of `scope`. Lookup by pull request number and lowercase repository names (including former names) SHALL return the newest row per `stepKey` across all heads along with the head each proof belongs to, failures included, re-verifying each row against its own payload subject and four subject columns, and returning `"storage-unreadable"` if the store cannot be read.

#### Scenario: Broken firstReview does not block postMerge

- **WHEN** `.cairn/workflow.json` has a valid `postMerge` block and a malformed `firstReview` section
- **THEN** `postMerge` still parses cleanly for existing readers while the separate `firstReview` parser returns an invalid result

#### Scenario: Real-run lookup spans heads and repository renames

- **WHEN** a pull request has `real_run` packets recorded across multiple head commits or under a former repository name, followed by a newer failure for the same `stepKey`
- **THEN** lookup by pull request number and all known repository names returns the newest packet per `stepKey`, including failures, and rejects any row whose subject columns disagree with its signed payload
