import { randomBytes } from "node:crypto";
import { withSystemHome } from "@cairn/contract/config";
import { confirmConfigFileSurvives, readConfigFileSnapshot, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { removeHostFile, UnreadableHostFile } from "@cairn/contract/host-record";
import { resolveProgramRunPath } from "@cairn/contract/program-run";
import { resolveInstallLockPath } from "@cairn/contract/install-config";
import { createWindowsConfigWriteOperations, describeLockRefusal, protectInstallLock, tryTakeRunLock } from "@cairn/host-service";
import type { CLIPROXY_CURL_IMAGE } from "@cairn/host-service/cliproxy-management";
import { GatewayCheckBusy, removeThrowaway, refusal, type GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { gatewayMoveOwnership, removeOwnedContainer } from "./gateway-move-plan.ts";
import { withStays, type HelperJournal } from "./gateway-move-volume.ts";
import { createConfiguredGatewayDockerAdapter } from "./gateway-docker-endpoint.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command-limits.ts";

type ImageTrial = { imageId: string; wasPresent: boolean; loaded?: string[] };
type CheckRecord = { trial?: ImageTrial; engine: string; helper?: { name: string; owner: string }; image?: typeof CLIPROXY_CURL_IMAGE };
export const GATEWAY_CHECK_HELPERS = "gateway-check-helpers";
const writes = () => process.platform === "win32" ? createWindowsConfigWriteOperations() : undefined;

async function helperImage(): Promise<typeof CLIPROXY_CURL_IMAGE> {
  const { CLIPROXY_CURL_IMAGE } = await import("@cairn/host-service/cliproxy-management");
  return CLIPROXY_CURL_IMAGE;
}

async function readSaved(path: string): Promise<CheckRecord | undefined> {
  const { text, links } = await readConfigFileSnapshot(path, undefined, writes());
  if (text === undefined) return undefined;
  try {
    const saved = JSON.parse(text) as CheckRecord;
    if (links !== 1 || saved === null || typeof saved !== "object" || Array.isArray(saved) ||
      Object.keys(saved).some(key => key !== "engine" && key !== "helper" && key !== "image" && key !== "trial") ||
      typeof saved.engine !== "string" || saved.engine.length === 0 ||
      (saved.image !== undefined && saved.image !== await helperImage()) ||
      (saved.trial !== undefined && (saved.trial === null || typeof saved.trial !== "object" || saved.helper === undefined ||
        Object.keys(saved.trial).some(key => key !== "imageId" && key !== "wasPresent" && key !== "loaded") ||
        (saved.trial.loaded !== undefined && (!Array.isArray(saved.trial.loaded) || saved.trial.loaded.some(reference =>
          typeof reference !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]*$/u.test(reference)))) ||
        typeof saved.trial.imageId !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(saved.trial.imageId) || typeof saved.trial.wasPresent !== "boolean")) ||
      (saved.helper !== undefined && (typeof saved.helper.name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(saved.helper.name) ||
        typeof saved.helper.owner !== "string" || !/^[a-f0-9]{64}$/u.test(saved.helper.owner)))) throw new Error("Invalid check helper record.");
    return saved;
  } catch (error) { throw new UnreadableHostFile(path, new Error("Invalid check helper record.", { cause: error })); }
}

async function removeHelper(adapter: ModelGatewayDockerAdapter, helper: NonNullable<CheckRecord["helper"]>, trial = false): Promise<void> {
  const refusals: GatewayMoveRefusal[] = [];
  await removeOwnedContainer(adapter, helper.name, helper.owner, refusals, true, trial);
  if (refusals.length > 0) throw new Error(refusals.map(({ message }) => message).join(" "));
  if ((await gatewayMoveOwnership(adapter, "container", helper.name, helper.owner)).kind !== "missing") {
    throw new Error(`Could not confirm removal of container ${helper.name}.`);
  }
}
async function engineName(adapter: ModelGatewayDockerAdapter): Promise<string> {
  const result = await (adapter.runCleanup ?? adapter.run)(["info", "--format", "{{.ID}}"], "capture", AbortSignal.timeout(LOCAL_TOOL_HANG_CEILING_MS));
  if (result.exitCode !== 0 || result.stdout.trim() === "") {
    const reason = result.stderr?.trim() || (result.exitCode === 0 ? "Docker returned no engine ID." : `Docker exit code ${result.exitCode}.`);
    throw new Error(reason);
  }
  return result.stdout.trim();
}

async function removeSaved(path: string, adapter: ModelGatewayDockerAdapter, saved: CheckRecord, keepTrialImage = false): Promise<void> {
  const name = [saved.helper?.name, saved.image, saved.trial?.imageId].filter(Boolean).join(", ") || path;
  if (await engineName(adapter).catch((error: unknown) => { throw new Error(`Could not check ${name} in Docker: ${message(error)}`, { cause: error }); }) !== saved.engine) {
    throw new Error(`Could not check ${name}: the Docker engine changed. Switch back to the recorded Docker engine.`);
  }
  if (saved.helper !== undefined) await removeHelper(adapter, saved.helper, saved.trial !== undefined).catch((error: unknown) => {
    if (!(error instanceof Error) || saved.image === undefined) throw error;
    throw new Error(`${error.message} Image ${saved.image} is still recorded.`, { cause: error });
  });
  if (saved.trial !== undefined && saved.helper !== undefined) {
    await removeTrial(adapter, saved.helper, saved.trial, keepTrialImage);
  }
  if (saved.image !== undefined) {
    const refusals: GatewayMoveRefusal[] = [];
    await removeThrowaway(adapter, ["image", "rm", saved.image], `image ${saved.image}`, refusals);
    const problem = refusals[0]?.message ?? `Could not confirm removal of image ${saved.image}.`;
    const inspect = await (adapter.runCleanup ?? adapter.run)(["image", "inspect", saved.image], "capture", AbortSignal.timeout(LOCAL_TOOL_HANG_CEILING_MS))
      .catch((error: unknown) => { throw new Error(`${problem} ${message(error)}`, { cause: error }); });
    if (refusals.length > 0 || inspect.exitCode === 0 || !/\bno such image\b/iu.test(inspect.stderr ?? "")) {
      throw new Error(refusals.length > 0 || inspect.exitCode === 0 ? problem : `${problem} ${inspect.stderr?.trim() ?? ""}`.trimEnd());
    }
  }
  await removeHostFile(path);
  await confirmConfigFileSurvives(path, writes());
}

async function removeTrial(adapter: ModelGatewayDockerAdapter, { name, owner }: NonNullable<CheckRecord["helper"]>,
  trial: ImageTrial, keepImage: boolean): Promise<void> {
  const refusals: GatewayMoveRefusal[] = [];
  const volume = await gatewayMoveOwnership(adapter, "volume", name, owner);
  if (volume.kind === "unread") throw new Error(`Could not read trial volume ${name}.`);
  if (volume.kind === "ours") await removeThrowaway(adapter, ["volume", "rm", name], `volume ${name}`, refusals);
  if (refusals.length === 0 && !keepImage) {
    for (const reference of trial.loaded ?? (trial.wasPresent ? [] : [trial.imageId])) {
      await removeThrowaway(adapter, ["image", "rm", reference], `image ${reference}`, refusals);
    }
  }
  if (refusals.length > 0) throw withStays("Could not clear the image trial.", refusals);
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export async function removeGatewayCheckHelpers(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform, adapter?: ModelGatewayDockerAdapter): Promise<boolean> {
  const path = resolveProgramRunPath(GATEWAY_CHECK_HELPERS, environment);
  try {
    const saved = await readSaved(path);
    if (saved === undefined) return false;
    await removeSaved(path, adapter ?? createConfiguredGatewayDockerAdapter(platform, environment), saved);
    return true;
  } catch (error) {
    const recovery = error instanceof UnreadableHostFile
      ? `Verify that no check helpers remain before deleting ${path}, then run cairn role-move end again.`
      : `When the recorded Docker engine is reachable, run cairn role-move end again. If that engine is gone for good, delete ${path}.`;
    throw new Error(`${message(error)} ${recovery}`, { cause: error });
  }
}
export type CheckHelpers = HelperJournal & Readonly<{ saveTrial(name: string, trial: ImageTrial): Promise<void>; keepTrialImage(): void; savePull(): Promise<void>; removeContainer(): Promise<boolean> }>;

export async function withGatewayCheckHelpers<Result>(environment: NodeJS.ProcessEnv, adapter: ModelGatewayDockerAdapter,
  refusals: GatewayMoveRefusal[], work: (helpers: CheckHelpers) => Promise<Result>, cleanupImageId?: string): Promise<Result> {
  const lock = resolveInstallLockPath(withSystemHome(environment));
  const held = await tryTakeRunLock(lock, "checking gateway move");
  if (held.kind === "busy") throw new GatewayCheckBusy(`${held.holder?.command ?? "Another command"} is running.`);
  if (held.kind !== "held") throw new Error(describeLockRefusal(held));
  try {
    await protectInstallLock(lock);
    const path = resolveProgramRunPath(GATEWAY_CHECK_HELPERS, environment);
    const previous = await readSaved(path);
    if (previous !== undefined && (cleanupImageId === undefined || previous.trial !== undefined)) {
      if (cleanupImageId !== undefined && previous.trial?.imageId !== cleanupImageId) {
        throw Object.assign(new Error("The saved image trial does not match the requested cleanup."), { code: "GATEWAY_TRIAL_MISMATCH" });
      }
      await removeSaved(path, adapter, previous).catch((error: unknown) => { throw withStays(message(error), [], error); });
    }
    let saved: CheckRecord | undefined;
    const sourceId = randomBytes(32).toString("hex");
    const save = async (change: Omit<CheckRecord, "engine">) => {
      const record = { engine: saved?.engine ?? await engineName(adapter), ...saved, ...change };
      await writeConfigFileAtomically(path, JSON.stringify(record), { replaceExisting: true, flushFolder: true }, writes());
      saved = record;
    };
    let cleanupFailed = false, keepTrialImage = false;
    const removeContainer = async () => {
      if (saved?.helper === undefined) return true;
      try { await removeHelper(adapter, saved.helper); delete saved.helper; return true; }
      catch (error) {
        cleanupFailed = true;
        const detail = message(error);
        refusals.push(refusal("cleanup-failed", saved.image === undefined ? detail : `${detail} Image ${saved.image} is still recorded.`));
        return false;
      }
    };
    let result: Result;
    try {
      result = await work({
        sourceId, removeContainer,
        async save(name) {
          if (!await removeContainer()) throw new Error("The previous gateway check helper could not be removed.");
          await save({ helper: { name, owner: sourceId } });
        },
        saveTrial: (name, trial) => {
          if (saved?.helper?.name === name && saved.trial?.imageId === trial.imageId && trial.loaded !== undefined) saved.trial = trial;
          return save({ helper: { name, owner: sourceId }, trial });
        },
        keepTrialImage: () => { keepTrialImage = true; },
        savePull: async () => save({ image: await helperImage() }),
      });
    } catch (error) {
      await clean().catch((cleanup: unknown) => {
        throw withStays(message(error),
          [refusal("cleanup-failed", message(cleanup))], error);
      });
      throw error;
    }
    await clean().catch((error: unknown) => { throw withStays(message(error), [], error); });
    return result;

    async function clean(): Promise<void> {
      if (saved !== undefined && !cleanupFailed) await removeSaved(path, adapter, saved, keepTrialImage);
    }
  } finally { held.lock.release(); }
}
