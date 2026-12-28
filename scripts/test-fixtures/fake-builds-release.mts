// A stand-in for one repository on GitHub: its shared pre-release, tags and CI runs.
import { createHash } from "node:crypto";
import { GITHUB_WEB_ORIGIN } from "../../packages/contract/src/config-values.ts";
import { BUILD_PROOF_VERSION, buildProofName, type BuildProof } from "../../packages/contract/src/build-proof.ts";
import { buildFileNames, type GitHub, type ReleaseFile } from "../release-builds.mts";

export const BOT = "github-actions[bot]";
export const commit = (index: number) => index.toString(16).padStart(40, "0");
export const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const november = (day: number) => new Date(Date.UTC(2026, 10, day)).toISOString();
const release = { id: 9, draft: false, prerelease: true, upload_url: "https://localhost:8443/repos/owner/repo/releases/9/assets{?name,label}" };

export type Stored = ReleaseFile & { bytes: Buffer };
/** Answers as GitHub does for one repository. `intercept` can replace the answer to any request. */
export function fakeGitHub(options: { release?: boolean; tag?: boolean; tags?: [string, string][]; runs?: object[]; intercept?: (method: string, path: string) => Response | undefined } = {}) {
  const state = { release: options.release ?? true, files: [] as Stored[], calls: [] as string[], nextId: 1 };
  const add = (name: string, bytes: Buffer, change: Partial<Stored> = {}) => {
    const file: Stored = { id: state.nextId++, name, state: "uploaded", digest: `sha256:${digest(bytes)}`, created_at: "2026-12-01T00:00:00Z", uploader: { login: BOT }, bytes, ...change };
    state.files.push(file);
    return file;
  };
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const answer = (method: string, url: URL, body: unknown): Response => {
    const path = url.pathname.replace(/^\/repos\/owner\/repo\//u, ""), page = Number(url.searchParams.get("page") ?? 1);
    const paged = (list: unknown[]) => json(list.slice((page - 1) * 100, page * 100));
    if (path === "releases/tags/builds") return state.release ? json(release) : json({}, 404);
    if (path === "git/ref/tags/builds") return state.release || options.tag ? json({}) : json({}, 404);
    if (method === "POST" && path === "releases") { state.release = true; return json(release, 201); }
    // GitHub filters by event when asked, so the fake does too.
    const event = url.searchParams.get("event");
    if (path === "actions/workflows/ci.yml/runs") return json({ workflow_runs: (options.runs ?? []).filter(run => event === null || (run as { event?: string }).event === event) });
    if (path === "tags") return paged((options.tags ?? []).map(([name, sha]) => ({ name, commit: { sha } })));
    if (path === "releases/9/assets" && method === "GET") return paged(state.files);
    if (path === "releases/9/assets" && url.host === "localhost:8443") return json(add(url.searchParams.get("name")!, Buffer.from(body as Uint8Array)), 201);
    const id = Number(/^releases\/assets\/(\d+)$/u.exec(path)?.[1]);
    if (method === "DELETE" && id) {
      const index = state.files.findIndex(file => file.id === id);
      if (index < 0) return json({}, 404);
      state.files.splice(index, 1);
      return new Response(null, { status: 204 });
    }
    const file = state.files.find(entry => url.href === `${GITHUB_WEB_ORIGIN}/owner/repo/releases/download/builds/${entry.name}` && entry.state === "uploaded");
    return file ? new Response(new Uint8Array(file.bytes)) : json({}, 404);
  };
  const github: GitHub = { repository: "owner/repo", token: "token", wait: () => Promise.resolve(), request: (address, init) => {
    const url = new URL(address), method = init.method ?? "GET";
    state.calls.push(`${method} ${url.pathname.replace(/^\/(?:repos\/)?owner\/repo\//u, "")}${url.search}`);
    return Promise.resolve(options.intercept?.(method, `${url.pathname}${url.search}`) ?? answer(method, url, init.body));
  } };
  const uploads = () => state.calls.filter(call => call.startsWith("POST releases/9/assets")).map(call => call.split("name=")[1]);
  return { github, state, add, uploads };
}

/** A build's four files, published on that day of November. */
export const addBuild = (fake: ReturnType<typeof fakeGitHub>, index: number, day: number, change: Partial<Stored> = {}) =>
  buildFileNames(commit(index)).map(name => fake.add(name, Buffer.from(name), { created_at: november(day), ...change }));

export function proofOf(index: number, change: Partial<BuildProof> = {}): BuildProof {
  const [archive, , bootstrap] = buildFileNames(commit(index)).map(name => digest(Buffer.from(name)));
  return { schemaVersion: BUILD_PROOF_VERSION, commit: commit(index), commitCount: 7000 + index, archiveSha256: archive!, bootstrapSha256: bootstrap!,
    runs: { ci: { id: 1000 + index, attempt: 1 }, install: { id: 2000 + index, attempt: 1 }, startAndUpdate: { id: 3000 + index, attempt: 1 } },
    provenAt: "2026-12-01T08:00:00.000Z", needs: { node: "22.23.4", herdr: "0.9.5", connectorProtocolMin: 58, reviewHistorySchema: 5 }, ...change };
}

export const addProof = (fake: ReturnType<typeof fakeGitHub>, index: number, proof: unknown = proofOf(index), change: Partial<Stored> = {}) =>
  fake.add(buildProofName(commit(index)), Buffer.from(JSON.stringify(proof)), { created_at: "2026-12-01T08:00:00Z", ...change });
