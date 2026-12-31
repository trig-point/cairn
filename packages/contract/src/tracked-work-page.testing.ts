// Sample data for tests and stories only; app code must not import this module.
import webV1Sample from "./tracked-work-page-web-v1.fixture.json" with { type: "json" };
import { trackedWorkPageSchema, type PageMember, type ProjectDetail, type RailEntry, type TrackedWorkPage } from "./tracked-work-page.ts";

const readAt = "2026-12-06T14:00:00Z";
const earlier = "2026-12-06T13:00:00Z";
const linear = (identifier: string) => ({ connectionId: "linear-personal", externalId: identifier });
const issueUrl = (identifier: string) => `https://linear.app/cairn-tracked-work-sample/issue/${identifier}`;
const lane = (name: string, node: string) => ({ agentId: `sample-${name}`, name, node });

function railEntry(itemId: string, tier: string, status: RailEntry["status"], inUse: number, orchestrator: RailEntry["orchestrator"]): RailEntry {
  return {
    itemId,
    words: `Sample project ${itemId}`,
    tier,
    project: { name: `Sample ${itemId}`, url: `https://linear.app/cairn-tracked-work-sample/project/${itemId}` },
    status,
    orchestrator,
    lanes: { inUse, limit: null, openSlots: null },
    priority: null,
    staleness: { status: "fresh", anchor: "registration", anchorAt: readAt },
  };
}

const rail: readonly RailEntry[] = [
  railEntry("tracker", "now", { word: "in-progress", blocked: 1, needYou: 1 }, 2, lane("tracker-orch", "m5")),
  railEntry("review-service", "now", { word: "blocked", reason: "Waiting on you" }, 1, lane("review-orch", "linux-host")),
  railEntry("installer", "next", { word: "done" }, 0, lane("install-orch", "m1")),
  railEntry("antigravity", "later", { word: "not-started" }, 0, null),
  { ...railEntry("muse", "later", { word: "not-read-yet" }, 0, null), project: null },
];

type Category = "backlog" | "started" | "completed";
const member = (identifier: string, title: string, category: Category, blockedBy: PageMember["blockedBy"] = []): PageMember => ({
  issueRef: linear(identifier), identifier, title, url: issueUrl(identifier),
  workflowStateName: { backlog: "Backlog", started: "In Progress", completed: "Done" }[category],
  category, priorityRank: null, stage: category === "completed" ? "merged" : "not-done",
  completedAt: category === "completed" ? readAt : null, blockedBy,
});

function detailOf(itemId: string, members: PageMember[] | null): ProjectDetail {
  return {
    itemId, members, assignments: [], nextStep: null, keel: null, keelNotes: { notInKeel: [] },
    taskMapping: [], pullRequests: [], asks: [], notes: [], mirror: null,
  };
}

const pr = (number: number) => ({ connectionId: "github", externalId: `trig-point/cairn#${number}` });
const openPr = { repositoryRef: { connectionId: "github", externalId: "trig-point/cairn" }, state: "open" } as const;
const pullRequest = (number: number, identifier: string) => ({ prRef: pr(number), issueRef: linear(identifier), name: `cairn #${number}` });
const prUrl = (number: number) => `https://github.com/trig-point/cairn/pull/${number}`;

/**
 * The In progress project shows a PR shared by two members and a PR whose merge read confirmed it missing. The first
 * row's latest merge read failed, so it shows its last confirmed value and GitHub reads partial.
 */
const trackerDetail: ProjectDetail = {
  ...detailOf("tracker", [
    member("CAI-5410", "Tracked work page read contract", "started"),
    member("CAI-5411", "Tracked work page frame and rail", "started", [
      { issueRef: linear("CAI-5126"), identifier: "CAI-5126", category: "started", title: null, projectName: null, url: null },
    ]),
    member("CAI-5412", "Issues view top half", "backlog"),
  ]),
  assignments: [
    { issueRef: linear("CAI-5410"), task: null, lane: lane("build-cai-5410", "m5"), rowState: "in-review", since: readAt },
    { issueRef: linear("CAI-5411"), task: null, lane: lane("build-cai-5411", "linux-host"), rowState: "needs-you", since: readAt },
  ],
  nextStep: { issueRef: linear("CAI-5412"), identifier: "CAI-5412" },
  pullRequests: [
    { ...pullRequest(2650, "CAI-5410"), url: prUrl(2650), merge: openPr, reviewRound: "Round 1: SHIP, current commit unknown" },
    { ...pullRequest(2650, "CAI-5411"), url: prUrl(2650), merge: openPr, reviewRound: "Round 1: SHIP, current commit unknown" },
    { ...pullRequest(2651, "CAI-5411"), url: null, merge: { state: "missing" } },
  ],
  asks: [{ askId: "ask_sample", title: "Approve the rail layout?", issueRef: linear("CAI-5411"), createdAt: readAt }],
};

const details: ReadonlyMap<string, ProjectDetail> = new Map([
  ["tracker", trackerDetail],
  ["review-service", detailOf("review-service", [member("CAI-5301", "Review rounds on every fleet machine", "started")])],
  ["installer", detailOf("installer", [member("CAI-5302", "Installer final check names the failing step", "completed")])],
  ["antigravity", detailOf("antigravity", [])],
  ["muse", detailOf("muse", null)],
]);

/**
 * The small sample: In progress, Blocked waiting on you, Done, Not started and Not read yet. Muse's first project and
 * membership reads failed, so Linear reads partial with two failed reads.
 */
export function trackedWorkSamplePage(project: string | null = null): TrackedWorkPage {
  const selectedId = project ?? rail[0]?.itemId ?? null;
  const detail = selectedId === null ? undefined : details.get(selectedId);
  return trackedWorkPageSchema.parse({
    request: { directors: { scope: "all" }, project },
    readAt,
    sources: {
      linear: { state: "partial", oldestConfirmedAt: earlier, failedOrUnread: 2 },
      github: { state: "partial", oldestConfirmedAt: earlier, failedOrUnread: 1 },
    },
    tiers: [{ tier: "now", label: "Now" }, { tier: "next", label: "Next" }, { tier: "later", label: "Later" }],
    rail,
    selection: detail ? { kind: "project", detail } : { kind: selectedId === null ? "none" : "missing" },
  });
}

/** The Web V1 worst case (304 keel tasks), converted once from the design fixture; `webV1SampleSource` lists what is invented. */
const worstCaseBase = trackedWorkPageSchema.parse(webV1Sample.page);
if (worstCaseBase.selection.kind !== "project" || worstCaseBase.selection.detail.members === null) throw new Error("The sample has no project members");
const worstCaseDetail = worstCaseBase.selection.detail;
const issueKey = ({ connectionId, externalId }: PageMember["issueRef"]) => JSON.stringify([connectionId, externalId]);
const drift = new Set(worstCaseDetail.keelNotes.notInKeel.map(issueKey));
export const webV1WorstCasePage: TrackedWorkPage = { ...worstCaseBase, selection: { ...worstCaseBase.selection, detail: { ...worstCaseDetail,
  members: worstCaseDetail.members!.map((member) => drift.has(issueKey(member.issueRef)) ? { ...member, keelDrift: true } : member) } } };
export const webV1SampleSource = { designSource: webV1Sample.designSource, real: webV1Sample.real, invented: webV1Sample.invented };

/** One member of the real-size Web V1 project as its membership and PR link reads give it; `minute` is its completion. */
export type RealSizeMember = Readonly<{ id: string; title: string; open: boolean; minute: number; teamId: string; pullRequests: readonly string[] }>;

export const REAL_SIZE_PROJECT = "web-v1";
const realSizeBase = Date.parse("2026-12-01T00:00:00.000Z");
/** The real-size fixture's completion time for a minute offset. */
export const realSizeAt = (minute: number) => new Date(realSizeBase + minute * 60_000).toISOString();

/**
 * Web V1 at the size the M5 measured: 1,190 distinct members, 28 open and 1,196 PR associations. Completions tie in
 * pairs, the first 34 completed tickets also share 17 PRs in pairs, and titles carry non-ASCII and JSON-escaped text.
 */
export const realSizeWebV1: readonly RealSizeMember[] = (() => {
  let completed = 0;
  return Array.from({ length: 1190 }, (_slot, index): RealSizeMember => {
    const open = index % 43 === 0;
    const order = open ? -1 : completed++;
    const shared = order >= 0 && order < 34 ? [`trig-point/cairn#${5000 + Math.floor(order / 2)}`] : [];
    return {
      id: `CAI-${1000 + index}`, open, minute: Math.floor(index / 2), teamId: index % 3 === 0 ? "team-core" : "team-web",
      title: `Ship ${index}: “quoted” "raw" \\ path 界 ✓ ${"x".repeat(60)}`,
      pullRequests: open ? [] : [`trig-point/cairn#${order + 1}`, ...shared],
    };
  });
})();

/** A real-size PR's title as its merge read gives it. */
export const realSizePullRequestTitle = (prRef: string) => `Land ${prRef.slice(prRef.indexOf("#"))} “界” "q"`;

/** The real-size project as the full page a v1 route serves, with the small installer sample beside it in the rail. */
export function realSizeWebV1Page(project: string | null = null): TrackedWorkPage {
  const installer = trackedWorkSamplePage("installer");
  const webV1Rail: RailEntry = { ...railEntry(REAL_SIZE_PROJECT, "now", { word: "in-progress", blocked: 0, needYou: 0 }, 0, null), words: "Web V1" };
  const selected = project ?? REAL_SIZE_PROJECT;
  if (selected !== REAL_SIZE_PROJECT) return trackedWorkPageSchema.parse({ ...installer, request: { directors: { scope: "all" }, project }, rail: [webV1Rail, ...installer.rail.filter((entry) => entry.itemId === "installer")] });
  const members = realSizeWebV1.map((row): PageMember => ({
    ...member(row.id, row.title, row.open ? "backlog" : "completed"), completedAt: row.open ? null : realSizeAt(row.minute),
  }));
  const pullRequests = realSizeWebV1.flatMap((row) => row.pullRequests.map((prRef) => ({
    prRef: { connectionId: "github", externalId: prRef }, issueRef: linear(row.id), name: `cairn ${prRef.slice(prRef.indexOf("#"))}`, title: realSizePullRequestTitle(prRef),
    url: `https://github.com/trig-point/cairn/pull/${prRef.slice(prRef.indexOf("#") + 1)}`,
    merge: { repositoryRef: { connectionId: "github", externalId: "trig-point/cairn" }, state: "merged", deliveredRevision: "abc123" },
  })));
  return trackedWorkPageSchema.parse({
    ...installer, request: { directors: { scope: "all" }, project },
    rail: [webV1Rail, ...installer.rail.filter((entry) => entry.itemId === "installer")],
    selection: { kind: "project", detail: { ...detailOf(REAL_SIZE_PROJECT, members), pullRequests } },
  });
}
