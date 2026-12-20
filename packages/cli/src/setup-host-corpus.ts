import { bindInstallProgress, installWait } from "./install-progress.ts";
import { admissionClock } from "./admission-probe.ts";
import { preflightCorpusBootstrapInputs, preflightLegacyCorpus } from "./corpus-preflight.ts";
import { inspectCorpusInitialization, runCorpusCommand } from "./corpus-init.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupCheck, SetupStep } from "./setup-runner.ts";
import { preflightCorpusHome } from "@cairn/contract/corpus-home-policy";
import { LEGACY_CORPUS_CHANGED, recheckLegacyCorpus, type LegacySetup } from "./corpus-older-install.ts";
import type { CorpusInitContext } from "./corpus-context.ts";

export async function verifySetupLegacyCorpus(context: CorpusInitContext, legacySetup: LegacySetup): Promise<boolean> {
  const proof = await preflightLegacyCorpus(context, legacySetup);
  if (proof === undefined) return false;
  try {
    await preflightCorpusHome(context.environment, context.platform);
    const inputs = await preflightCorpusBootstrapInputs(context);
    if (inputs.nodeId !== proof.record.nodeId || inputs.root !== proof.root
      || inputs.configText !== proof.configText || inputs.publisherText !== proof.publisherText
      || inputs.config.connector?.corpusPublisher?.nodePath !== inputs.command.nodePath
      || inputs.config.connector.corpusPublisher.serverPath !== inputs.command.serverPath) throw new Error(LEGACY_CORPUS_CHANGED);
    const current = await recheckLegacyCorpus(context.environment, proof);
    if (current?.configText !== inputs.configText || current.publisherText !== inputs.publisherText) throw new Error(LEGACY_CORPUS_CHANGED);
    return true;
  } catch (error) { throw new Error(LEGACY_CORPUS_CHANGED, { cause: error }); }
}

export function setupHostCorpusSteps(print: (line: string) => void, legacySetup: LegacySetup = { expected: undefined }): SetupStep<SetupAnswers>[] {
  const progress = bindInstallProgress();
  return [{
    id: "corpus-init",
    applies: context => context.answers.role === "host",
    check: async (context, signal) => {
      try {
        if (await installWait({ progress, signal }, "checking installed corpus", admissionClock, () => verifySetupLegacyCorpus({ ...context, print }, legacySetup))) return { state: "done-and-ours" };
        const inputs = await installWait({ progress, signal }, "checking corpus setup", admissionClock, endLine => preflightCorpusBootstrapInputs({ ...context, print: line => { endLine(); print(line); } }));
        if (inputs.nodeId !== context.answers.nodeId) throw new Error("CORPUS_SETUP_IDENTITY_MISMATCH");
        return { state: await installWait({ progress, signal }, "checking corpus initialization", admissionClock, endLine => inspectCorpusInitialization({ ...context, print: line => { endLine(); print(line); } })) ? "done-and-ours" : "absent" };
      }
      catch (error) { return corpusSetupFailure(error); }
    },
    action: async (context, _handoffs, signal) => {
      signal.throwIfAborted();
      if (await verifySetupLegacyCorpus({ ...context, print }, legacySetup)) return;
      const inputs = await installWait({ progress, signal }, "checking corpus setup", admissionClock, endLine => preflightCorpusBootstrapInputs({ ...context, print: line => { endLine(); print(line); } }));
      if (inputs.nodeId !== context.answers.nodeId) throw new Error("CORPUS_SETUP_IDENTITY_MISMATCH");
      await recheckLegacyCorpus(context.environment, legacySetup.expected);
      if (await installWait({ progress, signal }, "initializing corpus", admissionClock, endLine => runCorpusCommand(["init"], { ...context, print: line => { endLine(); print(line); } }, true)) !== 0) throw new Error("Corpus initialization failed.");
      signal.throwIfAborted();
    },
  }];
}
function corpusSetupFailure(error: unknown): SetupCheck {
  const message = error instanceof Error ? error.message : "";
  if (message === LEGACY_CORPUS_CHANGED) return { state: "conflicting", reason: message };
  const conflicting = ["MISMATCH", "IDENTITY_CHANGED", "OWNERSHIP_CONFLICT", "UNSAFE"].some(part => message.includes(part));
  const code = /^CORPUS_[A-Z_]+(?=[:\s]|$)/u.exec(message)?.[0];
  // The refusal's own detail names the path that blocked it (CAI-3198).
  const detail = code === undefined ? "" : message.slice(code.length).replace(/^:\s*/u, "").replace(/\.$/u, "").trim();
  return { state: conflicting ? "conflicting" : "unknown", reason: code === undefined ? "Cannot verify the installed corpus."
    : `Cannot verify the installed corpus (${code})${detail === "" ? "" : `: ${detail}`}.` };
}
