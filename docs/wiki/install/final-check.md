# Final check

[Install overview](../onboarding.md)

Setup ends without starting any agents, so it can't tell you the agents actually answer. Every form of `cairn setup check` (`cairn setup check`, `cairn setup check --machine-only`, and `cairn setup check --machine <node ID>`) starts the agents and waits for their answers. None of them says whether Cairn's services run. Run it on the host once every member has joined, in a terminal there:

```text
cairn setup check
```

The check needs the install and agents parts finished on the host. Once you add a web address, it also needs the connect part. It tells you which part to run if any hasn't finished.

## The machines

First it checks every machine in the fleet. On each one it starts a throwaway agent of each kind installed there (Claude, Codex and Gemini), sends it a prompt, reads the reply and stops it. Gemini runs on the gateway, or on the machine's own Google sign-in when the gateway doesn't serve it.

If Gemini can't start on a machine because `agy` isn't signed in or its gateway route isn't ready, the check says why in one line and goes on with the other agents. If Gemini is the only agent there, the check fails. To sign in, run `agy` on that machine, then run the check again.

A Gemini gateway with no account or key yet can't answer an agent. The check then skips Gemini on every machine that uses the gateway, says so, and checks the other agents. If Gemini is the only agent on such a machine, the check fails. On the gateway machine, run `cairn model-gateway login gemini`, then run the check again. If the check can't tell whether the gateway has an account, it says that and checks Gemini as usual.

If anything fails, the check names the machine, the agent kind and the stage it got to, prints where it saved the output, and stops.

An agent doing the install for you can run this half on its own, with no browser and no question:

```text
cairn setup check --machine-only
```

This half needs only an installed host, not finished setup parts. It exits 0 when every machine passes and the output is saved.

## The browser

Then it opens the web app and lists what to look at. With a web address: sign in through Access, and check that `/healthz` on your browser hostname shows status ok with `accessVerification` on. On this computer only: run `cairn open` to sign in, and check that `/healthz` at `http://localhost:<port>` on this computer shows status ok, with `accessVerification` set to local. In both cases, check that every machine shows as live, and open a document in Corpus. It ends by asking `Did each check pass?`

That question is yours. An agent can't answer it for you. When you say yes it prints `check: confirmed`, and the install is done.

Running `cairn setup` again later clears that confirmation, so run the check again afterwards.

If something fails, see [Day two](day-two.md) and [Troubleshooting](troubleshooting.md).

## One machine

After you add or reinstall a member, you can check just that machine. On the host, run it
with the member's node ID, as the member's install shows it:

```text
cairn setup check --machine <node ID>
```

Agents start on that machine only, with no browser and no question. It exits 0 and prints
`check: <node ID> passed`, or exits 1 and says what failed. It doesn't print
`check: confirmed`; use `cairn setup check` for that.
