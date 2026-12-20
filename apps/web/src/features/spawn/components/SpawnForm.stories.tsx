import type { Meta, StoryObj } from "@storybook/react-vite";
import type { AgentSpawnedMessage } from "@cairn/contract";
import { useState } from "react";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";

import { createFixtureSnapshot } from "../../../shared/fleet/fixtureSource.js";
import { FleetRail } from "../../fleet/index.ts";
import { MachineFeedsStrip } from "../../../shared/components/MachineFeedsStrip.js";
import { Shell } from "../../../app/layout/Shell.js";
import { SpawnForm, type SpawnFormProps } from "./SpawnForm.js";
import type { FleetSnapshot, MachineFeed } from "../../../shared/fleet/model.js";
import { WorkingDirectoryPicker } from "./WorkingDirectoryPicker.tsx";
import type { SpawnDraft, SpawnRecord } from "../state.js";
import { DirectoryListingStore, DirectoryProvider, DirectoryResolveStore } from "../directory.ts";
import {
  DIRECTORY_LIST_ACTION_CAPABILITY,
  SPAWN_ACTION_CAPABILITIES,
} from "../capabilities.ts";

const meta = {
  title: "Spawn/SpawnForm",
  component: SpawnForm,
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof SpawnForm>;

export default meta;

type Story = StoryObj<typeof meta>;

const localActionCapabilities = [
  ...SPAWN_ACTION_CAPABILITIES,
  DIRECTORY_LIST_ACTION_CAPABILITY,
  "pane.keys",
] as const;
const remoteActionCapabilities = [
  ...SPAWN_ACTION_CAPABILITIES,
  DIRECTORY_LIST_ACTION_CAPABILITY,
] as const;

function withActionCapabilities(
  snapshot: FleetSnapshot,
  capabilitiesByMachine: Readonly<Record<string, readonly string[] | undefined>>,
): FleetSnapshot {
  return {
    ...snapshot,
    feeds: snapshot.feeds.map((machineFeed) => {
      const actionCapabilities = capabilitiesByMachine[machineFeed.machine];
      return actionCapabilities === undefined
        ? machineFeed
        : { ...machineFeed, actionCapabilities: [...actionCapabilities], agentCliPresence: { claude: "present", codex: "present" } };
    }),
  };
}

const liveSnapshot = withActionCapabilities(createFixtureSnapshot("allLive"), {
  orbit: localActionCapabilities,
});
const agentOnlySnapshot: FleetSnapshot = {
  ...liveSnapshot,
  agents: liveSnapshot.agents.filter((agent) => agent.machine === "orbit"),
  feeds: [],
  transport: {
    state: "down",
    since: "2026-09-14T02:00:00.000Z",
    reason: "machine feed status is unavailable",
  },
};
const explicitLiveFeedSnapshot: FleetSnapshot = {
  ...agentOnlySnapshot,
  feeds: [{ machine: "orbit", feed: "live", since: null, actionCapabilities: [...localActionCapabilities], agentCliPresence: { claude: "present", codex: "present" } }],
  transport: { state: "live", since: null, reason: null },
};
const unavailableSnapshot = createFixtureSnapshot("oneMachineUnreachable");
const droppedSnapshot = createFixtureSnapshot("oneFeedDropped");
const filledDraft: SpawnDraft = {
  machine: "orbit",
  name: "invoice-reviewer",
  kind: "codex",
  model: "gpt-6.2-sol",
  effort: "max",
  workingDirectory: "/workspace/cairn",
  parentAgentId: "atlas-orch",
  parentNodeId: "orbit",
};
const remoteFilledDraft: SpawnDraft = {
  ...filledDraft,
  machine: "foundry",
  workingDirectory: "/workspace/foundry",
  parentAgentId: "lattice-orch",
  parentNodeId: "foundry",
};
const remoteCapableSnapshot = withActionCapabilities(createFixtureSnapshot("allLive"), {
  orbit: localActionCapabilities,
  foundry: remoteActionCapabilities,
});
const remoteWithoutDirectoryCapabilitySnapshot = withActionCapabilities(createFixtureSnapshot("allLive"), {
  orbit: localActionCapabilities,
  foundry: SPAWN_ACTION_CAPABILITIES,
});
const remoteWithoutCapabilitiesSnapshot = withActionCapabilities(createFixtureSnapshot("allLive"), {
  orbit: localActionCapabilities,
  foundry: [],
});
const directoryFixtureStore = new DirectoryListingStore();
directoryFixtureStore.begin("directory-story", "orbit", "");
directoryFixtureStore.receive({
  type: "directory.listing",
  requestId: "directory-story",
  nodeId: "orbit",
  relativePath: "",
  absolutePath: "/workspace",
  directories: [{ name: "Developer", relativePath: "Developer" }, { name: "Documents", relativePath: "Documents" }, { name: ".config", relativePath: ".config" }],
  truncated: false,
});
const unavailableDirectoryFixtureStore = new DirectoryListingStore();
const pendingDirectoryFixtureStore = new DirectoryListingStore();
pendingDirectoryFixtureStore.begin("directory-pending-story", "jetliner", "");
const listingDirectoryFixtureStore = new DirectoryListingStore();
listingDirectoryFixtureStore.begin("directory-listing-story", "jetliner", "");
listingDirectoryFixtureStore.receive({
  type: "directory.listing",
  requestId: "directory-listing-story",
  nodeId: "jetliner",
  relativePath: "",
  absolutePath: "/workspace/jetliner",
  directories: [{ name: "project", relativePath: "project" }],
  truncated: false,
});
const errorDirectoryFixtureStore = new DirectoryListingStore();
errorDirectoryFixtureStore.begin("directory-error-story", "jetliner", "");
errorDirectoryFixtureStore.receive({
  type: "error",
  requestId: "directory-error-story",
  code: "not-found",
  message: "The requested directory was not found",
});
const notImplementedDirectoryFixtureStore = new DirectoryListingStore();
notImplementedDirectoryFixtureStore.begin("directory-not-implemented-story", "jetliner", "");
notImplementedDirectoryFixtureStore.receive({
  type: "error",
  requestId: "directory-not-implemented-story",
  code: "not-implemented",
  message: "directory listing is not wired",
});
const unknownDirectoryFixtureStore = new DirectoryListingStore();
unknownDirectoryFixtureStore.begin("directory-unknown-story", "jetliner", "");
unknownDirectoryFixtureStore.markRequestUnknown("directory-unknown-story", "connection lost while listing");

type DirectoryRequestRecord = Readonly<{
  requestId: string;
  nodeId: string;
  relativePath: string;
}>;

type DirectoryPickerFixture = Readonly<{
  store: DirectoryListingStore;
  requests: DirectoryRequestRecord[];
  listDirectory: (nodeId: string, relativePath: string) => string;
}>;

const noDirectoryRequest = (): null => null;

function createDirectoryPickerFixture(requestPrefix: string): DirectoryPickerFixture {
  const store = new DirectoryListingStore();
  const requests: DirectoryRequestRecord[] = [];
  let requestSequence = 0;
  return {
    store,
    requests,
    listDirectory: (nodeId, relativePath) => {
      requestSequence += 1;
      const requestId = `${requestPrefix}-${String(requestSequence)}`;
      requests.push({ requestId, nodeId, relativePath });
      store.begin(requestId, nodeId, relativePath);
      return requestId;
    },
  };
}

function resetDirectoryPickerFixture(fixture: DirectoryPickerFixture): void {
  fixture.store.clear();
  fixture.requests.length = 0;
}

function seedDirectoryChildListing(
  fixture: DirectoryPickerFixture,
  relativePath: string,
  absolutePath: string,
): void {
  const requestId = fixture.listDirectory("jetliner", "");
  fixture.store.receive({
    type: "directory.listing",
    requestId,
    nodeId: "jetliner",
    relativePath,
    absolutePath,
    directories: [{ name: "b", relativePath: `${relativePath}/b`.replace(/^\//u, "") }],
    truncated: false,
  });
}

// The ascent story answers its own directory.list calls so a Playwright driver can
// descend and climb without a play function poking the store between clicks.
const ascentDirectoryTree = new Map<string, ReadonlyArray<{ name: string; relativePath: string }>>([
  ["", [{ name: "Developer", relativePath: "Developer" }]],
  ["Developer", [{ name: "cairn", relativePath: "Developer/cairn" }]],
  ["Developer/cairn", [{ name: "apps", relativePath: "Developer/cairn/apps" }]],
  ["Developer/cairn/apps", [{ name: "web", relativePath: "Developer/cairn/apps/web" }]],
]);

function createSelfServingDirectoryFixture(requestPrefix: string): DirectoryPickerFixture {
  const store = new DirectoryListingStore();
  const requests: DirectoryRequestRecord[] = [];
  let requestSequence = 0;
  return {
    store,
    requests,
    listDirectory: (nodeId, relativePath) => {
      requestSequence += 1;
      const requestId = `${requestPrefix}-${String(requestSequence)}`;
      requests.push({ requestId, nodeId, relativePath });
      store.begin(requestId, nodeId, relativePath);
      store.receive({
        type: "directory.listing",
        requestId,
        nodeId,
        relativePath,
        absolutePath: `/workspace/jetliner/${relativePath}`.replace(/\/$/u, ""),
        directories: [...(ascentDirectoryTree.get(relativePath) ?? [])],
        truncated: false,
      });
      return requestId;
    },
  };
}

const ascentDirectoryFixture = createSelfServingDirectoryFixture("directory-ascent-story");
const typedPathMissFixture = createSelfServingDirectoryFixture("directory-typed-miss-story");
const typedPathMissResolveStore = new DirectoryResolveStore();
let typedPathMissSequence = 0;

function AscentPickerHarness({ fixture, resolveStore }: {
  readonly fixture: DirectoryPickerFixture;
  readonly resolveStore?: DirectoryResolveStore;
}): React.JSX.Element {
  const [workingDirectory, setWorkingDirectory] = useState("");
  const missingPathResolution = resolveStore === undefined ? {} : {
    resolveStore,
    resolveDirectory: (): string => {
      typedPathMissSequence += 1;
      const requestId = `typed-path-miss-${String(typedPathMissSequence)}`;
      resolveStore.begin(requestId);
      resolveStore.receive({
        type: "directory.resolved",
        requestId,
        nodeId: "jetliner",
        reason: "not_found",
      });
      return requestId;
    },
  };
  return (
    <DirectoryProvider value={{
      store: fixture.store,
      listDirectory: fixture.listDirectory,
      ...missingPathResolution,
    }}>
      <WorkingDirectoryPicker
        machine="jetliner"
        value={workingDirectory}
        disabled={false}
        onChange={setWorkingDirectory}
        error={null}
      />
    </DirectoryProvider>
  );
}


const remoteDirectoryFixture = createDirectoryPickerFixture("remote-capable-story");
const remoteWithoutDirectoryCapabilityFixture = createDirectoryPickerFixture("remote-without-directory-story");
const remoteWithoutCapabilitiesFixture = createDirectoryPickerFixture("remote-without-capabilities-story");
const machineSwitchFixture = createDirectoryPickerFixture("machine-switch-story");

const directoryAcceptanceFixture = createDirectoryPickerFixture("directory-acceptance-story");
const chooseDirectoryFixture = createDirectoryPickerFixture("choose-directory-story");
const blurResolutionStore = new DirectoryResolveStore();
const blurResolutionRequests: string[] = [];
let blurResolutionSequence = 0;
const trailingAliasDirectoryFixture = createDirectoryPickerFixture("directory-trailing-alias-story");
seedDirectoryChildListing(
  trailingAliasDirectoryFixture,
  "a/",
  "/workspace/jetliner/a",
);
const dotAliasDirectoryFixture = createDirectoryPickerFixture("directory-dot-alias-story");
seedDirectoryChildListing(dotAliasDirectoryFixture, "./", "/workspace/jetliner");

const expectedAgentKinds = [
  "",
  "claude",
  "codex",
];

function optionValues(selectElement: HTMLSelectElement): string[] {
  return Array.from(selectElement.options, (optionElement) => optionElement.value);
}

const selectionSubmit = fn();

function DisabledDirectoryChoicesHarness(): React.JSX.Element {
  const [disabled, setDisabled] = useState(false);
  const [workingDirectory, setWorkingDirectory] = useState("");
  return (
    <DirectoryProvider value={{ store: directoryFixtureStore, listDirectory: () => null }}>
      <WorkingDirectoryPicker
        machine="orbit"
        value={workingDirectory}
        disabled={disabled}
        onChange={setWorkingDirectory}
        error={null}
      />
      <button type="button" onClick={() => setDisabled(true)}>simulate pending spawn</button>
    </DirectoryProvider>
  );
}

function DirectoryPickerHarness({
  directoryStore,
  listDirectory = noDirectoryRequest,
}: {
  readonly directoryStore: DirectoryListingStore;
  readonly listDirectory?: (nodeId: string, relativePath: string) => string | null;
}): React.JSX.Element {
  const [workingDirectory, setWorkingDirectory] = useState("");
  return (
    <DirectoryProvider value={{ store: directoryStore, listDirectory }}>
      <WorkingDirectoryPicker
        machine="jetliner"
        value={workingDirectory}
        disabled={false}
        onChange={setWorkingDirectory}
        error={null}
      />
    </DirectoryProvider>
  );
}

function BlurValidationHarness(): React.JSX.Element {
  const [workingDirectory, setWorkingDirectory] = useState("");
  return (
    <DirectoryProvider value={{
      store: new DirectoryListingStore(),
      resolveStore: blurResolutionStore,
      listDirectory: noDirectoryRequest,
      resolveDirectory: () => {
        blurResolutionSequence += 1;
        const requestId = `blur-resolution-${String(blurResolutionSequence)}`;
        blurResolutionRequests.push(requestId);
        blurResolutionStore.begin(requestId);
        return requestId;
      },
    }}>
      <WorkingDirectoryPicker
        machine="jetliner"
        value={workingDirectory}
        disabled={false}
        onChange={setWorkingDirectory}
        error={null}
      />
    </DirectoryProvider>
  );
}

function createRecord(overrides: Partial<SpawnRecord>): SpawnRecord {
  return {
    requestId: "spawn-story",
    machine: filledDraft.machine,
    name: filledDraft.name,
    kind: filledDraft.kind,
    workingDirectory: filledDraft.workingDirectory,
    model: filledDraft.model,
    effort: filledDraft.effort,
    parentAgentId: filledDraft.parentAgentId,
    parentNodeId: filledDraft.parentNodeId,
    sentAt: "2026-09-06T12:00:00.000Z",
    status: "pending",
    stage: "sent",
    ...overrides,
  };
}

function withOrbitLaunchStatus(
  launchStatus: Pick<MachineFeed, "launchRoutes" | "launchEnvironment">,
): FleetSnapshot {
  return {
    ...liveSnapshot,
    feeds: liveSnapshot.feeds.map((machineFeed) => (
      machineFeed.machine === "orbit" ? { ...machineFeed, ...launchStatus } : machineFeed
    )),
  };
}

const claudeDraft: SpawnDraft = { ...filledDraft, kind: "claude", model: "", effort: "" };
const keyAbsent = { anthropicApiKey: { status: "absent" }, observedAgeMilliseconds: 600_000 } as const;

export const RouteCliLogin: Story = {
  args: {
    snapshot: withOrbitLaunchStatus({ launchRoutes: { claude: { route: "none" } }, launchEnvironment: keyAbsent }),
    initialDraft: claudeDraft,
  },
  play: async ({ canvasElement }) => {
    const route = within(canvasElement).getByRole("region", { name: "route and billing" });
    await expect(route).toHaveTextContent("RouteCLI loginBillingLogin accountANTHROPIC_API_KEYNot set");
  },
};

export const RouteWrapper: Story = {
  args: {
    snapshot: withOrbitLaunchStatus({ launchRoutes: { codex: { route: "configured", label: "codex-lb" } } }),
    initialDraft: filledDraft,
  },
  play: async ({ canvasElement }) => {
    const route = within(canvasElement).getByRole("region", { name: "route and billing" });
    await expect(route).toHaveTextContent("Routecodex-lbBillingRoute account");
  },
};

export const RoutePerTokenWarning: Story = {
  args: {
    snapshot: withOrbitLaunchStatus({
      launchRoutes: { claude: { route: "none" } },
      launchEnvironment: { anthropicApiKey: { status: "present" }, observedAgeMilliseconds: 600_000 },
    }),
    initialDraft: claudeDraft,
  },
  play: async ({ canvasElement }) => {
    const route = within(canvasElement).getByRole("region", { name: "route and billing" });
    await expect(route).toHaveTextContent("BillingPer token (ANTHROPIC_API_KEY set)ANTHROPIC_API_KEYSet");
    await expect(route).not.toHaveTextContent("Login account");
  },
};

export const RouteUnknown: Story = {
  args: { snapshot: liveSnapshot, initialDraft: claudeDraft },
  play: async ({ canvasElement }) => {
    const route = within(canvasElement).getByRole("region", { name: "route and billing" });
    await expect(route).toHaveTextContent("RouteNot reportedBillingUnknownANTHROPIC_API_KEYNot reported");
  },
};

export const RouteUnusable: Story = {
  args: {
    snapshot: withOrbitLaunchStatus({
      launchRoutes: { claude: { route: "unusable", reason: "route-target-missing" } },
      launchEnvironment: keyAbsent,
    }),
    initialDraft: claudeDraft,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("region", { name: "route and billing" })).toHaveTextContent(
      "RouteUnusable (route-target-missing)BillingNone",
    );
    await expect(canvas.getByRole("button", { name: "spawn agent" })).toBeDisabled();
  },
};

export const RouteKeyNotChecked: Story = {
  args: {
    snapshot: withOrbitLaunchStatus({
      launchRoutes: { claude: { route: "none" } },
      launchEnvironment: { anthropicApiKey: { status: "could-not-check", reason: "probe-timeout" } },
    }),
    initialDraft: claudeDraft,
  },
  play: async ({ canvasElement }) => {
    const route = within(canvasElement).getByRole("region", { name: "route and billing" });
    await expect(route).toHaveTextContent("BillingUnknownANTHROPIC_API_KEYNot checked");
  },
};

export const RouteKeyNotReported: Story = {
  args: {
    snapshot: withOrbitLaunchStatus({ launchRoutes: { claude: { route: "none" } } }),
    initialDraft: claudeDraft,
  },
  play: async ({ canvasElement }) => {
    const route = within(canvasElement).getByRole("region", { name: "route and billing" });
    await expect(route).toHaveTextContent("BillingUnknownANTHROPIC_API_KEYNot reported");
  },
};

export const RouteKeyStale: Story = {
  args: {
    snapshot: withOrbitLaunchStatus({
      launchRoutes: { claude: { route: "none" } },
      launchEnvironment: { anthropicApiKey: { status: "absent" }, observedAgeMilliseconds: 3 * 60 * 60 * 1000 },
    }),
    initialDraft: claudeDraft,
  },
  play: async ({ canvasElement }) => {
    const route = within(canvasElement).getByRole("region", { name: "route and billing" });
    await expect(route).toHaveTextContent("ANTHROPIC_API_KEYNot set (checked 3h ago)");
  },
};

export const Empty: Story = {
  args: { snapshot: liveSnapshot },
};

export const ResetForm: Story = {
  args: { snapshot: liveSnapshot, initialDraft: filledDraft },
};

export const MachineListFromAgentState: Story = {
  args: {
    snapshot: agentOnlySnapshot,
    initialDraft: filledDraft,
  },
};

export const MachineListFromExplicitLiveFeed: Story = {
  args: {
    snapshot: explicitLiveFeedSnapshot,
    initialDraft: filledDraft,
  },
};

export const TypeDropdown: Story = {
  args: { snapshot: liveSnapshot, initialDraft: filledDraft },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const typeSelect = canvas.getByRole("combobox", { name: "type" });
    await expect(typeSelect).toHaveValue("codex");
    await expect(optionValues(typeSelect as HTMLSelectElement)).toEqual(expectedAgentKinds);
  },
};

export const ParentDropdown: Story = {
  args: { snapshot: liveSnapshot, initialDraft: filledDraft },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const parentSelect = canvas.getByRole("combobox", { name: /parent \(optional\)/u });
    // Orchestrators first, then machine, then name: a parent on either machine is offered.
    await expect(optionValues(parentSelect as HTMLSelectElement)).toEqual([
      "",
      "foundry::lattice-orch",
      "orbit::atlas-orch",
      "foundry::docs-gardener",
      "foundry::sanity-mailer",
      "foundry::schema-cleanup",
      "orbit::ad-hoc-grep",
      "orbit::billing-webhooks",
      "orbit::invoice-retry",
      "orbit::migrate-sandbox",
      "orbit::nightly-rollup",
      "orbit::pdf-renderer",
    ]);
    await expect(canvas.getByRole("option", { name: "lattice-orch (foundry)" })).toBeInTheDocument();
  },
};

export const ParentUnavailable: Story = {
  args: {
    snapshot: { ...liveSnapshot, agents: [] },
    initialDraft: { ...filledDraft, parentAgentId: null, parentNodeId: null },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const parentSelect = canvas.getByRole("combobox", { name: /parent \(optional\)/u });
    await expect(parentSelect).toBeDisabled();
    await expect(canvas.getByText("No agents are available as a parent yet.")).toBeInTheDocument();
  },
};

export const SelectionSubmission: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: { ...filledDraft, name: "selection-proof", parentAgentId: null, parentNodeId: null },
    onSubmit: selectionSubmit,
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.selectOptions(canvas.getByRole("combobox", { name: "type" }), "codex");
    await userEvent.selectOptions(
      canvas.getByRole("combobox", { name: /parent \(optional\)/u }),
      "orbit::billing-webhooks",
    );
    await userEvent.click(canvas.getByRole("button", { name: /^spawn agent$/u }));
    await expect(args.onSubmit).toHaveBeenCalledWith({
      machine: "orbit",
      name: "selection-proof",
      kind: "codex",
      workingDirectory: "/workspace/cairn",
      parentAgentId: "billing-webhooks",
      parentNodeId: "orbit",
      model: "gpt-6.2-sol",
      effort: "max",
    });
  },
};

export const TrimmedCopy: Story = {
  args: { snapshot: liveSnapshot },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByText("New agent", { exact: true })).not.toBeInTheDocument();
    await expect(
      canvas.queryByText("Choose the machine and intended parent. The sidecar acknowledgement is not readiness."),
    ).not.toBeInTheDocument();
  },
};

export const Filled: Story = {
  args: { snapshot: liveSnapshot, initialDraft: filledDraft },
};

export const SidecarHostSelected: Story = {
  args: { snapshot: liveSnapshot, initialDraft: filledDraft },
  render: (storyArgs) => (
    <DirectoryProvider value={{ store: directoryFixtureStore, listDirectory: () => null }}>
      <SpawnForm {...storyArgs} />
    </DirectoryProvider>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const machineSelect = canvas.getByRole("combobox", { name: "machine" });
    const hostOption = canvas.getByRole("option", { name: "orbit (feed live)" });
    await expect(machineSelect).toHaveValue("orbit");
    await expect(hostOption).not.toBeDisabled();
    await expect(canvas.getByRole("button", { name: "browse" })).not.toBeDisabled();
    await expect(canvas.getByRole("button", { name: "spawn agent" })).not.toBeDisabled();
  },
};

export const RemoteMachineCapable: Story = {
  args: {
    snapshot: remoteCapableSnapshot,
    initialDraft: { ...remoteFilledDraft, workingDirectory: "" },
  },
  render: (storyArgs) => {
    resetDirectoryPickerFixture(remoteDirectoryFixture);
    return (
      <DirectoryProvider value={{ store: remoteDirectoryFixture.store, listDirectory: remoteDirectoryFixture.listDirectory }}>
        <SpawnForm {...storyArgs} />
      </DirectoryProvider>
    );
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => {
      if (remoteDirectoryFixture.requests.length !== 1) {
        throw new Error(`Expected one remote root request, received ${String(remoteDirectoryFixture.requests.length)}`);
      }
    });
    const recordedRequest = remoteDirectoryFixture.requests[0];
    if (recordedRequest === undefined) {
      throw new Error("Remote machine did not request its root directory");
    }
    await expect(recordedRequest.nodeId).toBe("foundry");
    await expect(recordedRequest.relativePath).toBe("");
    remoteDirectoryFixture.store.receive({
      type: "directory.listing",
      requestId: recordedRequest.requestId,
      nodeId: recordedRequest.nodeId,
      relativePath: recordedRequest.relativePath,
      absolutePath: "/workspace/foundry",
      directories: [{ name: "project", relativePath: "project" }],
      truncated: false,
    });
    await waitFor(async () => {
      await expect(canvas.getByRole("tree", { name: "Directories" })).toBeInTheDocument();
      await expect(canvas.getByRole("treeitem", { name: "project" })).toBeInTheDocument();
    });
    await expect(canvas.getByRole("button", { name: "spawn agent" })).not.toBeDisabled();
  },
};

export const RemoteMachineWithoutDirectoryCapability: Story = {
  args: {
    snapshot: remoteWithoutDirectoryCapabilitySnapshot,
    initialDraft: { ...remoteFilledDraft, workingDirectory: "" },
  },
  render: (storyArgs) => {
    resetDirectoryPickerFixture(remoteWithoutDirectoryCapabilityFixture);
    return (
      <DirectoryProvider value={{ store: remoteWithoutDirectoryCapabilityFixture.store, listDirectory: remoteWithoutDirectoryCapabilityFixture.listDirectory }}>
        <SpawnForm {...storyArgs} />
      </DirectoryProvider>
    );
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "browse" }));
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "This machine cannot act yet: its hello did not advertise directory browsing.",
    );
    await expect(remoteWithoutDirectoryCapabilityFixture.requests).toHaveLength(0);
    await expect(canvas.getByRole("button", { name: "browse" })).toBeDisabled();
    await expect(canvas.getByRole("button", { name: "spawn agent" })).toBeDisabled();
  },
};

export const RemoteMachineWithoutCapabilities: Story = {
  args: {
    snapshot: remoteWithoutCapabilitiesSnapshot,
    initialDraft: { ...remoteFilledDraft, workingDirectory: "" },
  },
  render: (storyArgs) => {
    resetDirectoryPickerFixture(remoteWithoutCapabilitiesFixture);
    return (
      <DirectoryProvider value={{ store: remoteWithoutCapabilitiesFixture.store, listDirectory: remoteWithoutCapabilitiesFixture.listDirectory }}>
        <SpawnForm {...storyArgs} />
      </DirectoryProvider>
    );
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "This machine cannot act yet: its hello did not advertise directory browsing.",
    );
    await expect(remoteWithoutCapabilitiesFixture.requests).toHaveLength(0);
    await expect(canvas.getByRole("button", { name: "browse" })).toBeDisabled();
    await expect(canvas.getByRole("button", { name: "spawn agent" })).toBeDisabled();
  },
};

export const MachineSwitchingRelistsTheNewRoot: Story = {
  args: {
    snapshot: remoteCapableSnapshot,
    initialDraft: { ...filledDraft, workingDirectory: "" },
  },
  render: (storyArgs) => {
    resetDirectoryPickerFixture(machineSwitchFixture);
    return (
      <DirectoryProvider value={{ store: machineSwitchFixture.store, listDirectory: machineSwitchFixture.listDirectory }}>
        <SpawnForm {...storyArgs} />
      </DirectoryProvider>
    );
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "browse" }));
    await waitFor(() => {
      if (machineSwitchFixture.requests.length !== 1) {
        throw new Error(`Expected one initial root request, received ${String(machineSwitchFixture.requests.length)}`);
      }
    });
    const firstRequest = machineSwitchFixture.requests[0];
    if (firstRequest === undefined) {
      throw new Error("Initial machine did not request its root directory");
    }
    await expect(firstRequest.nodeId).toBe("orbit");
    machineSwitchFixture.store.receive({
      type: "directory.listing",
      requestId: firstRequest.requestId,
      nodeId: firstRequest.nodeId,
      relativePath: firstRequest.relativePath,
      absolutePath: "/workspace/orbit",
      directories: [{ name: "old-root", relativePath: "old-root" }],
      truncated: false,
    });
    await waitFor(() => expect(canvas.getByRole("button", { name: "old-root" })).toBeInTheDocument());
    await userEvent.click(canvas.getByRole("button", { name: "use this folder" }));
    await expect(canvas.getByPlaceholderText("/workspace/project")).toHaveValue("");

    await userEvent.selectOptions(canvas.getByRole("combobox", { name: "machine" }), "foundry");
    await expect(canvas.getByRole("combobox", { name: "machine" })).toHaveValue("foundry");
    await expect(canvas.getByPlaceholderText("/workspace/project")).toHaveValue("");
    await userEvent.click(canvas.getByRole("button", { name: "browse" }));
    await waitFor(() => {
      if (machineSwitchFixture.requests.length !== 2) {
        throw new Error(`Expected a new root request after switching machines, received ${String(machineSwitchFixture.requests.length)}`);
      }
    });
    const secondRequest = machineSwitchFixture.requests[1];
    if (secondRequest === undefined) {
      throw new Error("New machine did not request its root directory");
    }
    await expect(secondRequest.nodeId).toBe("foundry");
    await expect(secondRequest.relativePath).toBe("");
    await expect(canvas.getByText("Loading directories...", { exact: true })).toBeInTheDocument();
    machineSwitchFixture.store.receive({
      type: "directory.listing",
      requestId: secondRequest.requestId,
      nodeId: secondRequest.nodeId,
      relativePath: secondRequest.relativePath,
      absolutePath: "/workspace/foundry",
      directories: [{ name: "new-root", relativePath: "new-root" }],
      truncated: false,
    });
    await waitFor(() => expect(canvas.getByRole("button", { name: "new-root" })).toBeInTheDocument());
    await expect(canvas.queryByRole("button", { name: "/workspace/orbit" })).not.toBeInTheDocument();
  },
};

export const WorkingDirectoryBrowser: Story = {
  args: { snapshot: liveSnapshot },
  render: () => (
    <DirectoryPickerHarness
      directoryStore={chooseDirectoryFixture.store}
      listDirectory={chooseDirectoryFixture.listDirectory}
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    resetDirectoryPickerFixture(chooseDirectoryFixture);
    await userEvent.click(canvas.getByRole("button", { name: "browse" }));
    const rootRequest = chooseDirectoryFixture.requests.at(-1);
    if (rootRequest === undefined) throw new Error("Root browse did not issue a directory request");
    chooseDirectoryFixture.store.receive({
      type: "directory.listing",
      requestId: rootRequest.requestId,
      nodeId: rootRequest.nodeId,
      relativePath: "",
      absolutePath: "/workspace",
      directories: [{ name: "project", relativePath: "project" }],
      truncated: false,
    });
    await waitFor(() => expect(canvas.getByRole("treeitem", { name: "project" })).toBeInTheDocument());
    await userEvent.click(canvas.getByRole("treeitem", { name: "project" }));
    const childRequest = chooseDirectoryFixture.requests.at(-1);
    if (childRequest === undefined) throw new Error("Child navigation did not issue a directory request");
    chooseDirectoryFixture.store.receive({
      type: "directory.listing",
      requestId: childRequest.requestId,
      nodeId: childRequest.nodeId,
      relativePath: "project",
      absolutePath: "/workspace/project",
      directories: [],
      truncated: false,
    });
    await waitFor(() => expect(canvas.getByLabelText("Choose working directory")).toHaveTextContent("root / project"));
    await userEvent.click(canvas.getByRole("button", { name: "use this folder" }));
    await expect(canvas.getByPlaceholderText("/workspace/project")).toHaveValue("project");
  },
};

export const WorkingDirectoryBlurValidationStaysClosed: Story = {
  args: { snapshot: liveSnapshot },
  render: () => <BlurValidationHarness />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    blurResolutionRequests.length = 0;
    await userEvent.type(canvas.getByPlaceholderText("/workspace/project"), "/workspace/project");
    await userEvent.tab();
    const requestId = blurResolutionRequests.at(-1);
    if (requestId === undefined) throw new Error("Blur validation did not issue a resolve request");
    blurResolutionStore.receive({
      type: "directory.resolved",
      requestId,
      nodeId: "jetliner",
      relativePath: "project",
      absolutePath: "/workspace/project",
    });
    await waitFor(() => expect(canvasElement.querySelector('[data-walk="spawn-working-directory-panel"]')).toBeNull());
  },
};

export const WorkingDirectoryBrowserEmpty: Story = {
  args: { snapshot: liveSnapshot },
  render: () => (
    <DirectoryPickerHarness
      directoryStore={directoryAcceptanceFixture.store}
      listDirectory={directoryAcceptanceFixture.listDirectory}
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    directoryAcceptanceFixture.requests.length = 0;
    await userEvent.click(canvas.getByRole("button", { name: "browse" }));
    const recordedRequest = directoryAcceptanceFixture.requests.at(-1);
    if (recordedRequest === undefined) {
      throw new Error("Browse did not issue a directory request");
    }
    await expect(recordedRequest.nodeId).toBe("jetliner");
    await expect(recordedRequest.relativePath).toBe("");
    await waitFor(() => expect(canvas.getByText("Loading directories...", { exact: true })).toBeInTheDocument());
    directoryAcceptanceFixture.store.receive({
      type: "directory.listing",
      requestId: recordedRequest.requestId,
      nodeId: recordedRequest.nodeId,
      relativePath: recordedRequest.relativePath,
      absolutePath: "/workspace/jetliner",
      directories: [{ name: "project", relativePath: "project" }],
      truncated: false,
    });
    await waitFor(async () => {
      await expect(canvas.getByRole("tree", { name: "Directories" })).toBeInTheDocument();
      await expect(canvas.getByRole("treeitem", { name: "project" })).toBeInTheDocument();
    });
  },
};

export const WorkingDirectoryPickerPanelGeometry: Story = {
  args: { snapshot: liveSnapshot },
  render: () => (
    <DirectoryPickerHarness
      directoryStore={directoryAcceptanceFixture.store}
      listDirectory={directoryAcceptanceFixture.listDirectory}
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    resetDirectoryPickerFixture(directoryAcceptanceFixture);
    await userEvent.click(canvas.getByRole("button", { name: "browse" }));
    const panel = canvas.getByLabelText("Choose working directory");
    await expect(panel).toBeVisible();
    const geometry = panel.getBoundingClientRect();
    if (geometry.width <= 0 || geometry.height <= 0) throw new Error("picker panel has no visible geometry");
  },
};

export const WorkingDirectoryAscendFromDepth: Story = {
  args: { snapshot: liveSnapshot },
  render: () => <AscentPickerHarness fixture={ascentDirectoryFixture} />,
};

export const WorkingDirectoryTypedPathMiss: Story = {
  args: { snapshot: liveSnapshot },
  render: () => <AscentPickerHarness fixture={typedPathMissFixture} resolveStore={typedPathMissResolveStore} />,
};

export const WorkingDirectoryBrowserUnavailable: Story = {
  args: { snapshot: liveSnapshot },
  render: () => <DirectoryPickerHarness directoryStore={unavailableDirectoryFixtureStore} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "browse" }));
    await waitFor(() => expect(canvas.getByRole("alert")).toHaveTextContent(
      "Browsing is not available: no connection to this machine",
    ));
  },
};

async function assertAliasChildRequest(
  canvasElement: HTMLElement,
  fixture: DirectoryPickerFixture,
  expectedRelativePath: string,
): Promise<void> {
  const canvas = within(canvasElement);
  fixture.requests.length = 0;
  await userEvent.click(canvas.getByRole("button", { name: "browse" }));
  const rootRequest = fixture.requests.at(-1);
  if (rootRequest === undefined) throw new Error("Root browse did not issue a directory request");
  fixture.store.receive({
    type: "directory.listing",
    requestId: rootRequest.requestId,
    nodeId: rootRequest.nodeId,
    relativePath: rootRequest.relativePath,
    absolutePath: "/workspace/jetliner",
    directories: [{ name: "b", relativePath: expectedRelativePath }],
    truncated: false,
  });
  await waitFor(() => expect(canvas.getByRole("treeitem", { name: "b" })).toBeInTheDocument());
  await userEvent.click(canvas.getByRole("treeitem", { name: "b" }));
  const recordedRequest = fixture.requests.at(-1);
  if (recordedRequest === undefined) {
    throw new Error("Child navigation did not issue a directory request");
  }
  await expect(recordedRequest.nodeId).toBe("jetliner");
  await expect(recordedRequest.relativePath).toBe(expectedRelativePath);
}

export const WorkingDirectoryBrowserTrailingAliasChild: Story = {
  args: { snapshot: liveSnapshot },
  render: () => (
    <DirectoryPickerHarness
      directoryStore={trailingAliasDirectoryFixture.store}
      listDirectory={trailingAliasDirectoryFixture.listDirectory}
    />
  ),
  play: async ({ canvasElement }) => {
    await assertAliasChildRequest(canvasElement, trailingAliasDirectoryFixture, "a/b");
  },
};

export const WorkingDirectoryBrowserDotAliasChild: Story = {
  args: { snapshot: liveSnapshot },
  render: () => (
    <DirectoryPickerHarness
      directoryStore={dotAliasDirectoryFixture.store}
      listDirectory={dotAliasDirectoryFixture.listDirectory}
    />
  ),
  play: async ({ canvasElement }) => {
    await assertAliasChildRequest(canvasElement, dotAliasDirectoryFixture, "b");
  },
};

export const WorkingDirectoryBrowserPending: Story = {
  args: { snapshot: liveSnapshot },
  render: () => <DirectoryPickerHarness directoryStore={pendingDirectoryFixtureStore} />,
};

export const WorkingDirectoryBrowserListing: Story = {
  args: { snapshot: liveSnapshot },
  render: () => <DirectoryPickerHarness directoryStore={listingDirectoryFixtureStore} />,
};

export const WorkingDirectoryBrowserError: Story = {
  args: { snapshot: liveSnapshot },
  render: () => <DirectoryPickerHarness directoryStore={errorDirectoryFixtureStore} />,
};

export const WorkingDirectoryBrowserNotImplemented: Story = {
  args: { snapshot: liveSnapshot },
  render: () => <DirectoryPickerHarness directoryStore={notImplementedDirectoryFixtureStore} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "browse" }));
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "directory listing is not wired",
    );
  },
};

export const WorkingDirectoryBrowserUnknown: Story = {
  args: { snapshot: liveSnapshot },
  render: () => <DirectoryPickerHarness directoryStore={unknownDirectoryFixtureStore} />,
};

export const WorkingDirectoryButtonsDisabled: Story = {
  args: { snapshot: liveSnapshot },
  render: () => <DisabledDirectoryChoicesHarness />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "browse" }));
    await userEvent.click(canvas.getByRole("button", { name: "simulate pending spawn" }));
    for (const directoryButton of canvas.getAllByRole("treeitem", { name: /workspace|Developer|Documents|\.config/u })) {
      await expect(directoryButton).toBeDisabled();
    }
  },
};

export const Pending: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({ status: "pending" }),
  },
};

export const MachineNotConnected: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "failed",
      errorCode: "machine-not-connected",
      errorMessage: "machine orbit is not connected",
    }),
  },
};

export const SpawnFailed: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "failed",
      errorCode: "spawn-failed",
      errorMessage: "daemon rejected the spawn",
    }),
  },
};

export const AgentNameTaken: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "failed",
      errorCode: "agent-name-taken",
      errorMessage: "invoice-reviewer is already in use",
    }),
  },
};

export const ValidationFailedUnderKind: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "failed",
      errorCode: "validation-failed",
      errorFieldPath: "kind",
      errorMessage: "kind is not supported by the daemon",
    }),
  },
};

// CAI-1877. ad-hoc-grep in the fixture is a top-level lane, so the picker lists it disabled with
// its reason, and a stale selection that reaches the sidecar comes back typed under the field.
export const ParentWithNoOrchestratorRefused: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "failed",
      errorCode: "validation-failed",
      errorFieldPath: "parentAgentId",
      errorMessage:
        "Parent agent ad-hoc-grep is not an orchestrator and sits under none, so nothing can group beneath it",
    }),
  },
};

export const NotImplemented: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "failed",
      errorCode: "not-implemented",
      errorMessage: "spawn is not wired",
    }),
  },
};

export const MachineUnreachable: Story = {
  args: {
    snapshot: unavailableSnapshot,
    initialDraft: { ...filledDraft, machine: "quarry", parentAgentId: null, parentNodeId: null },
  },
};

export const MachineDroppedAfterChoosing: Story = {
  args: {
    snapshot: droppedSnapshot,
    initialDraft: { ...filledDraft, machine: "foundry", parentAgentId: null, parentNodeId: null },
  },
};

export const UnknownAfterSocketLoss: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "unknown",
      unknownReason: "connection lost while spawn was pending",
    }),
  },
};

export const DeliveredWaitingForStart: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      stage: "delivered",
      deliveredPaneId: "w3:p1",
    }),
  },
};

export const DeliveredNotStarted: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "start-unconfirmed",
      stage: "delivered",
      deliveredPaneId: "w3:p1",
      startWaitedMs: 180_000,
    }),
  },
};

export const AcknowledgedWaitingOnStartingAgent: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "acknowledged",
      spawnedAgent: {
        type: "agent.spawned",
        requestId: "spawn-story",
        nodeId: filledDraft.machine,
        agentId: "agent-invoice-reviewer",
        name: filledDraft.name,
        sessionId: null,
        paneId: "pane-invoice-reviewer",
        parentAgentId: filledDraft.parentAgentId,
        occurrenceId: "occurrence-agent-invoice-reviewer",
      },
    }),
  },
};

const startingSpawnedAgent = {
  type: "agent.spawned" as const,
  requestId: "spawn-story",
  nodeId: filledDraft.machine,
  agentId: "agent-invoice-reviewer",
  name: filledDraft.name,
  sessionId: null,
  paneId: "pane-invoice-reviewer",
  parentAgentId: filledDraft.parentAgentId,
  occurrenceId: "occurrence-agent-invoice-reviewer",
};

function spawnedAgentWithState(
  startedState: NonNullable<AgentSpawnedMessage["startedState"]>,
): AgentSpawnedMessage {
  return { ...startingSpawnedAgent, startedState };
}

export const AcknowledgedBlocked: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "acknowledged",
      spawnedAgent: spawnedAgentWithState("blocked"),
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "Started; waiting for your input in the pane",
    );
  },
};

export const AcknowledgedWorking: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "acknowledged",
      spawnedAgent: spawnedAgentWithState("working"),
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "Started; the agent is working",
    );
  },
};

export const AcknowledgedInteractiveReady: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "acknowledged",
      spawnedAgent: spawnedAgentWithState("interactive_ready"),
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const status = canvas.getByRole("status");
    await expect(status).toHaveTextContent("Started; the agent is ready");
    await expect(status).not.toHaveTextContent("waiting for your input");
  },
};

export const AcknowledgedFolderTrusted: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "acknowledged",
      spawnedAgent: {
        ...spawnedAgentWithState("interactive_ready"),
        trustSeeded: "seeded",
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText(/Trusted this folder for Codex/u)).toBeInTheDocument();
  },
};

export const AcknowledgedFolderOutsideSpawnRoot: Story = {
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "acknowledged",
      spawnedAgent: {
        ...spawnedAgentWithState("blocked"),
        trustSeeded: "outside-spawn-root",
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText(/Codex asks you to trust it in the pane/u),
    ).toBeInTheDocument();
  },
};

// The clipping only reproduces with the shell's scrolling center column around the form.
function SpawnFormInShell(formProps: SpawnFormProps): React.JSX.Element {
  return (
    <Shell
      bottomStrip={<MachineFeedsStrip feeds={formProps.snapshot.feeds} />}
      center={<SpawnForm {...formProps} />}
      rail={(
        <FleetRail
          machineFeeds={formProps.snapshot.feeds}
          rows={formProps.snapshot.agents}
        />
      )}
    />
  );
}

export const AcknowledgedWaitingInShell: Story = {
  parameters: { layout: "fullscreen" },
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "acknowledged",
      spawnedAgent: startingSpawnedAgent,
    }),
  },
  render: (storyArgs) => <SpawnFormInShell {...storyArgs} />,
};

export const PendingInShell: Story = {
  parameters: { layout: "fullscreen" },
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({ status: "pending" }),
  },
  render: (storyArgs) => <SpawnFormInShell {...storyArgs} />,
};

export const AcknowledgedWithSessionInShell: Story = {
  parameters: { layout: "fullscreen" },
  args: {
    snapshot: liveSnapshot,
    initialDraft: filledDraft,
    pendingRecord: createRecord({
      status: "acknowledged",
      spawnedAgent: { ...startingSpawnedAgent, sessionId: "session-invoice-reviewer" },
    }),
  },
  render: (storyArgs) => <SpawnFormInShell {...storyArgs} />,
};
