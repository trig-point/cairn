# Design

## Machine updates and agent checks

Jan 1, 2027, session 01a2cf25-ed9c-7ac2-b1c1-cf38afdbbb95: "If you want to check that kind of stuff, that's fine but it needs to be separate from the Cairn services running" (not checked).

After an update, service readiness comes from the connection, the agent list and the reported build. The host saves a pass once all three arrive. Waiting and failures are read again from current state. A reported missing agent program is shown separately and can be dismissed. An unreported program remains unknown. The host does not start agents to decide update status.
