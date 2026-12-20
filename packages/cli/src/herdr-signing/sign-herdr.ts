import { SetupCancelled } from "../setup-types.ts";
import { lstat } from "node:fs/promises";
import { writeSync } from "node:fs";
import { admissionClock, type AdmissionClock } from "../admission-probe.ts";
import { installWait, type ProgressContext } from "../install-progress.ts";
import { constants, userInfo } from "node:os";
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { resolveHerdrSigningStateDirectory } from "@cairn/contract/config";
import { HERDR_SIGNING_IDENTITY_NAME, HERDR_SIGNING_SECURITY_PROGRAM } from "@cairn/contract/config";
import { PRODUCTION_SIGNING_ADMISSION, missingCreationProofs, type SigningAdmission } from "./admission.ts";
import { createLoginIdentity, type KeyRecordReader } from "./create-identity.ts";
import { authorizeIdentity, createIdentityQueries, discoverSigningIdentities, parseMatchingIdentities, readIdentityKeyRecord, validateIdentityCertificate, type IdentityQueries, type SigningIdentity } from "./discovery.ts";
import { readLoginKeychainPath } from "./login-keychain.ts";
import { createMacToolRunner, preflightLoginKeychain, readKeychainStatus, type ToolRunner } from "./mac-tools.ts";
import { discardPending } from "./discard.ts";
import { readHiddenPassword } from "./password.ts";
import { formatSigningRefusal, RESTART_NOTICE, SigningInterrupted, SigningRefusal, UPGRADE_NOTICE } from "./refusal.ts";
import { certificateRequirement, checkSignature, inspectSignature, signCopy } from "./signature.ts";
import { acquireSigningLock, pendingPath, signingState, type SigningState } from "./state.ts";
import { refuseRecordedSwap, resolveSigningTarget, swapSignedCopy, type SigningFiles } from "./swap.ts";

export const SIGN_HERDR_USAGE = "  cairn sign-herdr --herdr <absolute service path> (after a completed upgrade; never restarts herdr)\n  cairn sign-herdr --discard-pending";
export type SigningOutcome = Readonly<{ status: "signed" | "already-signed"; target: string; identity: SigningIdentity; origin: "created-login" | "adopted-existing"; rollback?: string; warning?: string }>;
export interface SignHerdrOptions extends ProgressContext {
  readonly clock?: Pick<AdmissionClock, "now" | "schedule">;
  readonly herdrProgram: string;
  readonly platform?: NodeJS.Platform;
  readonly account?: Readonly<{ uid: number; effectiveUid: number; home: string }>;
  readonly stateDirectory?: string;
  readonly run?: ToolRunner;
  readonly admission?: SigningAdmission;
  readonly queries?: IdentityQueries;
  readonly keyRecord?: KeyRecordReader;
  readonly password?: () => Promise<Buffer>;
  readonly stage?: (phase: string) => void;
  readonly files?: SigningFiles;
  readonly now?: () => number;
}
interface SigningContext {
  readonly options: SignHerdrOptions;
  readonly run: ToolRunner;
  readonly queries: IdentityQueries;
  readonly admission: SigningAdmission;
  readonly state: SigningState;
}

async function requireOwnerUsable(context: SigningContext, identity: SigningIdentity): Promise<void> {
  const status = await readKeychainStatus(context.run, identity.keychain);
  if (!status.unlocked) throw new SigningRefusal("identity-keychain-locked", identity.keychain);
  if (!status.readable) throw new SigningRefusal("identity-keychain-unusable", identity.keychain);
  await authorizeIdentity(identity, context.queries, context.admission);
  await validateIdentityCertificate(identity, context.queries, (context.options.now ?? Date.now)());
}

async function createDiscoveredIdentity(context: SigningContext, keychains: readonly string[], target: string): Promise<SigningIdentity> {
  const missing = missingCreationProofs(context.admission);
  if (missing.length > 0) throw new SigningRefusal("identity-creation-not-admitted", missing.join("; "));
  const login = await installWait(context.options, "checking signing identity", context.options.clock ?? admissionClock, async () => {
    const partial = await context.queries.partial(keychains);
    if (partial === "incomplete") throw new SigningRefusal("identity-fragment", "public certificate/key fragment");
    if (partial !== "empty") throw new SigningRefusal("identity-creation-not-admitted", "U3 public-only partial-state mechanism unavailable");
    const login = await readLoginKeychainPath(context.run);
    if (!keychains.includes(login)) throw new SigningRefusal("login-keychain-unusable", "login missing/off search list");
    try { if (!(await lstat(login)).isFile()) throw new Error("not a file"); }
    catch { throw new SigningRefusal("login-keychain-unusable", login); }
    await preflightLoginKeychain(context.run, login);
    return login;
  });
  return createLoginIdentity({
    run: context.run, admission: context.admission, login,
    stateDirectory: context.state.directory, marker: context.state.creationMarker, target,
    password: () => signingPassword(context.options),
    announce: line => context.options.print?.(line),
    stage: phase => context.options.stage?.(phase),
    machineWork: operation => installWait(context.options, "creating signing identity", context.options.clock ?? admissionClock, operation),
    keyRecord: context.options.keyRecord ?? ((identity) => readIdentityKeyRecord(context.run, identity, selected => context.queries.certificate(selected))),
    verifyAccess: identity => requireOwnerUsable(context, identity),
    readBack: async (identity) => {
      await preflightLoginKeychain(context.run, login);
      const listed = await context.run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["find-identity", "-p", "codesigning", login] });
      if (listed.code !== 0) throw new SigningRefusal("identity-import-failed", `identity read-back exited ${listed.code}`);
      const matches = parseMatchingIdentities(listed.stdout, login);
      if (matches.length !== 1 || matches[0]?.hash !== identity.hash) throw new SigningRefusal("identity-import-failed", "independent identity read-back disagrees");
      await validateIdentityCertificate(identity, context.queries, (context.options.now ?? Date.now)());
    },
  });
}

async function signingPassword(options: SignHerdrOptions): Promise<Buffer> {
  const signal = options.signal;
  options.stage?.("password prompt");
  try {
    return await (options.password?.() ?? readHiddenPassword(undefined, undefined, undefined, signal === undefined ? {} : { signal }));
  } catch (error) {
    const reason: unknown = signal?.reason;
    if (reason instanceof SigningInterrupted) throw new SigningRefusal("signing-interrupted", `password prompt: ${reason.signal}`);
    throw error;
  }
}

async function refusePendingSigning(state: SigningState, uid: number, files?: SigningFiles): Promise<void> {
  await refuseRecordedSwap(state.swapMarker, uid, files);
  if (await pendingPath(state.creationMarker)) throw new SigningRefusal("signing-pending", state.creationMarker, undefined, false, "This invocation made no changes to the binary or keychains.");
}

async function performSigning(context: SigningContext, uid: number): Promise<SigningOutcome> {
  const { snapshot, before, discovery } = await installWait(context.options, "checking herdr signing", context.options.clock ?? admissionClock, async () => {
    await refusePendingSigning(context.state, uid, context.options.files);
    const snapshot = await resolveSigningTarget(context.options.herdrProgram, uid, context.options.files);
    // A locked login must refuse before signature inspection or identity enumeration.
    const login = await readLoginKeychainPath(context.run);
    try { if (!(await lstat(login)).isFile()) throw new Error("not a file"); }
    catch { throw new SigningRefusal("login-keychain-unusable", login); }
    await preflightLoginKeychain(context.run, login);
    const before = await inspectSignature(context.run, snapshot.path, context.admission);
    const discovery = await discoverSigningIdentities(context.run, context.admission);
    return { snapshot, before, discovery };
  });
  const existing = discovery.identities[0];
  const identity = existing ?? await createDiscoveredIdentity(context, discovery.keychains, snapshot.path);
  context.options.stage?.("signing herdr");
  return installWait(context.options, "signing herdr", context.options.clock ?? admissionClock, async endLine => {
    try {
      await requireOwnerUsable(context, identity);
      const origin: SigningOutcome["origin"] = existing === undefined ? "created-login" : "adopted-existing";
      const warning = discovery.unresolved.length > 0 ? `A duplicate identity may be hidden in unenumerated keychains: ${discovery.unresolved.join("; ")}. A later unlocked run can refuse identity-ambiguous.` : undefined;
      const outcome = { target: snapshot.path, identity, origin, ...(warning === undefined ? {} : { warning }) };
      if (!before.unsigned && await checkSignature(context.run, snapshot.path, identity)) return { status: "already-signed", ...outcome };
      const rollback = await swapSignedCopy({
        snapshot, marker: context.state.swapMarker, uid,
        ...(context.options.files === undefined ? {} : { files: context.options.files }),
        signal: context.options.signal,
        sign: async (copy) => {
          await requireOwnerUsable(context, identity);
          endLine();
          context.options.print?.("macOS may ask you to allow codesign to use the Herdr signing key.");
          await signCopy(context.run, copy, identity, before, context.admission);
        },
      });
      return { status: "signed", ...outcome, rollback };
    } catch (error) {
      if (error instanceof SigningInterrupted) throw new SigningRefusal("signing-interrupted", `signing herdr: ${error.signal}`, existing === undefined ? identity : undefined);
      if (existing !== undefined) throw error;
      // Completed creation remains a keychain change even if signing later refuses.
      const refusal = error instanceof SigningRefusal ? error : new SigningRefusal("signing-failed", `target=${snapshot.path}; inspect pending markers=${context.state.creationMarker},${context.state.swapMarker}`);
      throw new SigningRefusal(refusal.code, refusal.detail, identity, refusal.signedFileInstalled, refusal.changes);
    }
  });
}

/** Signs the resolved service binary only through admitted keychain and tool ports. */
export async function signHerdr(options: SignHerdrOptions): Promise<SigningOutcome> {
  if ((options.platform ?? process.platform) !== "darwin") throw new SigningRefusal("unsupported-platform");
  if (!isAbsolute(options.herdrProgram) || options.herdrProgram.includes("\0")) throw new SigningRefusal("herdr-path-required");
  const account = signingAccount(options.account);
  const state = signingState(options.stateDirectory ?? resolveHerdrSigningStateDirectory(account.home));
  const run = abortableToolRunner(options.run ?? createMacToolRunner(), options.signal);
  const release = await acquireSigningLock(state, options.herdrProgram, account.uid, {
    beforeReclaim: () => refusePendingSigning(state, account.uid, options.files),
  });
  let result: SigningOutcome | undefined;
  let failure: unknown;
  try {
    result = await performSigning({ options, state, run, admission: options.admission ?? PRODUCTION_SIGNING_ADMISSION, queries: options.queries ?? createIdentityQueries(run) }, account.uid);
  } catch (error) { failure = error; }
  if (failure === undefined) options.stage?.("lock release");
  try { await release(); }
  catch { throw lockCleanupFailure(state, options.herdrProgram, result, failure); }
  if (failure instanceof SetupCancelled) throw new SigningRefusal("signing-interrupted", "password prompt: SIGINT");
  if (failure instanceof SigningInterrupted || failure instanceof SigningRefusal) throw failure;
  if (failure !== undefined || result === undefined) throw new SigningRefusal("signing-failed", `target=${options.herdrProgram}; inspect pending markers=${state.creationMarker},${state.swapMarker}`);
  return result;
}

function signingAccount(account = { uid: userInfo().uid, effectiveUid: process.geteuid?.() ?? -1, home: userInfo().homedir }) {
  if (account.uid <= 0 || account.effectiveUid !== account.uid) throw new SigningRefusal("signing-account-unusable");
  return account;
}

function abortableToolRunner(run: ToolRunner, signal: AbortSignal | undefined): ToolRunner {
  if (signal === undefined) return run;
  return async request => {
    signal.throwIfAborted();
    return run({ ...request, signal }).finally(() => signal.throwIfAborted());
  };
}

function lockCleanupFailure(state: SigningState, target: string, result: SigningOutcome | undefined, failure: unknown): SigningRefusal {
  const refusal = failure instanceof SigningRefusal ? failure : undefined;
  const identity = result?.origin === "created-login" ? result.identity : refusal?.createdIdentity;
  const signed = result !== undefined || refusal?.signedFileInstalled === true;
  const status = signed ? "signed file installed" : "inspect pending state; signing result may be partial";
  const rollback = result?.rollback === undefined ? "" : `; rollback=${result.rollback}`;
  const earlier = refusal === undefined ? "" : `; prior failure=${refusal.message}`;
  return new SigningRefusal("signed-cleanup-failed", `${status}; target=${result?.target ?? target}${rollback}; lock=${state.lock}${earlier}`, identity, signed, refusal?.changes, refusal?.pendingCreation);
}

export function describeSigningOutcome(outcome: SigningOutcome): string {
  return [UPGRADE_NOTICE, `${outcome.status} ${outcome.target}`, `${outcome.origin} name=${HERDR_SIGNING_IDENTITY_NAME} SHA-1=${outcome.identity.hash} keychain=${outcome.identity.keychain}`, `evaluated/designated requirement: ${certificateRequirement(outcome.identity.hash)}`, ...(outcome.rollback === undefined ? [] : [`rollback=${outcome.rollback}`]), ...(outcome.warning === undefined ? [] : [outcome.warning]), "First signing or certificate renewal may need fresh Screen Recording approval. Matching requirements do not prove grant continuity or a server restart.", RESTART_NOTICE].join("\n");
}

export async function runSignHerdrCommand(argumentsList: readonly string[], print: (line: string) => void, sign: typeof signHerdr = signHerdr,
  progress: ProgressContext & Pick<SignHerdrOptions, "clock"> = {}, discard = discardCurrentAccount): Promise<number> {
  const abort = new AbortController();
  const signal = progress.signal === undefined ? abort.signal : AbortSignal.any([progress.signal, abort.signal]);
  const signals = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map(name => [name, () => abort.abort(new SigningInterrupted(name))] as const);
  let phase = "checking herdr signing";
  const unexpectedExit = (code: number) => {
    if (code === 0) process.exitCode = 1;
    const cause = code === 0 ? "process exited without a result" : `exit status ${code}`;
    try { writeSync(2, `signing-interrupted: ${cause} during ${phase}. Check pending state.\n`); } catch { /* Terminal may be gone. */ }
  };
  try {
    const path = signingPath(argumentsList);
    for (const [name, stop] of signals) process.on(name, stop);
    process.on("exit", unexpectedExit);
    if (path === undefined) {
      phase = "discarding pending signing";
      await installWait({ ...progress, signal }, phase, progress.clock ?? admissionClock, endLine =>
        discard(line => { endLine(); print(line); }, signal));
    } else {
      print(describeSigningOutcome(await sign({ ...progress, signal, print, herdrProgram: path, stage: label => { phase = label; } })));
    }
    const interruption: unknown = signal.reason;
    if (!(interruption instanceof SigningInterrupted)) return 0;
    print(`signing-interrupted completion: ${interruption.signal}. The reported result is committed.`);
    return 128 + constants.signals[interruption.signal];
  } catch (error) {
    return reportCommandFailure(print, error, signal.reason as unknown, phase);
  } finally {
    for (const [name, stop] of signals) process.off(name, stop);
    process.off("exit", unexpectedExit);
  }
}

export async function discardCurrentAccount(print: (line: string) => void, signal: AbortSignal,
  host: Pick<SignHerdrOptions, "platform" | "account"> = {}): Promise<void> {
  if ((host.platform ?? process.platform) !== "darwin") throw new SigningRefusal("unsupported-platform");
  const account = signingAccount(host.account);
  const state = signingState(resolveHerdrSigningStateDirectory(account.home));
  await discardPending(state, abortableToolRunner(createMacToolRunner(), signal), account.uid, print, signal);
}

function signingPath(argumentsList: readonly string[]): string | undefined {
  try {
    const { values } = parseArgs({ args: [...argumentsList], strict: true, allowPositionals: false, options: { herdr: { type: "string" }, "discard-pending": { type: "boolean" } } });
    if (values["discard-pending"] && values.herdr === undefined) return undefined;
    if (!values["discard-pending"] && values.herdr !== undefined) return values.herdr;
  } catch { throw new SigningRefusal("herdr-path-required", "invalid arguments"); }
  throw new SigningRefusal("herdr-path-required");
}

function reportCommandFailure(print: (line: string) => void, error: unknown, signal: unknown, phase: string): number {
  const prior = error instanceof SigningRefusal ? error : undefined;
  const interruption = signal instanceof SigningInterrupted ? signal : error instanceof SigningInterrupted ? error : undefined;
  const refusal = interruption === undefined
    ? prior ?? new SigningRefusal("signing-failed", "unexpected signer failure", undefined, false, "Check for pending state and review any reported changes.")
    : new SigningRefusal("signing-interrupted", interruptedDetail(prior, interruption, phase), prior?.createdIdentity, prior?.signedFileInstalled, prior?.changes, prior?.pendingCreation);
  try { print(formatSigningRefusal(refusal)); }
  catch { try { writeSync(2, `${refusal.code}\n`); } catch { /* The output streams may both be closed. */ } }
  if (interruption !== undefined) return 128 + constants.signals[interruption.signal];
  if (refusal.code === "signing-interrupted") return 130;
  return refusal.code === "herdr-path-required" ? 2 : 1;
}

function interruptedDetail(prior: SigningRefusal | undefined, interruption: SigningInterrupted, phase: string): string {
  if (prior === undefined) return `${phase}: ${interruption.signal}`;
  if (prior.code === "signed-cleanup-failed") return `${phase}: ${interruption.signal}; ${prior.message}`;
  return prior.detail.includes(interruption.signal) ? prior.detail : `${interruption.signal}; ${prior.detail}`;
}
