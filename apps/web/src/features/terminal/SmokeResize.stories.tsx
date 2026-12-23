import type { Meta, StoryObj } from "@storybook/react-vite";
import { useTerminalPane } from "./index.ts";

/**
 * The CAI-1878 browser smoke. It mounts the real pane hook against a stub sidecar so the
 * pane.resize the lease holder sends can be read off the wire, which no unit test can do.
 */
function SmokeResizePane(): React.JSX.Element {
  const query = new URLSearchParams(globalThis.location.search);
  // Inert unless a sidecar is named, so the render proof mounts this story without dialling out.
  const url = query.get("sidecar") ?? "";
  // The control for the smoke: the same story with a non-holding reading must send nothing.
  const leaseKind = query.get("lease") ?? "yours";
  const pane = useTerminalPane({
    nodeId: "smoke-node",
    sessionId: "smoke-session",
    paneId: "w1S:p1",
    url,
    token: "smoke-token",
    enabled: url.length > 0,
    reconnect: false,
    leaseState: { kind: leaseKind, epoch: 11 },
  });
  return (
    <div style={{ height: "80vh", width: "100%" }}>
      <div data-testid="smoke-state">{pane.connectionState}</div>
      {pane.paneContent}
      {pane.keyRow}
    </div>
  );
}

const meta = {
  title: "Terminal/SmokeResize",
  component: SmokeResizePane,
} satisfies Meta<typeof SmokeResizePane>;

export default meta;

export const LeaseHolderResizes: StoryObj<typeof meta> = {};
