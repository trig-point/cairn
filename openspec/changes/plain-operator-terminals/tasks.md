# Tasks

Each checkbox maps to one implementation PR. The protection comes first, so nothing can open a terminal before lanes are kept out of it. After 2.1, tasks 2.2, 2.3 and 2.4 can run at the same time. The epic CAI-6459 is never worked on directly.

## 1. The connector and the protection

- [x] 1.1 The connector opens and lists plain terminals in Herdr, and checks a pane's identity before it writes
  Landed in #148, merged as `87002f8ec`.
- [x] 1.2 Scripts prove the terminal actions against a real Herdr, a Herdr restart included
  Landed in #162, merged as `299787577`.
- [x] 1.3 Only the operator can reach a pane that belongs to a plain terminal
  Landed in #167, merged as `b9f1bcfab`.
- [x] 1.4 Lanes never see an agent that runs inside a plain terminal
  Landed in #179, merged as `e9899ea26`.
- [x] 1.5 The connector closes a terminal by ending its whole Herdr workspace, after the identity check
  Landed in #186, merged as `fef751f53`.

## 2. The operator's messages

- [x] 2.1 The sidecar opens, lists and closes plain terminals for the operator, and completes every open it sent
  Landed in #206, merged as `c925518a3`.
- [x] 2.2 A terminal stays closed to lanes after the operator moves its pane to another workspace in Herdr
  Landed in #223, merged as `9168d66e0`.
- [x] 2.3 The operator can watch and scroll back a terminal
  Landed in #226, merged as `5e55dd275`.
- [x] 2.4 The operator can type and paste, and every key reaches the shell as the browser sent it
  Landed in #219, merged as `7bddb276a`.
- [x] 2.5 The operator can resize a terminal, and the last tab to resize wins
  Tests: two resizes in a row; a resize arrives while the identity check runs; a resize takes no lease; it clears a size that an agent page stored; a refresh and a reconnect keep the last size.

## 3. The page

- [x] 3.1 A terminal has its own page, where the operator watches, resizes and scrolls back
  Landed in #257, merged as `1615d108a`.
- [x] 3.2 The card of an Operator Ask shows its command and runs it with one click
  Tests: the card shows a command in full with its spaces; a card for a changed ask offers no Run until it was read again; the prepared answer is sent only by the operator.
- [x] 3.3 Cairn Web opens a terminal from the Spawn form, lists it in the rail and closes it
  Landed in #229, merged as `f0d28ccef`.
- [x] 3.4 The connector runs one approved command in a plain terminal and tells its exit code and last output
  Landed in #238, merged as `6c2629bdd`.
- [x] 3.5 The sidecar runs an ask's command once after the operator's click, stores the exit code and closes the terminal
  Landed in #269, merged as `707d6d8fd`.
- [x] 3.6 The operator types and pastes on a terminal's page, on a phone too, and the user docs explain plain terminals
  Landed in #297, merged as `0b99e30f5`.
  Tests: Ctrl+Enter sends a return and no key name; text is not sent again after an unconfirmed or unauthorized answer; two quick keys keep their order; an answer that xterm gives by itself is not sent; the kill dialog names the terminal for an agent inside one, and only then.
- [x] 3.7 An Operator Ask stores one command, and its detail shows it as posted
  Tests: an ask without a command keeps its hash; a command with a character that the reader does not see, a blank field, over 4000 characters, a relative folder or an unknown machine is refused; a review round ask cannot hold one.
- [x] 3.8 The output of an ask's command is kept for the operator only, and goes when the ask is settled
  Landed in #285, merged as `3fedc0eaf`.
- [x] 3.9 CAI-6597 An agent posts an ask's command with the CLI, and an ask's run names its terminal to the operator
  Landed in #294, merged as `39abe9757`.
- [x] 3.10 CAI-6598 The card of an Operator Ask shows the running terminal in place
  Tests: the card shows the terminal only while a run is going; the end of a run replaces it; the terminal page keeps its behavior.
- [ ] 3.11 CAI-6533 A second press of Open terminal after a lost answer does not open a second terminal
- [x] 3.12 CAI-6614 On a phone, a finger swipe in a terminal scrolls back through older output, on the agent page too
  Tests: a swipe down asks for older rows once and scrolls; a tap asks for none; a swipe on a plain terminal's page does the same; the wheel keeps its behavior.
- [x] 3.13 CAI-6636 Run on an ask's card waits for a shell that is still starting, instead of ending as "The shell was busy"
  Tests: a shell that turns busy once while it starts still gets the command, once; a shell that stays busy is refused as today.
- [x] 3.14 CAI-6640 On a phone, the key bar has Enter and sits directly above the open keyboard, on the agent page too
  Tests: Enter sends a return on both pages; the bar and the last line stay above the keyboard when the page shrinks with it and when it does not; the rail and header stay reachable on a wide touch screen.
- [ ] 3.15 CAI-6651 Text typed or pasted just before the operator leaves a page is delivered or named as lost
  Waits for its trigger: one report by the operator, or one seen case, of text that never arrived. The sidecar skips input that still waits when the browser's connection closes, on the agent page too.
- [x] 3.16 CAI-6682 The terminal's page and an ask's card can share one terminal panel, with no change to the page
  Tests: none new; the existing cases of the terminal page prove the move.
- [x] 3.17 CAI-6688 Flake: the web test "the key bar stays above an open keyboard" still times out sometimes
  Tests: the same test waits on something the page shows.
- [x] 3.18 CAI-6753 Flake: the ask-reply test "a terminal that mounts under an open reply keyboard" sees 3 scrolls instead of 1
  Tests: the same test waits for the browser's own resize event before it moves the focus.
- [ ] 3.19 CAI-6768 OPS (no PR): Herdr answers some requests 100 to 250 ms late, so typing stutters; report it to Herdr
  Reported on Dec 23. It stays open until Herdr answers.
- [x] 3.20 CAI-6814 SPIKE (no PR): does one held Herdr control connection remove the typing stutter in a plain terminal
  Yes on macOS, but a smaller way does the same (3.21). On Windows the pause is rare, and it stays as it is.
- [x] 3.21 CAI-6829 Typing in a plain terminal on a Mac no longer stutters: Cairn's typed line reaches Herdr together with the connection
  Tests: a real local socket gets exactly one line; a Herdr that is gone reads as not sent; when the write is not possible, today's way sends it once; an error after the write reads as unconfirmed.
- [ ] 3.22 CAI-7080 On Windows, the operator can open a plain terminal, or run an ask's command, as administrator
  - Waits for: Version 1.0.0 is released.

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "CAI-6464", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "1.2", "ticket": "CAI-6469", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "1.3", "ticket": "CAI-6465", "noPr": null, "dependsOn": ["1.1"], "complexity": "judgment", "gate": "none" },
    { "task": "1.4", "ticket": "CAI-6485", "noPr": null, "dependsOn": ["1.3"], "complexity": "judgment", "gate": "none" },
    { "task": "1.5", "ticket": "CAI-6506", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "2.1", "ticket": "CAI-6466", "noPr": null, "dependsOn": ["1.3", "1.4", "1.5"], "complexity": "judgment", "gate": "none" },
    { "task": "2.2", "ticket": "CAI-6519", "noPr": null, "dependsOn": ["2.1"], "complexity": "standard", "gate": "none" },
    { "task": "2.3", "ticket": "CAI-6507", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none" },
    { "task": "2.4", "ticket": "CAI-6508", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none" },
    { "task": "2.5", "ticket": "CAI-6523", "noPr": null, "dependsOn": ["2.3"], "complexity": "judgment", "gate": "none" },
    { "task": "3.1", "ticket": "CAI-6467", "noPr": null, "dependsOn": ["2.1", "2.2", "2.3", "2.4", "2.5", "3.3"], "complexity": "judgment", "gate": "none" },
    { "task": "3.2", "ticket": "CAI-6474", "noPr": null, "dependsOn": ["3.1", "3.5", "3.8", "3.9"], "complexity": "judgment", "gate": "none" },
    { "task": "3.3", "ticket": "CAI-6524", "noPr": null, "dependsOn": ["2.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.4", "ticket": "CAI-6525", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.5", "ticket": "CAI-6526", "noPr": null, "dependsOn": ["2.2", "2.3", "3.4", "3.7"], "complexity": "judgment", "gate": "none" },
    { "task": "3.6", "ticket": "CAI-6539", "noPr": null, "dependsOn": ["3.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.7", "ticket": "CAI-6545", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.8", "ticket": "CAI-6546", "noPr": null, "dependsOn": ["3.5"], "complexity": "judgment", "gate": "none" },
    { "task": "3.9", "ticket": "CAI-6597", "noPr": null, "dependsOn": ["3.5", "3.7", "3.8"], "complexity": "judgment", "gate": "none" },
    { "task": "3.10", "ticket": "CAI-6598", "noPr": null, "dependsOn": ["3.2", "3.6", "3.12", "3.16"], "complexity": "judgment", "gate": "none" },
    { "task": "3.11", "ticket": "CAI-6533", "noPr": null, "dependsOn": ["3.3"], "waitsFor": "Duplicate terminals show up in the Terminals list.", "complexity": "standard", "gate": "none" },
    { "task": "3.12", "ticket": "CAI-6614", "noPr": null, "dependsOn": ["3.6"], "complexity": "standard", "gate": "none" },
    { "task": "3.13", "ticket": "CAI-6636", "noPr": null, "dependsOn": ["3.4"], "complexity": "standard", "gate": "none" },
    { "task": "3.14", "ticket": "CAI-6640", "noPr": null, "dependsOn": ["3.6"], "complexity": "standard", "gate": "none" },
    { "task": "3.15", "ticket": "CAI-6651", "noPr": null, "dependsOn": ["3.6"], "waitsFor": "Text typed or pasted before leaving a page never arrived: one report or one seen case.", "complexity": "standard", "gate": "none" },
    { "task": "3.16", "ticket": "CAI-6682", "noPr": null, "dependsOn": ["3.12"], "complexity": "standard", "gate": "none" },
    { "task": "3.17", "ticket": "CAI-6688", "noPr": null, "dependsOn": ["3.14"], "complexity": "standard", "gate": "none" },
    { "task": "3.18", "ticket": "CAI-6753", "noPr": null, "dependsOn": ["3.10"], "complexity": "standard", "gate": "none" },
    { "task": "3.19", "ticket": "CAI-6768", "noPr": "OPS", "dependsOn": [], "waitsFor": "Herdr answers the report.", "complexity": "mechanical", "gate": "none" },
    { "task": "3.20", "ticket": "CAI-6814", "noPr": "SPIKE", "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "3.21", "ticket": "CAI-6829", "noPr": null, "dependsOn": [], "complexity": "judgment", "gate": "none" },
    { "task": "3.22", "ticket": "CAI-7080", "noPr": null, "dependsOn": [], "waitsFor": "Version 1.0.0 is released.", "complexity": "judgment", "gate": "none" }
  ]
}
```
