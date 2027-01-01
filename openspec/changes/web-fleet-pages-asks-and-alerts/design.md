# Fleet pages, asks and alerts design

## Merge batch indication

On Dec 31, 2026, the operator said, "I guess we have 9 sitting, waiting for the next batch, which is in 37 minutes. We should have some kind of indication if something is just waiting for the next PR batch" (message 2c3b03651adf370a4288891e00f3821c, decision c907a4a1-ee2e-4293-9997-8be606c980cb). Fleet identifies lanes that wait for a merge batch and counts them among lanes in PR. It uses the queue's current head check and leaves an unknown step as in PR. It shows no estimated time.
