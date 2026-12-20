// Runs in the browser page: a host serving the real-size Web V1 fixture as a sidecar with or without the slices capability.
import { encodeTrackedWorkSlice, encodeTrackedWorkSummary, TRACKED_WORK_SLICE_MAX_ROWS, type PageMember, type TrackedWorkPage } from "@cairn/contract/tracked-work-page";
import { realSizeWebV1Page } from "@cairn/contract/tracked-work-page/testing";

type Message = Readonly<{ type: string; requestId: string; request?: string }>;
type Detail = Extract<TrackedWorkPage["selection"], { kind: "project" }>["detail"];
type SliceRequest = Readonly<{ project: string; list: "completed" | "pull-requests"; revision: string; cursor?: string }>;
/** What the host does to the next slice read instead of answering it. */
export type SliceTrouble = "stale" | "oversize";
/** One reply the host sent, with its inner JSON and whole-frame sizes in UTF-8 bytes. */
export type ReplySize = Readonly<{ type: string; inner: number; frame: number }>;

const REVISIONS = { completed: "completed-revision-001", "pull-requests": "pull-request-revision1" } as const;
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const isCompleted = (member: PageMember) => member.category === "completed";

/** The page's selected project as the summary gives it: open members, and counts and revisions for the two lists. */
function summaryOf(page: TrackedWorkPage) {
  if (page.selection.kind !== "project") return page;
  const { members, pullRequests, keelNotes, ...rest } = page.selection.detail;
  const completed = (members ?? []).filter(isCompleted);
  const latest = completed.reduce<PageMember | null>((best, member) => (best === null || Date.parse(member.completedAt!) > Date.parse(best.completedAt!) ? member : best), null);
  const detail = {
    ...rest, members: members && members.filter((member) => !isCompleted(member)), notes: [], keelNotes: { notInKeel: keelNotes.notInKeel.length },
    completed: { count: completed.length, list: { rows: completed.length, revision: REVISIONS.completed }, latest: latest && { issueRef: latest.issueRef, identifier: latest.identifier, completedAt: latest.completedAt! } },
    pullRequests: { distinct: new Set(pullRequests.map((row) => row.prRef.externalId)).size, list: { rows: pullRequests.length, revision: REVISIONS["pull-requests"] } },
  };
  return { ...page, selection: { kind: "project", detail } };
}

/** One list's rows in order, the PR rows carrying their issue's identifier as a slice row does. */
function rowsOf(detail: Detail, list: SliceRequest["list"]): unknown[] {
  if (list === "completed") return (detail.members ?? []).filter(isCompleted);
  const identifiers = new Map((detail.members ?? []).map((member) => [member.issueRef.externalId, member.identifier]));
  return detail.pullRequests.map((row) => ({ ...row, identifier: identifiers.get(row.issueRef.externalId)!, task: null }));
}

/**
 * `paged` answers the summary and slices as a sidecar that acknowledges slices; otherwise only the full v1 page, as a
 * sidecar from before paging. `asked` lists each read in order, and `sizes` each reply's bytes.
 */
export function createRealSizeHost(paged: boolean) {
  const asked: string[] = [];
  const sizes: ReplySize[] = [];
  const troubles: SliceTrouble[] = [];
  const sized = <Reply extends Readonly<{ type: string }>>(reply: Reply, inner: string): Reply => {
    sizes.push({ type: reply.type, inner: bytes(inner), frame: bytes(JSON.stringify(reply)) });
    return reply;
  };
  function slice(message: Message) {
    const request = JSON.parse(message.request ?? "") as SliceRequest;
    asked.push(`${request.list} ${request.cursor ?? "first"}`);
    const trouble = troubles.shift();
    if (trouble === "oversize") return { type: "error", requestId: message.requestId, code: "reply-over-cap", message: "Tracked work row too large" };
    const page = realSizeWebV1Page(request.project);
    const offset = request.cursor === undefined ? 0 : Number(request.cursor.slice(3));
    const rows = page.selection.kind === "project" ? rowsOf(page.selection.detail, request.list) : [];
    const end = offset + TRACKED_WORK_SLICE_MAX_ROWS;
    const result = trouble === "stale" ? { kind: "stale" } : { kind: request.list, rows: rows.slice(offset, end), nextCursor: end < rows.length ? `t1_${end}` : null };
    const encoded = encodeTrackedWorkSlice({ request, readAt: page.readAt, result });
    if (!encoded.ok) throw new Error(encoded.detail);
    return sized({ type: "tracked-work.slice.snapshot", requestId: message.requestId, slice: encoded.value }, encoded.value);
  }
  function answer(message: Message): Readonly<{ type: string }> {
    if (message.type === "tracked-work.slice.get") return slice(message);
    const { project } = JSON.parse(message.request ?? "") as { project: string | null };
    asked.push(`${message.type === "tracked-work.summary.get" ? "summary" : "page"} ${project ?? "default"}`);
    const page = realSizeWebV1Page(project);
    if (!paged || message.type === "tracked-work.page.get") {
      const json = JSON.stringify(page);
      return sized({ type: "tracked-work.page.snapshot", requestId: message.requestId, page: json }, json);
    }
    const encoded = encodeTrackedWorkSummary(summaryOf(page));
    if (!encoded.ok) throw new Error(encoded.detail);
    return sized({ type: "tracked-work.summary.snapshot", requestId: message.requestId, summary: encoded.value }, encoded.value);
  }
  return { answer, asked, sizes, troubleNext: (trouble: SliceTrouble) => { troubles.push(trouble); } };
}

export type RealSizeHost = ReturnType<typeof createRealSizeHost>;
