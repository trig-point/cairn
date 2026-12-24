## ADDED Requirements

### Requirement: Only a signed-in operator uses a plain terminal

Only a signed-in operator SHALL open, list, watch, type into or close a plain terminal through Cairn. Cairn SHALL NOT open or relay one for a lane, and a lane SHALL NOT see an agent that runs inside one. This SHALL hold for as long as the shell runs, and when its pane moves to another workspace. When the operator's sign-in ends, lists and output SHALL stop. The messages and the checks behind this are in the `wire-contract` and `session-lease` requirements of `cross-machine-control-plane`. The one exception: a terminal opened to run an ask's command, after the operator's click, is read and closed by that run even when the operator's page and sign-in are gone. It types nothing more. Another program under the same user can reach any Herdr pane without Cairn, and the user docs SHALL say so.

#### Scenario: A lane asks for a terminal

- **WHEN** a lane sends any terminal request, or names a terminal's pane in another request
- **THEN** it is refused and nothing reaches the shell

#### Scenario: The sign-in ends while a terminal is open

- **WHEN** the operator's sign-in expires
- **THEN** the page gets no further list or output, and the shell keeps running

### Requirement: A plain terminal is the machine's normal shell

A plain terminal SHALL run the user's own shell in the folder the operator chose, with that user's environment and logins. It SHALL NOT get the Git relay, the `gh` replacement or any other setup of a lane, and it SHALL open while the relay is down. An agent's work on the same machine SHALL NOT be blocked by it.

#### Scenario: A push that a lane may not make

- **WHEN** the operator pushes a workflow change from a plain terminal
- **THEN** it uses the operator's own Git login

### Requirement: The operator runs a terminal from the page

The operator SHALL open a terminal from the Spawn form with a machine, a folder and an optional label, on a computer or a phone. It SHALL be listed in the rail apart from the agents, and its page SHALL let the operator type, paste, resize, scroll back and close it. Each press of Open terminal SHALL be its own attempt. A machine whose Cairn is too old SHALL be named with the advice to update it.

A page SHALL give the shell its size when the operator opens it, turns to it, changes the size of its window, or clicks or types in it. While a desktop window holds the shell at its own size, clicking or typing SHALL NOT change the size. After the connection was lost and comes back, the page SHALL do so only if the operator is on that page and the shell has another size than the page showed last. A page without the focus SHALL send nothing. A size that did not arrive is not sent again by itself. A page that draws a larger size than fits SHALL shrink its text. Only the terminal list says that a terminal is gone. When the stream stops, the page SHALL keep the last output, say why. It SHALL offer Retry while the terminal is listed and its machine is reachable, and not while the machine is offline, the terminal is still opening or its Cairn is too old.

#### Scenario: Two pages of one terminal

- **WHEN** the operator has two pages of different sizes open and turns from one to the other
- **THEN** the shell takes the size of the page they turn to, and a page in the background changes nothing when its connection comes back

#### Scenario: The shell exits

- **WHEN** the operator's shell exits while its page is open
- **THEN** the page keeps the last output and shows the reason

#### Scenario: The answer to an open is lost

- **WHEN** the connection drops after a machine opened the terminal and before the page heard of it
- **THEN** the terminal shows up in the list; another press is a new attempt, and a second terminal is seen there and closed there

#### Scenario: Closing

- **WHEN** the operator closes a terminal
- **THEN** its shell and what runs in it end, and no other workspace is touched

### Requirement: An ask's card shows its running terminal and then how it ended

While an ask's command runs, the ask's own page SHALL show that run's terminal in the card, and no other view SHALL show a second one. The card SHALL NOT attach or send a size before the run is running. A tap on the terminal's keys SHALL move the focus from a text field to the terminal before the key is sent. While the terminal has no input field yet, the tap SHALL take the focus from that text field. The card SHALL stay when the ask is answered or withdrawn during the run.

The requirement above that a stopped stream keeps the last output and offers Retry does not hold for the end of a run. When the stream stops or the terminal leaves the list, the card SHALL read the ask again and hold the stop line and Retry until that read has answered. A gone terminal SHALL show no line while the run still reads as running. A failed read SHALL show the held line. After the end the card SHALL show how the run ended and its output in the terminal's place, at the same height, until the next run or until the operator leaves the page. Open terminal and Close SHALL go once the terminal is confirmed gone, and Run SHALL stay disabled until the end is recorded.

#### Scenario: The command ends

- **WHEN** the command ends while the operator watches it in the card
- **THEN** the card shows the exit code where the terminal was, and never says the terminal is gone

#### Scenario: The machine goes offline during a run

- **WHEN** the stream stops and the run is still going
- **THEN** the card says once that the machine is offline


### Requirement: Throwaway requirement without a scenario

This line makes the spec check fail on purpose. It is never merged.
