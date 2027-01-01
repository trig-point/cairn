# Move the host or gateways

You can move the host or the model gateways to another machine in your fleet. Start from the
current host and choose a destination that has already joined the fleet.

## Start

On the host, run one of these commands. Replace `spare` with the destination machine's name.

```text
cairn role-move start --role host --to spare
cairn role-move start --role gateways --to spare
```

If Cairn starts the move, the command waits for its first plan. If the plan is still being
prepared when the command stops waiting, you can check again later.

## Read the plan and say yes

Open the Cairn web app at `/move`. Read which machines are involved, what moves, how long Cairn
will be away, which agents end, and what will be deleted. Expand the lists to see the details.
The plan also shows how to go back and names machines Cairn has not heard from. Turn those
machines on and reconnect them before continuing.

To approve the plan, pull the lever all the way. If the plan changes, read the new plan before
you pull it again. The move continues after your yes.

## Wait for the move

Wait for the move to finish. The web app can briefly stop answering while the host moves. Leave
the page open while the new machine comes up.

Choose **Stop and go back** while Cairn prepares the move, waits for your yes, or runs the move before the switch.
If the switch happens first, the move continues.

To see the move's current step, direction and reason in a terminal, run this on the machine
running the move program.

```text
cairn role-move status
```

If a machine is silent, turn it on and check its connection. Read the status again to see which
step is waiting and why. If the page says **Waiting for the move program**, check the status on
the machine running it.

## When it ends or goes back

The status says whether the move is done or went back. Before the switch, a failed step can send
the move back to the old machine. The status shows that it is going back and gives the reason.
After the switch, returning the role takes a new move in the other direction.

If the status tells you to clear an unfinished move, run this on the machine running the move.
Read any refusal and follow its instructions.

```text
cairn role-move end
```

For a gateway move that went back, run `cairn role-move end --cleanup-gateways` on the host,
old gateway, and new gateway once each has the ended record. The command restores saved files,
restarts services and clears the plan. For a completed move it clears the plan. Run it again if
it was interrupted.

If cleanup names a file someone changed, fix it before retrying. To clear the plan and keep the
current files, run `cairn role-move end --discard-gateway-role-plan` on that machine. It lists the
files it leaves as they are.
