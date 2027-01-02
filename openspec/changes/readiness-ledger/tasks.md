Each task is one Linear ticket in the project "Readiness ledger" and lands in one pull request. The first version is everything except 3.2, 6.2 and 6.3; these three wait for 5.4, and the last two get their tickets then. The crew named in a task builds it. A task's Linear blockers count too.

## 1. The review record the host keeps

- [x] 1.1 CAI-7433: when a pull request's panel ends, its own command stores each reviewer's answer on the host, for the exact commit (review-service-orch)
- [x] 1.2 CAI-7436: the host counts the result from the stored answers and shows the orchestrator's own decisions beside it. A majority of the voting reviewers decides, not points. Each file needs two reviewers with two models, and two companies where two are set up, so one login can meet it; companies take the place of a named reviewer. A HOLD stays until it is declined with a reason or a new commit is made: a later SHIP does not answer it (review-service-orch)
- [x] 1.4 CAI-7736: the board and everything on the way to it can read every answer of the count of 1.2, before anything sends one; "no result" and "findings not recorded" are two stops with two actions, and neither reads as clear to merge (review-service-orch)
- [ ] 1.3 CAI-7439: `review_record` refuses a typed verdict or result, and the board and the daily report read the count of 1.2 (review-service-orch)
- [x] 1.5 CAI-7518: after a repair, one model that isn't the author's reads what changed since the review, and the host stores one receipt, pass or fail (review-service-orch)
- [x] 1.6 CAI-7455: agent-config's review scripts send only what an agent decided about findings, and read the result from the host's count (review-service-orch)
- [x] 1.7 CAI-7450: a review leaves named files out of the patch and still runs on the pull request's real commit (review-service-orch)
- [x] 1.8 CAI-7891: the check after a repair covers every open serious finding of the pull request (also from earlier reviews), review runs store their pull request, and a correction can't silently drop a serious finding (review-service-orch's section, built by readiness-orch)

## 2. Required checks, read fresh and by name

- [x] 2.1 CAI-7434: the host reads which checks a branch requires, and from which app (learning-orch)
- [x] 2.2 CAI-7437: each required check is judged by name, on its newest run for the exact commit, without the ledger's own. The last 200 merges run through it once, and every stop is sorted by hand into right or wrong (learning-orch)
- [x] 2.3 CAI-7440: the host reads one pull request fresh when asked, and says when each fact was read (learning-orch)
- [x] 2.4 CAI-7652: that reading as the command `cairn tracked-work pr-read` and an MCP tool (learning-orch)

## 3. The check at a start

- [x] 3.1 CAI-7435: the host records every start: the ticket, who started it and where (lanes-orch)
- [x] 3.5 CAI-7669: the host asks "may this ticket start?" for each recorded start and stores what it would have refused (lanes-orch)
- [x] 3.6 CAI-7887: the host judges a start rightly for a resumed agent, two starts at once, unreadable lifts, a clean full blocker read, and four judgments at a time (lanes-orch)
- [ ] 3.2 CAI-7438: the web's start form can name a ticket and shows the host's answer (lanes-orch)
- [x] 3.3 CAI-7526: the operator's switch for starts: with it on, the host refuses a start that has to wait and names what is missing (lanes-orch). It is used under the same condition as 5.4
- [x] 3.7 CAI-7888: Settings and Stops show and change the operator's switch for starts (lanes-orch)

## 4. The answer before a merge

- [x] 4.1 CAI-7520: one function answers "may this merge?" for one commit from the facts of 1.2, 1.8, 2.4, 4.8 and 4.9
- [x] 4.2 CAI-7521: the answer takes the review level from the review service (the answer of CAI-5069), decides whether it means a quick or a full review, and checks that this much review is stored. The command and the MCP tool of 2.4 show the ledger's answer from here on
- [ ] 4.3 CAI-7522: the board shows the answer with its reasons, including without Linear and for pull requests without a ticket, and says for each repository whether GitHub requires the ledger's check. The list of covered repositories and their open pull requests comes from 4.1 (learning-orch)
- [x] 4.10 CAI-8000: the host answers the dedicated merge-check message, checks GitHub plan capability and live app ID, and stores per-repository merge stops behind `requirePersonFor` (split from 4.4 to stay under the 600-line ceiling)
- [x] 4.11 CAI-7975: the ledger enforces a configurable per-repository PR size ceiling (default 600 changed non-generated lines) that fails closed unless explicitly lifted by the operator
- [x] 4.4 CAI-7528: a Cairn command merges one pull request: it asks the ledger right before and, where the stops are on, merges only with "may merge". Where GitHub's plan can't require a check, the operator switches the stops on for that repository in Cairn
- [ ] 4.5 CAI-7529: agent-config's merge script calls that command, and its lane check leaves to the host what the host decides about a start. Until then the switch of 3.3 stays off on our machines, or the lane check would still refuse a start the operator has let through
- [ ] 4.6 CAI-7533: on the board, the step to merge follows the ledger's answer wherever the stops are on, and the operator lifts a stop beside the pull request. A failed check that isn't required stays visible beside the answer (learning-orch)
- [x] 4.7 CAI-7893: the host refreshes and stores each open pull request's merge answer when a fact changes or a read failed, and exposes the open pull request list through the MCP tool of 2.4
- [x] 4.8 CAI-7895: the host watches the open pull requests of its repositories' main branch on its own GitHub points share, storing each pull request's head, base, conflict state, checks, bundle mark, and last change time
- [x] 4.9 CAI-7896: the fresh reading of 2.3 and 2.4 names the kind of check a pull request waits for: in a merge queue, brought by the queue, still running right after a merge, and it carries each check's run ID

## 5. The ledger's check on GitHub

- [x] 5.1 CAI-7503: the host creates Cairn's own GitHub app from GitHub's prepared form, and keeps its key
- [ ] 5.2 CAI-7523: the app sets the answer as one check on the exact commit, for every open pull request of a covered branch, with or without a ticket; while the ledger only watches, the check has another name and says what it would have stopped. It reads through the app's own GitHub limit and names how often. The readers of checks use the app too, so checks in private repositories can be read by name
- [ ] 5.4 CAI-7531, OPS (no PR): the operator makes the ledger's check required on GitHub, one repository at a time, a private one only where GitHub's plan offers it. Done when GitHub itself refuses a planted mistake under the login the lanes use, lets a clear pull request without a ticket through, and when a host with a broken ledger was brought back once with the rule still on
- [x] 5.5 CAI-7536: the operator creates, installs and removes that app from Settings. Done when the real form reached GitHub from a real host; GitHub making the app is 5.6
- [ ] 5.6 CAI-7578, OPS (no PR): the operator creates the real app once in Settings, and an agent proves its key on a throwaway repository right after

## 6. Lifting a stop

- [x] 6.1 CAI-7519: the operator's signed-in session lifts what holds the starts of one ticket, with a reason, and can take that back; the host stores it with the reasons it covers, and the page lists every lifted stop. The half for commits is built with 4.1
- [ ] 6.2 The host keeps the right to lift for one named agent with its end, refuses everybody else, and gives that agent an MCP tool while it lasts
- [ ] 6.3 The switch for it stands at the very bottom of Settings, warns in a dialog, offers 1, 3, 7 or 14 days, and the page shows the name and the time left
- [x] 6.4 CAI-7894: the operator lifts what holds one commit's merge, with a reason

## 7. The daily trial and its count

- [ ] 7.2 CAI-7525: once a day a throwaway pull request in a test repository goes through the ledger without its review and is closed again, and the page counts would-be stops, wrong ones and missed mistakes over the last 200 merges against the operator's condition

## 8. One computer and one login are enough

- [x] 8.1 CAI-7472: where only one company is set up, a second model of that company reviews: Claude Opus, a second Codex model or a second Gemini model. The operator said yes on Dec 27 (review-service-orch). Setup with Gemini alone is CAI-7192 and CAI-7194, in the project for setup
- [x] 8.2 CAI-7471: a reviewer that isn't set up is named as such and doesn't count as a missing vote (review-service-orch)
- [x] 8.3 CAI-7459: after setup reviews are active, and setup asks for the Claude Code version that reviews need (install-ops-orch)
- [ ] 8.4 CAI-7473: Cairn brings the instructions an agent needs to start a review and record its findings (review-service-orch). The line about asking the ledger comes with 4.4. Implementation merged in #1445; remaining live check: a new agent on clean Windows with only Claude starts a review (given only "review this pull request") and records its findings, showing two different models voting, recorded findings, and a second recording through the other interface creating no duplicate round (attach transcripts to #1445).
- [x] 8.5 CAI-7502: a new host keeps its own review database from setup on, so the answers are stored (install-ops-orch)
- [ ] 8.6 CAI-7532: one plain line says that only one company reviews and what to add, at the end of setup, at a review's result and beside the ledger's answer, until a second company is set up. Implementation merged in #1404 (Claude-only Windows check passed); remaining live check: on a clean Mac test computer with only Codex signed in, confirm setup names Codex alone, then add a second company (authorized Claude sign-in) and confirm the notice disappears from setup and from a real review.
- [x] 8.7 CAI-7550: setup brings short instructions for each kind of agent, and the first one says how to ask the person a question (review-service-orch). Split from 8.4, which adds its own text to them
- [x] 8.11 CAI-7750: an agent records what it decided about a stored review with one command or MCP tool, and the host builds the round and answers with its count (review-service-orch)
- [x] 8.10 CAI-7189: the Gemini reviewers run on Windows (review-service-orch)

## 9. The operator's design decisions

- [x] 9.1 CAI-7645: a design decision of the operator is an entry on the host, written by the agent that hears it, with their words, the receipt for them, what it covers and what proves it
- [x] 9.5 CAI-7674: another way than the one decided is a question to the operator, and only their answer changes or ends the entry
- [x] 9.6 CAI-7997: shared seat-login and approach-seat runner in `@cairn/connector` for repair and compliance (split from 9.2 to stay under the 600-line ceiling)
- [x] 9.7 CAI-7998: two-model design-decision compliance reader, disposable readings cache, background pre-read, and 25-ticket benchmark (split from 9.2)
- [x] 9.8 CAI-7999: local operator lift proof for Stops, non-blocking readings projection, and nobody-builds design-decision notices (split from 9.2)
- [x] 9.2 CAI-7646: a ticket that goes against a design decision can't start until the operator has answered, from the first day. Before it goes live it catches the Muse case of Dec 27 and lets twenty other tickets pass. The director hears when nobody builds a decision any more. Depends on 6.1 and waits for CAI-7584
- [x] 9.3 CAI-7647: agent-config's rule: an agent writes a design decision down when it hears it, and going another way is a question to the operator
- [ ] 9.9 CAI-8056: merge-time design-decision contract, unified pull-reader and may-merge seam, operator lifts under stops off, and CLI day-one refusal UX (PR 1 of 3 split from 9.4)
- [ ] 9.4 CAI-7648: PR design-decision compliance reader, SHA-pinned diff filter, readings cache, live activation across merge-check/Stops/open-pulls, 11-PR benchmark, and throwaway-repo proof (PR 2 of 3)
- [ ] 9.11 CAI-8184: keep eligible pre-merge design decision readings and PR author families across cache loss, restart, update and undo
- [ ] 9.12 CAI-8246: verify that a merge delivered the reviewed design decision changes at the right locations, content and file modes across base advancement
- [ ] 9.10 CAI-8057: verify merged commits against kept design decision readings and show Built status

## 10. The operator's words need a receipt

- [x] 10.6 CAI-7682: the host keeps the operator's own words with their message, and which option they clicked in an answer
- [x] 10.1 CAI-7675: the host finds the operator's message or answer by its ID, compares the words and stores the result beside the entry. Design decisions use it first
- [x] 10.7 CAI-7685: each of the operator's texts in a ruling names its message, and the host stores whether the words are in it
- [x] 10.2 CAI-7686: agent-config's command for rulings hands the ID of the operator's message to the host
- [x] 10.3 CAI-7687: the host refuses a new ruling, or the end of one, whose receipt it can't find
- [x] 10.4 CAI-7676: in our own fleet, a text that says the operator decided something is stopped unless it names the receipt (agent-setup-orch)
- [x] 10.8 CAI-7683: the same for the last message of an agent's turn, for each kind of agent that has a hook there (agent-setup-orch)
- [x] 10.5 CAI-7677, OPS (no PR): every ruling in force is compared with what the operator really wrote, read only, and they decide about each one that says more

## 11. Every open pull request has a running agent

- [x] 11.1 CAI-7704: the host answers which running agent works on a pull request. Cairn's own `gh` names the lane that opens one, and a command and an MCP tool do it otherwise
- [x] 11.2 CAI-7705: the board shows "No lane" on an open pull request that nobody works on, and asks for no second lane where an agent was named
- [x] 11.3 CAI-7688: a review starts only for a pull request that an agent works on, and the round keeps the answer

## 12. Inconclusive state, sealed verification packets, and universal adapters

- [ ] 12.6a CAI-8064: canonical v1 verification payload in `@cairn/readiness` (extending the v1 readiness evidence envelope) and append-only verification-packets SQLite host store (`HOST_STATE` `after: "kept"`, `UPDATE`/`DELETE` abort triggers, logical idempotency, read-path tamper verification)
- [ ] 12.6b CAI-8065: carry credited `(machine, runId)`, coverage, carried-forward review subject, and optional `CAI-8052` `aidbReview` digest through `mergeReviewsReply` and wire live host packet producers for `review_round`, `test_step`, `risk_check`, `repair_check`, and `design_decision_check` ahead of v5 cutover
- [ ] 12.1a CAI-8066: preserve full GitHub check conclusions, widen `MayMergeAnswer` to 3-state (`inconclusive`) with mandatory `VerdictScope` and `PacketSummary[]`, bump `evaluateMayMerge()` to v5 with pre-lift proof-gap classification and `due()`/`keptAnswer` invalidation, and keep CLI/web/GitHub (`CAI-7523` -> `failure`) fail-closed
- [ ] 12.1 CAI-8006: SHA-pinned three-dot `weakening-diff.ts` detector, distinct verified `ACKNOWLEDGE_INCONCLUSIVE` operator person check (barring storage/tamper bypass and retaining `scope.notProven`), and rich CLI/web scope and inconclusive rendering
- [ ] 12.2a CAI-8067: base-tip `.cairn/workflow.json` (`version: 1`) strict schema, bounded redirect-safe artifact fetch, host-assigned provenance-verified ingestion, and `cairn-adapter/v1` universal driver
- [ ] 12.2 CAI-8008: full bucket-reconciled CTRF normalizer (real tool-generated fixture + 6-stack normalization tests) and `evaluateMayMerge()` adapter gate wiring
- [x] 12.3 CAI-8045, SPIKE (no PR): audit every mandatory agent and orchestrator duty across agent-config skills, rules, and Cairn workflows for already-receipted vs honor-system gaps and publish an AIDB report with follow-up keel tasks
- [ ] 12.4 CAI-8046: emit host-recorded repo-recon receipts pinned to the base commit for approach panels and verify them in Readiness Ledger (split under the 600-line ceiling after approach check)
- [ ] 12.5 CAI-8047: verify research-fanout build-vs-buy runId receipts or an explicit internal-wiring-only exemption on approach panels in Readiness Ledger (approach check before building)

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-7433", "noPr": null, "dependsOn": ["1.7"], "complexity": "judgment", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-7436", "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "none" },
    { "task": "1.4", "ticket": "CAI-7736", "noPr": null, "dependsOn": ["1.2"], "complexity": "judgment", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-7439", "noPr": null, "dependsOn": ["1.6"], "complexity": "judgment", "gate": "none", "waitsFor": "every machine runs a Cairn version whose review panel stores the answers itself" },
    { "task": "1.5", "ticket": "CAI-7518", "noPr": null, "dependsOn": ["1.2"], "complexity": "judgment", "gate": "none" },
    { "task": "1.6", "ticket": "CAI-7455", "noPr": null, "dependsOn": ["1.2", "8.11"], "complexity": "standard", "gate": "none", "waitsFor": "every machine runs a Cairn version whose review panel stores the answers itself" },
    { "task": "1.7", "ticket": "CAI-7450", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.8", "ticket": "CAI-7891", "noPr": null, "dependsOn": ["1.2", "1.5"], "complexity": "judgment", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-7434", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-7437", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none" },
    { "task": "2.3", "ticket": "CAI-7440", "noPr": null, "dependsOn": ["1.2", "2.2"], "complexity": "judgment", "gate": "none" },
    { "task": "2.4", "ticket": "CAI-7652", "noPr": null, "dependsOn": ["2.3"], "complexity": "judgment", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-7435", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-7438", "noPr": null, "dependsOn": ["3.5", "5.4"], "complexity": "standard", "gate": "none", "waitsFor": "the web's start form has a field for the ticket (CAI-7561)" },
    { "task": "3.3", "ticket": "CAI-7526", "noPr": null, "dependsOn": ["3.5", "3.6", "6.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.5", "ticket": "CAI-7669", "noPr": null, "dependsOn": ["3.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.6", "ticket": "CAI-7887", "noPr": null, "dependsOn": ["3.5", "6.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.7", "ticket": "CAI-7888", "noPr": null, "dependsOn": ["3.3"], "complexity": "standard", "gate": "none" },
    { "task": "4.1", "ticket": "CAI-7520", "noPr": null, "dependsOn": ["1.2", "1.5", "1.8", "2.3", "2.4", "4.8", "4.9", "6.1"], "complexity": "judgment", "gate": "none" },
    { "task": "4.2", "ticket": "CAI-7521", "noPr": null, "dependsOn": ["2.4", "4.1"], "complexity": "judgment", "gate": "none" },
    { "task": "4.3", "ticket": "CAI-7522", "noPr": null, "dependsOn": ["4.1", "4.7", "8.6"], "complexity": "standard", "gate": "none" },
    { "task": "4.10", "ticket": "CAI-8000", "noPr": null, "dependsOn": ["4.2", "6.4"], "complexity": "judgment", "gate": "none" },
    { "task": "4.11", "ticket": "CAI-7975", "noPr": null, "dependsOn": ["4.2"], "complexity": "standard", "gate": "none" },
    { "task": "4.4", "ticket": "CAI-7528", "noPr": null, "dependsOn": ["4.10"], "complexity": "judgment", "gate": "none" },
    { "task": "4.5", "ticket": "CAI-7529", "noPr": null, "dependsOn": ["3.3", "4.4"], "complexity": "standard", "gate": "none", "waitsFor": "every machine runs a Cairn version that has the merge command and the switch for starts" },
    { "task": "4.6", "ticket": "CAI-7533", "noPr": null, "dependsOn": ["4.3", "6.1", "6.4"], "complexity": "judgment", "gate": "none" },
    { "task": "4.7", "ticket": "CAI-7893", "noPr": null, "dependsOn": ["4.1", "4.8"], "complexity": "judgment", "gate": "none" },
    { "task": "4.8", "ticket": "CAI-7895", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "4.9", "ticket": "CAI-7896", "noPr": null, "dependsOn": ["2.4"], "complexity": "standard", "gate": "none" },
    { "task": "5.1", "ticket": "CAI-7503", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "5.2", "ticket": "CAI-7523", "noPr": null, "dependsOn": ["4.1", "4.7", "5.6"], "complexity": "judgment", "gate": "none" },
    { "task": "5.4", "ticket": "CAI-7531", "noPr": "OPS", "dependsOn": ["4.2", "4.3", "4.5", "4.6", "5.2", "6.4", "7.2", "9.2", "9.4", "9.10"], "complexity": "judgment", "gate": "none", "waitsFor": "200 watched merges in a row, at most two wrong stops, every planted mistake caught, the operator's yes, no admin login on lane machines (CAI-4804), and the workflow button passed its trial (CAI-7574)" },
    { "task": "5.5", "ticket": "CAI-7536", "noPr": null, "dependsOn": ["5.1"], "complexity": "judgment", "gate": "none" },
    { "task": "5.6", "ticket": "CAI-7578", "noPr": "OPS", "dependsOn": ["5.5"], "complexity": "standard", "gate": "none" },
    { "task": "6.1", "ticket": "CAI-7519", "noPr": null, "dependsOn": ["3.5"], "complexity": "judgment", "gate": "none" },
    { "task": "6.2", "ticket": null, "noPr": null, "dependsOn": ["4.6", "5.4", "6.1"], "complexity": "judgment", "gate": "none" },
    { "task": "6.3", "ticket": null, "noPr": null, "dependsOn": ["6.2"], "complexity": "standard", "gate": "none" },
    { "task": "6.4", "ticket": "CAI-7894", "noPr": null, "dependsOn": ["4.1", "6.1"], "complexity": "judgment", "gate": "none" },
    { "task": "7.2", "ticket": "CAI-7525", "noPr": null, "dependsOn": ["4.3", "5.2"], "complexity": "standard", "gate": "none" },
    { "task": "8.1", "ticket": "CAI-7472", "noPr": null, "dependsOn": ["8.2"], "complexity": "standard", "gate": "none" },
    { "task": "8.2", "ticket": "CAI-7471", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "8.3", "ticket": "CAI-7459", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none", "waitsFor": "the Windows test computers for installs get the current agents before setup (CAI-7597)" },
    { "task": "8.4", "ticket": "CAI-7473", "noPr": null, "dependsOn": ["1.2", "8.3", "8.5", "8.7", "8.11"], "complexity": "judgment", "gate": "none" },
    { "task": "8.5", "ticket": "CAI-7502", "noPr": null, "dependsOn": ["8.3"], "complexity": "standard", "gate": "none" },
    { "task": "8.6", "ticket": "CAI-7532", "noPr": null, "dependsOn": ["1.2"], "complexity": "standard", "gate": "none" },
    { "task": "8.7", "ticket": "CAI-7550", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "8.11", "ticket": "CAI-7750", "noPr": null, "dependsOn": ["1.2"], "complexity": "judgment", "gate": "none" },
    { "task": "8.10", "ticket": "CAI-7189", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "9.1", "ticket": "CAI-7645", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "9.6", "ticket": "CAI-7997", "noPr": null, "dependsOn": ["1.5"], "complexity": "standard", "gate": "none" },
    { "task": "9.7", "ticket": "CAI-7998", "noPr": null, "dependsOn": ["9.6", "9.1", "9.5", "10.1"], "complexity": "judgment", "gate": "none" },
    { "task": "9.8", "ticket": "CAI-7999", "noPr": null, "dependsOn": ["9.7", "6.1"], "complexity": "judgment", "gate": "none" },
    { "task": "9.2", "ticket": "CAI-7646", "noPr": null, "dependsOn": ["3.5", "9.8"], "complexity": "judgment", "gate": "none" },
    { "task": "9.3", "ticket": "CAI-7647", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "9.9", "ticket": "CAI-8056", "noPr": null, "dependsOn": ["4.1", "4.4", "9.2"], "complexity": "judgment", "gate": "none" },
    { "task": "9.4", "ticket": "CAI-7648", "noPr": null, "dependsOn": ["9.9"], "complexity": "judgment", "gate": "none" },
    { "task": "9.11", "ticket": "CAI-8184", "noPr": null, "dependsOn": ["9.4"], "complexity": "judgment", "gate": "none" },
    { "task": "9.12", "ticket": "CAI-8246", "noPr": null, "dependsOn": ["9.11"], "complexity": "judgment", "gate": "none" },
    { "task": "9.10", "ticket": "CAI-8057", "noPr": null, "dependsOn": ["9.12"], "complexity": "judgment", "gate": "none" },
    { "task": "9.5", "ticket": "CAI-7674", "noPr": null, "dependsOn": ["9.1"], "complexity": "judgment", "gate": "none" },
    { "task": "10.1", "ticket": "CAI-7675", "noPr": null, "dependsOn": ["9.1", "10.6"], "complexity": "judgment", "gate": "none" },
    { "task": "10.6", "ticket": "CAI-7682", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "10.7", "ticket": "CAI-7685", "noPr": null, "dependsOn": ["10.1"], "complexity": "judgment", "gate": "none" },
    { "task": "10.2", "ticket": "CAI-7686", "noPr": null, "dependsOn": ["10.7"], "complexity": "standard", "gate": "none" },
    { "task": "10.3", "ticket": "CAI-7687", "noPr": null, "dependsOn": ["10.2"], "complexity": "judgment", "gate": "none" },
    { "task": "10.4", "ticket": "CAI-7676", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "10.5", "ticket": "CAI-7677", "noPr": "OPS", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "10.8", "ticket": "CAI-7683", "noPr": null, "dependsOn": ["10.4"], "complexity": "judgment", "gate": "none" },
    { "task": "11.1", "ticket": "CAI-7704", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "11.2", "ticket": "CAI-7705", "noPr": null, "dependsOn": ["11.1"], "complexity": "standard", "gate": "none" },
    { "task": "11.3", "ticket": "CAI-7688", "noPr": null, "dependsOn": ["1.1", "11.1"], "complexity": "judgment", "gate": "none" },
    { "task": "12.6a", "ticket": "CAI-8064", "noPr": null, "dependsOn": ["4.4", "9.2"], "complexity": "judgment", "gate": "none" },
    { "task": "12.6b", "ticket": "CAI-8065", "noPr": null, "dependsOn": ["12.6a", "9.4"], "complexity": "judgment", "gate": "none" },
    { "task": "12.1a", "ticket": "CAI-8066", "noPr": null, "dependsOn": ["12.6b"], "complexity": "judgment", "gate": "none" },
    { "task": "12.1", "ticket": "CAI-8006", "noPr": null, "dependsOn": ["12.1a"], "complexity": "judgment", "gate": "none" },
    { "task": "12.2a", "ticket": "CAI-8067", "noPr": null, "dependsOn": ["12.1"], "complexity": "judgment", "gate": "none" },
    { "task": "12.2", "ticket": "CAI-8008", "noPr": null, "dependsOn": ["12.2a"], "complexity": "judgment", "gate": "none" },
    { "task": "12.3", "ticket": "CAI-8045", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "12.4", "ticket": "CAI-8046", "noPr": null, "dependsOn": ["12.1", "12.3"], "complexity": "judgment", "gate": "none" },
    { "task": "12.5", "ticket": "CAI-8047", "noPr": null, "dependsOn": ["12.1", "12.3"], "complexity": "judgment", "gate": "none" }
  ]
}
```
