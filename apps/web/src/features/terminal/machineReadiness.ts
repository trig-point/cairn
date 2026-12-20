/**
 * Whether a machine can serve a pane stream yet. A sidecar with an uplink lists no actions while the
 * machine has no connector leg, which is the window after a restart before the connector is
 * readmitted; an attach sent then is refused as not-found and nothing retries it. A feed with no
 * list at all comes from a sidecar without an uplink, which serves panes itself.
 */
export function machineCanStreamPanes(
  machineFeed: Readonly<{ actionCapabilities?: readonly string[] }> | undefined,
): boolean {
  const actionCapabilities = machineFeed?.actionCapabilities;
  return actionCapabilities === undefined || actionCapabilities.length > 0;
}
