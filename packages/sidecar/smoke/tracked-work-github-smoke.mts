#!/usr/bin/env node
// Runs the Settings-backed merge reader across the real boundary: the vault the Settings page writes, and GitHub's
// GraphQL endpoint. With --fake it uses a fake vault and a transport that answers from recorded GitHub replies.
// Prints each outcome and the measured cost per call, never a credential. Exits non-zero if any check fails.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { GITHUB_FINE_GRAINED_TOKEN_PREFIX, resolveFleetStatePath } from "@cairn/contract/config";
import type { ExternalRef, RefreshResult } from "@cairn/contract/tracked-work";
import { readOwnerAccess } from "../src/github-access.ts";
import { githubAccessVault, type CredentialVault } from "../src/credential-vault.ts";
import { GitHubMergeReader, MERGE_READ_CAPS } from "../src/tracked-work-github.ts";
import { refKey } from "../src/tracked-work-state.ts";

const { values } = parseArgs({ options: {
  fake: { type: "boolean", default: false },
  "state-dir": { type: "string" },
  merged: { type: "string", default: "trig-point/cairn#2708" },
  revision: { type: "string", default: "cd4ec82337ab264c70102e0d6aab73f9ad0253c7" },
  open: { type: "string", default: "trig-point/cairn#2710" },
  denied: { type: "string", default: "acme/app#1" },
  // The Linear connection's poll interval, in seconds, from the Cairn config (refreshIntervalSeconds).
  "refresh-interval-seconds": { type: "string" },
} });
const refreshIntervalMs = Number(values["refresh-interval-seconds"]) * 1000;
if (!Number.isFinite(refreshIntervalMs) || refreshIntervalMs <= 0) throw new Error("--refresh-interval-seconds is required");

const ref = (externalId: string): ExternalRef => ({ connectionId: "github-smoke", externalId });
const captured: unknown = JSON.parse(readFileSync(new URL("../test/fixtures/tracked-work/github-captured.json", import.meta.url), "utf8"));
const failures: string[] = [];
const say = (check: string, detail: Record<string, unknown>): void => console.log(JSON.stringify({ check, ...detail }));
const expect = (check: string, held: boolean, detail: Record<string, unknown>): void => {
  say(check, { ...detail, ok: held });
  if (!held) failures.push(check);
};

function fakeVault(): CredentialVault {
  const token = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "Smoke".repeat(5);
  const row = { owner: "trig-point", expiresAt: null, status: "readable", generation: randomUUID(), token };
  return { label: "GitHub", read: () => Promise.resolve(JSON.stringify([row])), takeWriteLock: () => Promise.resolve(undefined), write: () => Promise.resolve() };
}

/** Answers every call with the recorded reply, whose first two aliases are PR 2708 merged and 2710 open. */
const fakeTransport: typeof fetch = () => Promise.resolve(Response.json(captured));

let calls = 0;
let tamper: ((body: { data: Record<string, { pullRequest: Record<string, unknown> | null }> }) => void) | undefined;
const transport: typeof fetch = async (input, init) => {
  calls++;
  const response = await (values.fake ? fakeTransport : fetch)(input, init);
  if (tamper === undefined) return response;
  const body = await response.json() as Parameters<NonNullable<typeof tamper>>[0];
  tamper(body);
  return Response.json(body);
};

const vault = values.fake ? fakeVault() : githubAccessVault(values["state-dir"] ?? dirname(resolveFleetStatePath(undefined)));
if (vault === undefined) throw new Error("No GitHub credential store on this machine");
const reader = new GitHubMergeReader({ access: (owner) => readOwnerAccess(vault, owner), fetchRequest: transport, refreshIntervalMs });
const signal = new AbortController().signal;
const summarize = (result: RefreshResult<"merge">) => result.outcome === "read" ? { outcome: "read", state: result.snapshot.state, repository: result.snapshot.repositoryRef.externalId,
  revision: result.snapshot.state === "merged" ? result.snapshot.deliveredRevision : null, changedAt: result.sourceChangedAt } : result.outcome === "failed" ? { outcome: "failed", reason: result.failure } : { outcome: "absent" };

const [mergedRef, openRef] = [ref(values.merged), ref(values.open)];
const repository = values.merged.slice(0, values.merged.indexOf("#"));
const both = (await reader.readMerges([mergedRef, openRef], signal)).reads;
const merged = both.get(refKey(mergedRef));
const open = both.get(refKey(openRef));
const mergedRead = merged?.result.outcome === "read" && merged.result.snapshot.state === "merged" ? merged.result.snapshot : null;
expect("merged PR is stored with its repository and delivered revision", merged?.terminal === true && mergedRead?.repositoryRef.externalId === repository
  && mergedRead.deliveredRevision === values.revision, { ref: values.merged, ...summarize(merged!.result) });
expect("open PR is stored as open", open?.result.outcome === "read" && open.result.snapshot.state === "open" && !open.terminal, { ref: values.open, ...summarize(open!.result) });

const before = calls;
const denied = (await reader.readMerges([ref(values.denied)], signal)).reads.get(refKey(ref(values.denied)));
expect("an owner with no access makes no GitHub call", denied?.result.outcome === "failed" && denied.result.failure === "no-access" && calls === before, { ref: values.denied, ...summarize(denied!.result), calls: calls - before });

tamper = (body) => { for (const entry of Object.values(body.data)) if (entry?.pullRequest != null) entry.pullRequest.mergeCommit = null; };
const ambiguous = (await reader.readMerges([mergedRef], signal)).reads.get(refKey(mergedRef));
tamper = undefined;
expect("a reply without the delivered revision is a failed read", ambiguous?.result.outcome === "failed" && ambiguous.result.failure === "no-delivered-revision", summarize(ambiguous!.result));

const batch = Array.from({ length: MERGE_READ_CAPS.aliasesPerCall }, (_, index) => ref(`${repository}#${index + 1}`));
const { sends } = await reader.readMerges(batch, signal);
expect(`measured cost of one call at ${MERGE_READ_CAPS.aliasesPerCall} aliases`, sends.length === 1 && sends[0]!.cost !== null, { sends });

if (failures.length > 0) {
  console.error(`Failed: ${failures.join("; ")}`);
  process.exit(1);
}
