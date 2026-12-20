import { useState, type ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { trackedWorkSamplePage, webV1WorstCasePage } from "@cairn/contract/tracked-work-page/testing";

import { TrackedWorkPageView } from "./TrackedWorkPage.tsx";

const meta = {
  title: "Tracked work/Page (sample data)",
  parameters: { layout: "fullscreen" },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

/** The notice lives in the story only, so it never reaches the app. */
function SampleNotice({ children }: { readonly children: ReactNode }): React.JSX.Element {
  return (
    <div>
      <p className="m-0 border-b border-border bg-bg-sunk px-4 py-2 text-step--1 font-semibold text-caution" role="note">
        Unreviewed preview, sample data
      </p>
      {children}
    </div>
  );
}

function SmallSample(): React.JSX.Element {
  const [project, setProject] = useState<string | null>(null);
  // Every registration answers as a new project and selects the sample's Not read yet project.
  const register = () => Promise.resolve({ kind: "registered", itemId: "muse", created: true } as const).finally(() => setProject("muse"));
  return (
    <SampleNotice>
      <TrackedWorkPageView page={trackedWorkSamplePage(project)} onSelectProject={setProject} onRegister={register} />
    </SampleNotice>
  );
}

/** Five projects across three tiers: In progress, Blocked, Done, Not started and Not read yet. Both sources read partial. */
export const SmallSampleStory: Story = { name: "Small sample", render: () => <SmallSample /> };

/** Linear connected and GitHub stale: the footer is the only place a source's state shows. */
export const SourcesConnectedAndStale: Story = {
  name: "Sources connected and stale",
  render: () => {
    const page = trackedWorkSamplePage();
    const sources = {
      linear: { state: "connected", oldestConfirmedAt: page.readAt, failedOrUnread: 0 },
      github: { state: "stale", oldestConfirmedAt: "2026-12-05T14:00:00Z", failedOrUnread: 0 },
    } as const;
    return <SampleNotice><TrackedWorkPageView page={{ ...page, sources }} onSelectProject={() => undefined} /></SampleNotice>;
  },
};

/** The Web V1 keel at its worst case: one project with five lanes. */
export const WebV1WorstCase: Story = {
  name: "Web V1 worst case",
  render: () => <SampleNotice><TrackedWorkPageView page={webV1WorstCasePage} onSelectProject={() => undefined} /></SampleNotice>,
};

/** The selected project's body was too large to send, so only its header and one line show; the rail and form stay. */
export const TooLargeToShow: Story = {
  name: "Too large to show",
  render: () => (
    <SampleNotice>
      <TrackedWorkPageView page={{ ...trackedWorkSamplePage(), selection: { kind: "too-large", itemId: "tracker" } }} onSelectProject={() => undefined} onRegister={() => Promise.resolve({ kind: "failed" })} />
    </SampleNotice>
  ),
};

/** The project's keel change is not on the default branch yet: the Map note names it, and GitHub counts no failed read. */
export const KeelNotMergedYet: Story = {
  name: "Keel not merged yet",
  render: () => {
    const page = trackedWorkSamplePage();
    const { selection } = page;
    const shown = selection.kind === "project" ? { ...page, selection: { ...selection, detail: { ...selection.detail, keelNotMerged: { changeId: "tracked-work-items" } } } } : page;
    return <SampleNotice><TrackedWorkPageView page={shown} onSelectProject={() => undefined} /></SampleNotice>;
  },
};
