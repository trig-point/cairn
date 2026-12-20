import type { ProgressContext } from "./install-progress.ts";
import type { AdmissionClock } from "./admission-probe.ts";
import type { ConfigWriteOperations } from "@cairn/contract/config-writer";
import type { GitRunner } from "./backup/git.ts";
import type { KnownHostsSource } from "./backup/github.ts";
import type { CorpusVisibilitySource } from "./corpus-remote.ts";
import type { CorpusPhase } from "./corpus-pending.ts";
import type { NodeVersionProbe } from "./node-version.ts";
import type { DirectoryProtection } from "./corpus-private-directories.ts";
import { receiptSite, type ReceiptSite } from "./install-receipt-writes.ts";

export type CorpusInitContext = ProgressContext & Readonly<{
  progressClock?: Pick<AdmissionClock, "now" | "schedule">;
  environment: NodeJS.ProcessEnv; platform: NodeJS.Platform; repositoryRoot: string;
  print: (line: string) => void;
  knownHosts?: KnownHostsSource; visibility?: CorpusVisibilitySource;
  git?: (knownHostsPath: string) => GitRunner;
  probeNodeVersion?: NodeVersionProbe;
  writeOperations?: ConfigWriteOperations;
  observe?: (phase: CorpusPhase | "advertisement" | "before-push" | "readback") => Promise<void>;
  move?: (source: string, destination: string) => Promise<void>;
  directoryProtection?: DirectoryProtection;
  wait?: (milliseconds: number) => Promise<void>;
}>;

/** Corpus init's own receipt run (CAI-3288); its writes outside the folders install recorded go in before they are made. */
export function corpusSite(context: CorpusInitContext): ReceiptSite {
  return receiptSite(context.environment, context.platform, "corpus-init");
}
