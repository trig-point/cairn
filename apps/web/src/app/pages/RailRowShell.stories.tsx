import type { Meta, StoryObj } from "@storybook/react-vite";
import type { AgentPermissionMode, ServerMessage } from "@cairn/contract";
import { Fragment, useEffect, useState } from "react";

import { LeaseProvider, LeaseStateStore, type LeaseKey } from "../../features/lease/index.ts";
import { RenameProvider, RenameStateStore } from "../../features/rename/index.ts";
import { RestartNotices } from "../../features/restart/components/RestartNotices.tsx";
import { RestartProvider, RestartStateStore, type RestartTarget } from "../../features/restart/index.ts";
import type { AgentRow, MachineFeed } from "../../shared/fleet/model.js";
import { agentNameHeading, railRowShell } from "./RailRowShell.tsx";

const meta = {
  title: "App/Pages/RenameField",
  parameters: {
    layout: "padded",
  },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

const agent: AgentRow = {
  id: "term_story",
  name: "web-lane",
  machine: "orbit",
  parentId: null,
  sessionId: "c67c2421-4c47-42ef-b73d-a7566dd5cb1b",
  occurrenceId: "occurrence-story",
  paneId: "w1:p1",
  agentKind: "claude",
  questionId: null,
  liveness: "live",
  assignment: "waiting",
  quietSeconds: 12,
  asOf: null,
  feed: "live",
};

const feeds: readonly MachineFeed[] = [
  { machine: "orbit", feed: "live", since: null, actionCapabilities: ["agent.rename"], bypass: "allowed" },
];

const STORY_OWNER = "operator-story";

/** A lease store whose claims are granted at once, so a story's switch reaches its send. */
function grantingLease(): Readonly<{ store: LeaseStateStore; claimLease: (key: LeaseKey) => boolean; releaseLease: () => boolean }> {
  const store = new LeaseStateStore();
  store.setConnectionIdentity(STORY_OWNER);
  const claimLease = (key: LeaseKey): boolean => {
    const requestId = `claim-${key.sessionId}`;
    store.beginClaim(key, requestId);
    store.receive({
      type: "lease.granted",
      requestId,
      nodeId: key.nodeId,
      sessionId: key.sessionId,
      ownerId: STORY_OWNER,
      epoch: 1,
      expiresAt: "2026-10-09T18:00:00.000Z",
      expiresInMilliseconds: 30_000,
    });
    return true;
  };
  return { store, claimLease, releaseLease: () => false };
}

declare global {
  interface Window {
    __restartSent?: Readonly<{ target: RestartTarget; epoch: number; permissionMode: AgentPermissionMode }>;
    __departRestartRow?: () => void;
    __deliverRestart?: (message: ServerMessage) => void;
  }
}

/** The rail row and the page heading side by side, with a plain button to click away to. */
function RenameSurfaces(): React.JSX.Element {
  return (
    <LeaseProvider value={{ store: new LeaseStateStore(), claimLease: () => false, releaseLease: () => false }}>
      <RenameProvider value={{ store: new RenameStateStore(), sendRename: () => false }}>
        <RestartProvider value={{ store: new RestartStateStore(), sendRestart: () => false, restartAvailable: () => true }}>
          <div style={{ display: "grid", gap: "1rem", maxWidth: "24rem" }}>
            <div data-story-rail="">
              {railRowShell(feeds, [agent])(agent, <button type="button" className="fleet-rail__row">web-lane</button>)}
            </div>
            <div data-story-heading="">{agentNameHeading(agent, feeds[0])}</div>
            <button type="button">Elsewhere</button>
          </div>
        </RestartProvider>
      </RenameProvider>
    </LeaseProvider>
  );
}

export const RailRowAndHeading: Story = {
  render: () => <RenameSurfaces />,
};

/** A send that marks the switch on the wire and records it on the window for the browser test. */
function recordingSend(store: RestartStateStore): (target: RestartTarget, epoch: number, permissionMode: AgentPermissionMode) => boolean {
  return (target, epoch, permissionMode) => {
    store.markSending(target, "restart-story");
    window.__restartSent = { target, epoch, permissionMode };
    return true;
  };
}

/** A row whose switch is sent: the send is recorded on the window for the browser test. */
function RestartSurface({ row, feed }: Readonly<{ row: AgentRow; feed: MachineFeed }>): React.JSX.Element {
  const [lease] = useState(grantingLease);
  const [store] = useState(() => new RestartStateStore());
  const sendRestart = recordingSend(store);
  return (
    <LeaseProvider value={lease}>
      <RenameProvider value={{ store: new RenameStateStore(), sendRename: () => false }}>
        <RestartProvider value={{ store, sendRestart, restartAvailable: () => true }}>
          <div data-story-rail="" style={{ maxWidth: "24rem" }}>
            {railRowShell([feed], [row])(row, <button type="button" className="fleet-rail__row">{row.name}</button>)}
          </div>
        </RestartProvider>
      </RenameProvider>
    </LeaseProvider>
  );
}

export const RestartSwitch: Story = {
  render: () => <RestartSurface row={agent} feed={feeds[0]!} />,
};

export const RestartSwitchBack: Story = {
  render: () => <RestartSurface row={{ ...agent, permissionMode: "bypass" }} feed={feeds[0]!} />,
};

/** A lane started by hand: its live report says bypass, and it has no launch stamp. */
export const RestartSwitchBackLiveOnly: Story = {
  render: () => <RestartSurface row={{ ...agent, livePermissionMode: "bypass" }} feed={feeds[0]!} />,
};

export const RestartBypassNotAllowed: Story = {
  render: () => <RestartSurface row={agent} feed={{ ...feeds[0]!, bypass: "not-allowed" }} />,
};

/** A row showing one finished switch's label, seeded through the store as the transport would. */
function RestartOutcome({ outcome, extra }: Readonly<{
  outcome: "restarted" | "start-failed" | "unsent-text";
  extra?: Readonly<{ sessionId?: string; startCode?: string; droppedFlags?: string[] }>;
}>): React.JSX.Element {
  const [lease] = useState(grantingLease);
  const [store] = useState(() => {
    const seeded = new RestartStateStore();
    const target = { nodeId: agent.machine, agentId: agent.id, occurrenceId: agent.occurrenceId ?? "" };
    seeded.begin(target, "bypass", "claude", agent.name);
    seeded.markSending(target, "restart-story");
    seeded.receive({
      type: "agent.restart.result",
      requestId: "restart-story",
      ...target,
      permissionMode: "bypass",
      outcome,
      ...extra,
    });
    return seeded;
  });
  return (
    <LeaseProvider value={lease}>
      <RenameProvider value={{ store: new RenameStateStore(), sendRename: () => false }}>
        <RestartProvider value={{ store, sendRestart: () => false, restartAvailable: () => true }}>
          <div data-story-rail="" style={{ maxWidth: "24rem" }}>
            {railRowShell(feeds, [agent])(agent, <button type="button" className="fleet-rail__row">{agent.name}</button>)}
          </div>
        </RestartProvider>
      </RenameProvider>
    </LeaseProvider>
  );
}

export const RestartStoppedNotRelaunched: Story = {
  render: () => <RestartOutcome outcome="start-failed" extra={{ sessionId: agent.sessionId ?? "", startCode: "bypass-unrecorded" }} />,
};

export const RestartUnsentText: Story = {
  render: () => <RestartOutcome outcome="unsent-text" />,
};

export const RestartDroppedFlags: Story = {
  render: () => <RestartOutcome outcome="restarted" extra={{ sessionId: agent.sessionId ?? "", droppedFlags: ["--add-dir", "other arguments"] }} />,
};

/** A rail whose row leaves before the switch answers, as an agent does between its stop and its relaunch. */
function RestartRowDeparts(): React.JSX.Element {
  const [lease] = useState(grantingLease);
  const [store] = useState(() => new RestartStateStore());
  const [rows, setRows] = useState<readonly AgentRow[]>([agent]);
  useEffect(() => {
    window.__departRestartRow = () => setRows([]);
    window.__deliverRestart = (message) => {
      store.receive(message);
    };
  }, [store]);
  const sendRestart = recordingSend(store);
  return (
    <LeaseProvider value={lease}>
      <RenameProvider value={{ store: new RenameStateStore(), sendRename: () => false }}>
        <RestartProvider value={{ store, sendRestart, restartAvailable: () => true }}>
          <div data-story-rail="" style={{ maxWidth: "24rem" }}>
            <RestartNotices rows={rows} />
            {rows.map((row) => (
              <Fragment key={row.id}>
                {railRowShell(feeds, [row])(row, <button type="button" className="fleet-rail__row">{row.name}</button>)}
              </Fragment>
            ))}
          </div>
        </RestartProvider>
      </RenameProvider>
    </LeaseProvider>
  );
}

export const RestartRowDepartsBeforeTheAnswer: Story = {
  render: () => <RestartRowDeparts />,
};
