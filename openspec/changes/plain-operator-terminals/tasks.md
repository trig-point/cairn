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
- [ ] 2.2 A terminal stays closed to lanes after the operator moves its pane to another workspace in Herdr
  Tests: a moved pane keeps its row under the new pane ID; a lane is refused at the new pane; a pane that is really gone still loses its row; after a lost open reply and a failed list, the machine is asked again until the new shell is recorded.
- [ ] 2.3 The operator can watch and scroll back a terminal
  Tests: a pane that is gone ends the stream with its reason; a refresh, a reconnect and a close arrive while the identity check runs; a stream stops when operator access ends.
- [x] 2.4 The operator can type and paste, and every key reaches the shell as the browser sent it
  Landed in #219, merged as `7bddb276a`.
- [ ] 2.5 The operator can resize a terminal, and the last tab to resize wins
  Tests: two resizes in a row; a resize arrives while the identity check runs; a resize takes no lease; it clears a size that an agent page stored; a refresh and a reconnect keep the last size.

## 3. The page

- [ ] 3.1 The operator watches, types in and scrolls back a terminal on its own page
  Tests: the page builds no agent route and shows no lease notice; Ctrl+Enter sends no key name; text is not sent again after an unconfirmed or unauthorized answer; a terminal that ends says why.
- [ ] 3.2 The card of an Operator Ask shows its command and runs it with one click, and the CLI can post one
  Tests: the card shows a command in full with its spaces; a card for a changed ask offers no Run until it was read again; the prepared answer is sent only by the operator; the CLI refuses a host that dropped the command.
- [ ] 3.3 Cairn Web opens a terminal from the Spawn form, lists it in the rail and closes it
  Tests: the form sends machine, folder and label only; a machine without support says to update Cairn there; a retry after a lost reply uses the same ID; a closed terminal leaves the rail; a signed-out viewer gets no group; a rail row builds no agent route. Merges after 2.2.
- [ ] 3.4 The connector runs one approved command in a plain terminal and tells its exit code and last output
  Tests: the typed line for each shell, quotes included; an unknown shell is refused and nothing is typed; a refused send is repeated and an unknown one is not; a marker counts only as a whole line; output is cut between the markers; a machine without the flag names the update.
- [ ] 3.5 The sidecar runs an ask's command once after the operator's click, keeps the result and closes the terminal
  Tests: a changed, answered or withdrawn ask is refused; a second click joins the run; a restart in each state never types again; the close works after the page and the sign-in are gone, and nothing else does; no lane reply holds output; an ask without a command keeps its hash.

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
    { "task": "3.2", "ticket": "CAI-6474", "noPr": null, "dependsOn": ["3.1", "3.5"], "complexity": "judgment", "gate": "none" },
    { "task": "3.3", "ticket": "CAI-6524", "noPr": null, "dependsOn": ["2.1"], "complexity": "standard", "gate": "none" },
    { "task": "3.4", "ticket": "CAI-6525", "noPr": null, "dependsOn": ["2.1"], "complexity": "judgment", "gate": "none" },
    { "task": "3.5", "ticket": "CAI-6526", "noPr": null, "dependsOn": ["2.2", "2.3", "3.4"], "complexity": "judgment", "gate": "none" }
  ]
}
```
