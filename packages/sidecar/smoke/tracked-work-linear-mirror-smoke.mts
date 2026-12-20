#!/usr/bin/env node
// Read-only crossing of the Linear mirror seam: the status catalog, one project read and the filtered update lookup.
// Usage: node packages/sidecar/smoke/tracked-work-linear-mirror-smoke.mts --token-path <key file> --project <project slug or ID>
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { LinearDriver } from "../src/tracked-work-linear.ts";
import { keyFileSource } from "../src/tracked-work-linear-connections.ts";
import { LinearQuota } from "../src/tracked-work-linear-quota.ts";

const { values } = parseArgs({ options: { "token-path": { type: "string" }, project: { type: "string" } }, strict: true });
const tokenPath = values["token-path"];
const project = values.project;
if (tokenPath === undefined || project === undefined) {
  console.error("Usage: tracked-work-linear-mirror-smoke.mts --token-path <key file> --project <project slug or ID>");
  process.exit(2);
}

/** Linear's error codes the mirror reads; any other code prints as `other`, so no message text or path leaves the run. */
const KNOWN_CODES: ReadonlySet<string> = new Set(["INPUT_ERROR", "INVALID_INPUT", "RATELIMITED", "FORBIDDEN", "AUTHENTICATION_ERROR", "GRAPHQL_VALIDATION_FAILED", "INTERNAL_SERVER_ERROR"]);

function errorCodes(body: unknown): string[] {
  const errors = typeof body === "object" && body !== null && "errors" in body && Array.isArray(body.errors) ? body.errors as unknown[] : [];
  return errors.map((error) => {
    const extensions = typeof error === "object" && error !== null && "extensions" in error ? error.extensions : undefined;
    const code = typeof extensions === "object" && extensions !== null && "code" in extensions ? extensions.code : undefined;
    return typeof code === "string" && KNOWN_CODES.has(code) ? code : "other";
  });
}

const exchanges: object[] = [];
// Every request is logged with its cost and error codes only, and a mutation is refused before it leaves the host.
const fetchRequest = async (url: string, init: RequestInit): Promise<Response> => {
  const { query } = JSON.parse(typeof init.body === "string" ? init.body : "{}") as { query: string };
  const operation = /(?:query|mutation) (\w+)/u.exec(query)?.[0] ?? "unnamed";
  if (/^\s*mutation\b/u.test(query)) throw new Error(`smoke refuses to send ${operation}`);
  const response = await fetch(url, init);
  const body: unknown = await response.clone().json().catch(() => null);
  exchanges.push({ operation, status: response.status, complexity: response.headers.get("x-complexity"), codes: errorCodes(body) });
  return response;
};

const driver = new LinearDriver({
  connectionId: "smoke",
  connection: { reviewStates: {}, pullRequestConnectionId: "smoke", refreshIntervalSeconds: 3600, mirror: { projects: [project], statuses: {} } },
  keySource: keyFileSource(tokenPath),
  quota: new LinearQuota(() => new Date()),
  fetchRequest,
});
const mirror = driver.mirror!;
const signal = AbortSignal.timeout(120_000);
const results = {
  catalog: await mirror.readStatuses(signal),
  project: await mirror.readProject(project, signal),
  lookupOfUnusedId: await mirror.findUpdate(randomUUID(), signal),
  missingProject: await mirror.readProject(randomUUID(), signal),
};
const output = JSON.stringify({ results, exchanges }, null, 2);
const key = await keyFileSource(tokenPath)();
const keyForms = key.kind === "key" ? [key.key, Buffer.from(key.key).toString("base64"), encodeURIComponent(key.key)] : [];
if (keyForms.some((form) => output.includes(form))) {
  console.error("smoke output held the key, so nothing was printed");
  process.exit(1);
}
console.log(output);
const confirmed = results.catalog.kind === "read" && results.project.kind === "read" && results.lookupOfUnusedId.kind === "absent"
  && results.missingProject.kind === "failed" && results.missingProject.reason === "project-missing";
process.exit(confirmed ? 0 : 1);
