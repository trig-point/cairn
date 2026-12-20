import { readSidecarRuntimeDigest } from "@cairn/contract/config";
import { serviceName } from "@cairn/host-service";
import type { AdmissionAttempt } from "./admission-record.ts";
import type { OwnedSidecar } from "./admission-service.ts";
import { digest } from "./host-install-record.ts";
import { planeConfigDigest } from "./plane-config-digest.ts";
import { launchedRelease, pathRulesFor } from "./release-paths.ts";
import type { InstallRecord } from "./install-shared-types.ts";

/**
 * The release the live sidecar runs: the one its real command line names, then the one the record says it started
 * from. A definition that names the release link is never resolved, because the link may already name the next release.
 */
export function liveSidecarRelease(service: OwnedSidecar, record: InstallRecord): string | undefined {
  // A Windows task's paths are Windows paths wherever this runs; a launchd job's are this host's own.
  const rules = pathRulesFor(service.target.kind === "windows-task" ? "win32" : process.platform);
  const rootOf = (entry: string | undefined) => entry === undefined ? undefined : rules.resolve(rules.dirname(entry), "../../..");
  const live = rootOf(service.runningProgramArguments?.[1]);
  const running = live === undefined ? undefined : launchedRelease(live, undefined, rules);
  const configured = rootOf(service.programArguments[1]);
  return running ?? (configured === undefined ? undefined : launchedRelease(configured, record.services[serviceName(service.target)]?.startedRelease, rules));
}

export function qualifyAdmissionRelease(service: OwnedSidecar, configText: string, record: InstallRecord): AdmissionAttempt["qualifiedRelease"] {
  const repositoryRoot = liveSidecarRelease(service, record);
  if (repositoryRoot === undefined) return undefined;
  try {
    const release = readSidecarRuntimeDigest(repositoryRoot);
    const expected = digest(JSON.stringify({ config: planeConfigDigest(configText), release }));
    if (record.services[serviceName(service.target)]?.appliedDigest === expected) return { repositoryRoot, digest: release };
  } catch { return undefined; }
  return undefined;
}

export function recordAdmissionApplication(record: InstallRecord, attempt: AdmissionAttempt, configText: string): InstallRecord {
  const qualified = attempt.qualifiedRelease;
  const target = attempt.service.target;
  if (qualified === undefined || target.kind !== "launchd" && target.kind !== "windows-task" || digest(configText) !== attempt.candidateDigest) return record;
  const name = serviceName(target);
  const saved = record.services[name];
  if (saved === undefined) return record;
  try {
    if (readSidecarRuntimeDigest(qualified.repositoryRoot) !== qualified.digest) return record;
  } catch { return record; }
  const appliedDigest = digest(JSON.stringify({ config: planeConfigDigest(configText), release: qualified.digest }));
  return { ...record, services: { ...record.services, [name]: { ...saved, appliedDigest } } };
}
