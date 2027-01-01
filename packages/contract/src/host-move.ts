import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import { MODEL_BALANCER_IDS, type ConfigEnvironment } from "./config.ts";
import { MODEL_GATEWAY_VOLUME_NAMES } from "./fleet/gateway-keys.ts";
import { writeConfigFileAtomically, type ConfigWriteOperations } from "./config-writer.ts";
import { machineRoleSchema, recordNumberSchema } from "./fleet/role-number.ts";
import { customCodexImageIdSchema, movePlanSchema, type MovePlan } from "./host-move-view.ts";
import { hostRecordEntrySchema, type HostRecordEntry, keyFingerprintSchema, readHostFile, readRunningMove, removeHostFile, resolveHostRecordPaths } from "./host-record.ts";
import { PROGRAM_RUN_SEEN_EVERY_MILLISECONDS, PROGRAM_RUN_SILENT_AFTER_MILLISECONDS, readProgramRun, resolveProgramRunPath, ROLE_MOVE_RUN } from "./program-run.ts";

/** The move program keeps the plan here from preparation on, and uses `seenAt` to show it is still waiting for the yes. */
export const HOST_MOVE_FILE_NAME = "host-move.json";
/** The sidecar saves the operator's yes here, and the move program picks it up. Only that program writes the record. */
export const HOST_MOVE_YES_FILE_NAME = "host-move-yes.json";
export const HOST_MOVE_VIEW_FILE_NAME = "host-move-view.json";
export const MOVE_PLAN_VALID_MILLISECONDS = 10 * 60_000;
export const MOVE_PROGRAM_SEEN_EVERY_MILLISECONDS = PROGRAM_RUN_SEEN_EVERY_MILLISECONDS;
/** Three missed writes: the program no longer waits, so a yes would start nothing. */
export const MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS = PROGRAM_RUN_SILENT_AFTER_MILLISECONDS;

const digestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const hostMoveSchema = z.strictObject({
  version: z.literal(1), plan: movePlanSchema, seenAt: z.iso.datetime(),
  /** The program's own last check failed after a yes. It comes with a new plan, whose new `madeAt` keeps the old yes from matching. */
  lastRefusal: z.string().min(1).optional(),
  /** The program is at work but can't check the plan, so it takes no yes. Gone once a check works. */
  checkFailed: z.strictObject({ reason: z.string().min(1), at: z.iso.datetime() }).optional(),
});
/** `digest` names the plan that was on the screen; `by` and `how` go into the record's entry. */
const moveYesSchema = z.strictObject({ version: z.literal(1), digest: digestSchema, by: z.string().min(1), how: z.enum(["button", "terminal"]), at: z.iso.datetime() });
const moveViewFileSchema = z.strictObject({ version: z.literal(1), plan: movePlanSchema, at: z.iso.datetime(),
  runId: z.string().min(1), accepted: z.literal(true).optional(), imageReceiverKey: keyFingerprintSchema.optional() });

export const preOpenImageTransferSchema = z.strictObject({
  role: z.literal("gateways"), number: recordNumberSchema, outcome: z.literal("pre-open"),
  receiverKey: keyFingerprintSchema, planDigest: digestSchema, imageId: customCodexImageIdSchema,
});
export type PreOpenImageTransfer = z.infer<typeof preOpenImageTransferSchema>;
export const PRE_OPEN_IMAGE_PIPE_PREFIX = "image:";
export const preOpenImagePipeKey = ({ planDigest, receiverKey }: Pick<PreOpenImageTransfer, "planDigest" | "receiverKey">): string =>
  `${PRE_OPEN_IMAGE_PIPE_PREFIX}${planDigest}:${receiverKey}`;
export const preOpenImageItem = (image: PreOpenImageTransfer): string => `codex-lb-image-${image.imageId.slice("sha256:".length)}`;
export type HostMove = Omit<z.infer<typeof hostMoveSchema>, "version">;
export type MoveYes = Omit<z.infer<typeof moveYesSchema>, "version">;
export type SavedMoveView = Omit<z.infer<typeof moveViewFileSchema>, "version">;

const pathOf = (name: string, environment: ConfigEnvironment) => join(dirname(resolveHostRecordPaths(environment).recordPath), name);

async function save<Value extends object>(name: string, schema: z.ZodType, value: Value, environment: ConfigEnvironment,
  durable?: Readonly<{ flushFolder: true; operations?: ConfigWriteOperations }>): Promise<void> {
  const text = `${JSON.stringify(schema.parse({ version: 1, ...value }), null, 2)}\n`;
  await writeConfigFileAtomically(pathOf(name, environment), text, { replaceExisting: true, ...(durable && { flushFolder: true }) }, durable?.operations);
}

export const writeHostMove = (move: HostMove, environment: ConfigEnvironment = process.env,
  durable?: Readonly<{ flushFolder: true; operations?: ConfigWriteOperations }>): Promise<void> =>
  save(HOST_MOVE_FILE_NAME, hostMoveSchema, move, environment, durable);
export const readHostMove = (environment: ConfigEnvironment = process.env): Promise<HostMove | undefined> =>
  readHostFile(pathOf(HOST_MOVE_FILE_NAME, environment), hostMoveSchema);
export const saveMoveYes = (yes: MoveYes, environment: ConfigEnvironment = process.env): Promise<void> =>
  save(HOST_MOVE_YES_FILE_NAME, moveYesSchema, yes, environment);
export const readMoveYes = (environment: ConfigEnvironment = process.env): Promise<MoveYes | undefined> =>
  readHostFile(pathOf(HOST_MOVE_YES_FILE_NAME, environment), moveYesSchema);
export const saveMoveView = (view: SavedMoveView, environment: ConfigEnvironment = process.env): Promise<void> =>
  save(HOST_MOVE_VIEW_FILE_NAME, moveViewFileSchema, view, environment, { flushFolder: true });
export const readSavedMoveView = (environment: ConfigEnvironment = process.env): Promise<SavedMoveView | undefined> =>
  readHostFile(pathOf(HOST_MOVE_VIEW_FILE_NAME, environment), moveViewFileSchema);

export const removeHostMove = (environment: ConfigEnvironment = process.env): Promise<boolean> => removeHostFile(pathOf(HOST_MOVE_FILE_NAME, environment));
export const removeMoveYes = (environment: ConfigEnvironment = process.env): Promise<boolean> => removeHostFile(pathOf(HOST_MOVE_YES_FILE_NAME, environment));
export const removeMoveView = (environment: ConfigEnvironment = process.env): Promise<boolean> => removeHostFile(pathOf(HOST_MOVE_VIEW_FILE_NAME, environment));

/** What a yes is bound to. Busy and unsaved files change every few seconds on a full fleet, so with them no yes would ever count. */
export function movePlanDigest(plan: MovePlan): string {
  // Parsed first: the program and the sidecar must get the same digest whatever order the fields or agents came in.
  const parsed = movePlanSchema.parse(plan);
  const bound = { ...parsed, agents: parsed.agents.map(({ name, machine, kind, ends }) => JSON.stringify([machine, name, kind, ends])).sort() };
  return createHash("sha256").update(JSON.stringify(bound)).digest("hex");
}

/** Where a machine of a move asks the host for the program's question, with its machine credential alone. */
export const MOVE_RECORD_PATH = "/connector/move/v1/record";
export const MOVE_ANSWER_WITHIN_MILLISECONDS = 90_000;
/** Where the two machines of an open move meet on the host, each with its machine credential and the receiver's key. */
export const MOVE_PIPE_PATH = "/connector/move/v1/pipe";
/** The largest message the pipe takes; a larger one ends it. */
export const MOVE_PIPE_MESSAGE_BYTES = 64 * 1024;
/** Carries the receiver's key. The tunnel writes addresses into its log, so the key stays out of the address. */
export const MOVE_PIPE_KEY_HEADER = "x-cairn-move-key";

export const MOVE_SEAL_KEY_BYTES = 32;
export const MOVE_SEAL_CHUNK_BYTES = 1024 ** 2;
export const MOVE_SEAL_TAG_BYTES = 16;
export const MOVE_SEAL_CHUNK_HEADER_BYTES = 5;
export const MOVE_SEAL_FRAME_BYTES = MOVE_SEAL_CHUNK_BYTES + MOVE_SEAL_CHUNK_HEADER_BYTES + MOVE_SEAL_TAG_BYTES;
export const MOVE_SEAL_CHECKPOINT_BYTES = 8 + MOVE_SEAL_KEY_BYTES;
export const MOVE_SEAL_VERSION = "cairn-move-seal-v1";

const gatewayStepNames = ["prepare-source", "prepare-destination", "hold-source", "release-source", "remove-source",
  "pack", "unpack", "send-image", "try-image", "write-role-files", "restart", "start", "check"] as const;
const gatewayStepPhaseSchema = z.enum(["pre-open", "open", "started", "done", "went-back"]);
const prepareName = z.string().max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u);
const bytes = z.int().nonnegative();
const port = z.int().min(1).max(65_535);
const prepareKind = z.enum(MODEL_BALANCER_IDS);
/** HostConfig entries that must be unset, because the new container is not given them. */
export const GATEWAY_UNSET_SETTINGS = ["Privileged", "CapAdd", "Devices", "DeviceRequests", "DeviceCgroupRules", "VolumesFrom", "Links", "ExtraHosts", "Dns", "DnsOptions", "DnsSearch",
  "GroupAdd", "PidMode", "UTSMode", "UsernsMode", "CgroupParent", "Memory", "MemoryReservation", "NanoCpus", "CpuShares", "CpuQuota", "CpuPeriod", "CpusetCpus",
  "PidsLimit", "Ulimits", "Sysctls", "ReadonlyRootfs", "OomScoreAdj", "Init", "AutoRemove", "PublishAllPorts"] as const;

const GATEWAY_MOVE_SETTING_NAMES = [...GATEWAY_UNSET_SETTINGS, "ShmSize", "CapDrop", "SecurityOpt", "LogConfig", "NetworkMode", "Tmpfs",
  "User", "WorkingDir", "Healthcheck", "StopSignal", "Hostname", "Entrypoint", "Env", "IpcMode", "RestartPolicy",
  "Mounts", "Networks", "PortBindings", "volume driver"] as const;

export const gatewayPrepareRefusalDetailsSchema = z.strictObject({
  gateway: prepareKind.optional(), gateways: z.array(prepareKind).max(3).optional(), container: prepareName.optional(), volume: prepareName.optional(),
  ports: z.array(port).max(48).optional(), neededBytes: bytes.optional(), settings: z.array(z.enum(GATEWAY_MOVE_SETTING_NAMES)).max(GATEWAY_MOVE_SETTING_NAMES.length).optional(),
});


const gatewayProbeShape = {
  kind: prepareKind, name: prepareName, volume: prepareName, id: digestSchema,
  imageBytes: bytes, volumeBytes: bytes, ports: z.array(z.strictObject({ hostPort: port, containerPort: port })).max(16),
};
const plannedVolume = ({ kind, volume }: { kind: keyof typeof MODEL_GATEWAY_VOLUME_NAMES; volume: string }) =>
  volume === MODEL_GATEWAY_VOLUME_NAMES[kind];
const engineId = z.string().min(1).max(128).regex(/^[!-~]+$/u);
const sourceProbeContainerSchema = z.strictObject({ ...gatewayProbeShape,
  ports: z.array(z.strictObject({ hostPort: port })).max(16),
}).refine(plannedVolume);
const sourceProbeSchema = z.strictObject({ engineId, containers: z.array(sourceProbeContainerSchema).min(1).max(MODEL_BALANCER_IDS.length) });
export const gatewayPrepareFactsSchema = z.discriminatedUnion("step", [
  z.strictObject({ step: z.literal("prepare-source"), trialImageLeft: customCodexImageIdSchema.optional(), engineId, engineFreeBytes: bytes, containers: z.array(z.strictObject({
    ...gatewayProbeShape, digest: z.string().max(255).regex(/^[-a-zA-Z0-9./_:]+@sha256:[a-f0-9]{64}$/u).optional(),
    customImageId: customCodexImageIdSchema.optional(), architecture: prepareName, createdByCairn: z.boolean(),
  }).refine(plannedVolume).refine(value => value.customImageId === undefined ? value.digest !== undefined : value.kind === "codex" && value.digest === undefined)).min(1).max(MODEL_BALANCER_IDS.length) }),
  z.strictObject({ step: z.literal("prepare-destination"), trialImageLeft: customCodexImageIdSchema.optional(), engineFreeBytes: bytes, driveFreeBytes: bytes.optional(),
    leftovers: z.array(z.strictObject({ kind: z.enum(["container", "volume"]), name: prepareName })).max(2 * MODEL_BALANCER_IDS.length) }),
]);
export const gatewayPrepareReplySchema = z.union([gatewayPrepareFactsSchema, z.strictObject({ refused: z.string().min(1).max(1_000) })]);
export type GatewayPrepareFacts = z.infer<typeof gatewayPrepareFactsSchema>;
export type GatewaySourceProbe = z.infer<typeof sourceProbeSchema>;
export function gatewaySourceProbe(facts: Extract<GatewayPrepareFacts, { step: "prepare-source" }>): GatewaySourceProbe {
  return { engineId: facts.engineId, containers: facts.containers.map(({ kind, name, volume, id, imageBytes, volumeBytes, ports }) =>
    ({ kind, name, volume, id, imageBytes, volumeBytes, ports: ports.map(({ hostPort }) => ({ hostPort })) })) };
}
export const isGatewayPrepare = (step: string) => step === "prepare-source" || step === "prepare-destination";
const imageSteps = z.enum(["send-image", "try-image"]);
export const isGatewayImageStep = (step: string) => imageSteps.safeParse(step).success;
const gatewayTransferStepSchema = z.enum(["hold-source", "pack", "unpack", ...imageSteps.options]);
export const GATEWAY_NO_CUSTOM_IMAGE = "No hand-built Codex image to transfer.";
export const isGatewayTransfer = (step: string): step is z.infer<typeof gatewayTransferStepSchema> => gatewayTransferStepSchema.safeParse(step).success;
export const gatewayTransferErrorClassSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/u);
export const gatewayTransferReplySchema = z.union([z.strictObject({ step: gatewayTransferStepSchema, note: z.literal(GATEWAY_NO_CUSTOM_IMAGE).optional() }),
  z.strictObject({ refused: z.string().min(1).max(1_000), errorClass: gatewayTransferErrorClassSchema.optional() })]);
export const GATEWAY_PACK_ITEM = "gateway-pack";
export const GATEWAY_TRANSFER_PROGRESS = "gateway-transfer-progress";
export const GATEWAY_TRANSFER_FAILED = "Gateway transfer failed. Start a new move after going back.";
export const GATEWAY_TRANSFER_STOPPED = "The gateway transfer was stopped.";

export const gatewayStepRequestSchema = z.strictObject({
  step: z.enum(gatewayStepNames), phase: gatewayStepPhaseSchema, attempt: z.int().positive(), number: recordNumberSchema,
  runStartedAt: z.iso.datetime(), recordAt: z.iso.datetime(), old: z.string().min(1), destination: z.string().min(1),
  receiverKey: keyFingerprintSchema.optional(), sourceProbe: sourceProbeSchema.optional(),
  approvedImageId: customCodexImageIdSchema.optional(),
  image: preOpenImageTransferSchema.pick({ imageId: true, planDigest: true, receiverKey: true }).optional(),
}).refine(request => (request.sourceProbe !== undefined) === (request.step === "prepare-destination")
  && (isGatewayImageStep(request.step) ? request.phase === "pre-open" && request.receiverKey === undefined : request.image === undefined)
  && (request.approvedImageId === undefined || (request.phase === "open" && ["hold-source", "pack", "unpack"].includes(request.step)))
  && (!isGatewayPrepare(request.step) || (request.phase === "pre-open" && request.receiverKey === undefined)));
export function preOpenImageFor(request: GatewayStepRequest): PreOpenImageTransfer | undefined {
  return request.image === undefined ? undefined : { ...request.image, role: "gateways", number: request.number, outcome: "pre-open" };
}
const reasonSchema = z.string().min(1).max(1_000);
const finishedGatewayStepSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("done"), note: z.literal(GATEWAY_NO_CUSTOM_IMAGE).optional() }),
  z.strictObject({ status: z.literal("failed"), reason: reasonSchema }),
]);
export const gatewayStepResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.enum(["ready", "running"]) }),
  finishedGatewayStepSchema,
]);
export const gatewayStepCallSchema = z.strictObject({ action: z.enum(["dispatch", "poll", "cancel"]), request: gatewayStepRequestSchema });
export const gatewayStepGrantSchema = z.strictObject({ attempt: z.int().positive() });
export type GatewayStepRequest = z.infer<typeof gatewayStepRequestSchema>;
export type GatewayStepResult = z.infer<typeof gatewayStepResultSchema>;
export type GatewayStepCall = z.infer<typeof gatewayStepCallSchema>;

const preparedAttemptSchema = z.strictObject({ attempt: z.int().positive(), facts: gatewayPrepareFactsSchema });
const hostGatewayStepSchema = z.strictObject({
  machine: z.string().min(1), action: z.enum(["dispatch", "cancel"]), request: gatewayStepRequestSchema,
  finished: z.strictObject({ result: finishedGatewayStepSchema, prepareFacts: preparedAttemptSchema.optional() }).optional(),
}).refine(({ request, finished }) => finished?.prepareFacts === undefined || (finished.result.status === "done"
  && finished.prepareFacts.attempt === request.attempt && finished.prepareFacts.facts.step === request.step));
const hostGatewayStepsSchema = z.strictObject({ version: z.literal(1), steps: z.array(hostGatewayStepSchema) });
export type HostGatewayStep = z.infer<typeof hostGatewayStepSchema>;
export const hostGatewayStepsPath = (environment: ConfigEnvironment) => resolveProgramRunPath("gateway-step-attempts", environment);
export const readHostGatewaySteps = (environment: ConfigEnvironment) => readHostFile(hostGatewayStepsPath(environment), hostGatewayStepsSchema);
export async function hasTriedCodexImage(environment: ConfigEnvironment, runStartedAt: string, number: number,
  view: NonNullable<Awaited<ReturnType<typeof readSavedMoveView>>>): Promise<boolean> {
  const { plan } = view;
  if (plan.customCodexImage === undefined || view.imageReceiverKey === undefined) return false;
  const digest = movePlanDigest(plan);
  const saved = await readHostGatewaySteps(environment);
  const trial = saved?.steps.findLast(({ machine, request }) => machine === plan.to.nodeId && request.step === "try-image"
    && request.runStartedAt === runStartedAt && request.number === number);
  const request = trial?.request;
  const result = trial?.finished?.result;
  return trial?.action === "dispatch" && result?.status === "done" && result.note === undefined
    && request?.phase === "pre-open" && request.recordAt === view.at && request.old === plan.from.nodeId
    && request.destination === plan.to.nodeId && request.image?.imageId === plan.customCodexImage
    && request.image.planDigest === digest && request.image.receiverKey === view.imageReceiverKey;
}

export async function saveHostGatewaySteps(steps: readonly HostGatewayStep[], environment: ConfigEnvironment, operations?: ConfigWriteOperations): Promise<void> {
  const saved = hostGatewayStepsSchema.parse({ version: 1, steps });
  await writeConfigFileAtomically(hostGatewayStepsPath(environment), `${JSON.stringify(saved)}\n`, { replaceExisting: true, flushFolder: true }, operations);
}

export const GATEWAY_STEP_LIMIT_MILLISECONDS = 30 * 60_000;
export const gatewayRestartAttemptSchema = z.strictObject({
  request: gatewayStepRequestSchema.refine(request => request.step === "restart"),
  connector: z.uuid(), expiresAt: z.int().positive(),
});
export const gatewayRestartStateSchema = z.strictObject({
  version: z.literal(1), attempt: gatewayRestartAttemptSchema,
  result: z.discriminatedUnion("status", [
    z.strictObject({ status: z.enum(["running", "done"]) }),
    z.strictObject({ status: z.literal("failed"), reason: reasonSchema }),
  ]),
});
export type GatewayRestartState = z.infer<typeof gatewayRestartStateSchema>;
export const gatewayRestartPath = (environment: ConfigEnvironment) => resolveProgramRunPath("gateway-restart", environment);
const gatewayRestartFileSchema = z.union([gatewayRestartStateSchema, z.strictObject({ version: z.literal(1), endedThrough: recordNumberSchema })]);
export type GatewayRestartFile = z.infer<typeof gatewayRestartFileSchema>;
export const readGatewayRestartFile = (environment: ConfigEnvironment) => readHostFile(gatewayRestartPath(environment), gatewayRestartFileSchema);
export async function readGatewayRestart(environment: ConfigEnvironment): Promise<GatewayRestartState | undefined> {
  const saved = await readGatewayRestartFile(environment);
  return saved !== undefined && "attempt" in saved ? saved : undefined;
}

const stepAdmission: Record<GatewayStepRequest["step"], readonly [side: "old" | "destination" | "either", ...phases: GatewayStepRequest["phase"][]]> = {
  "prepare-source": ["old", "pre-open"],
  "prepare-destination": ["destination", "pre-open"],
  "hold-source": ["old", "open"],
  "release-source": ["old", "went-back"],
  "remove-source": ["old", "started", "done"],
  "send-image": ["old", "pre-open"],
  "try-image": ["destination", "pre-open"],
  pack: ["old", "open"],
  unpack: ["destination", "open"],
  "write-role-files": ["either", "open", "went-back"],
  restart: ["either", "open", "went-back"],
  start: ["destination", "started", "done"],
  check: ["either", "pre-open", "open", "started", "done", "went-back"],
};

export function permitsGatewayStep(request: GatewayStepRequest, machine: string, entries: readonly HostRecordEntry[]): boolean {
  const [side, ...phases] = stepAdmission[request.step];
  if (request.old === request.destination || !phases.includes(request.phase)
    || !(side !== "destination" && machine === request.old || side !== "old" && machine === request.destination)) return false;
  const latest = entries.findLast(entry => entry.role === "gateways");
  if (request.phase === "pre-open") return !entries.some(entry => entry.outcome === "open" || entry.outcome === "started")
    && (latest?.number ?? 0) < request.number;
  return latest?.number === request.number && latest.at === request.recordAt && latest.outcome === request.phase
    && latest.machine === request.destination && latest.previousMachine === request.old
    && (request.step !== "pack" && request.step !== "unpack" || request.receiverKey !== undefined && latest.receiverKey === request.receiverKey);
}

const questionNumberSchema = z.int().positive();
const saveSchema = z.strictObject({ role: machineRoleSchema, number: recordNumberSchema }).nullable();
const entriesSchema = z.array(hostRecordEntrySchema);
/** What installs or updates Cairn on the machine now: its name, null for nothing, or why the machine can't tell. */
const installingSchema = z.union([z.strictObject({ running: reasonSchema.nullable() }), z.strictObject({ failed: reasonSchema })]);
/** `installing` comes with an answer to a question without `save`. Left out, it means "can't tell" and never "nothing". */
const answered = { question: questionNumberSchema, entries: entriesSchema.optional(), failed: reasonSchema.optional(), installing: installingSchema.optional(),
  /** Fingerprint of the key the machine made because `makeKey` asked for one. */
  receiverKey: keyFingerprintSchema.optional(), stepResult: gatewayStepResultSchema.optional(),
  prepareFacts: preparedAttemptSchema.optional() };
/** Asks the new machine for a new key pair, which it keeps in memory only. */
const makeKey = z.literal(true).optional();
const isOneAnswer = ({ entries, failed }: { entries?: unknown; failed?: unknown }) => (entries === undefined) !== (failed === undefined);

/** What the host sends: nothing to do, or one question. With `save` it carries the host's entries to follow. */
export const moveQuestionMessageSchema = z.union([
  z.strictObject({ question: z.null() }),
  z.strictObject({ question: questionNumberSchema, save: saveSchema, entries: entriesSchema.optional(), makeKey, stepCall: gatewayStepCallSchema.optional() }),
]);
/** What the machine sends back: its own entries after the question, or why it has none. */
const factsNeedDone = (answer: { prepareFacts?: unknown; entries?: unknown; stepResult?: { status: string } | undefined }) =>
  answer.prepareFacts === undefined || (answer.entries !== undefined && answer.stepResult?.status === "done");
export const moveAnswerMessageSchema = z.strictObject(answered).refine(isOneAnswer, "either entries or a failure").refine(factsNeedDone);
export type MoveQuestionMessage = z.infer<typeof moveQuestionMessageSchema>;

/** A save keeps the entries the program wants saved: a machine that is told first is ahead of the host's own record. */
const questionSchema = z.strictObject({ version: z.literal(1), question: questionNumberSchema, machine: z.string().min(1),
  save: saveSchema.unwrap().extend({ entries: entriesSchema }).nullable(), makeKey, stepCall: gatewayStepCallSchema.optional() });
const answerSchema = z.strictObject({ version: z.literal(1), machine: z.string().min(1), ...answered }).refine(isOneAnswer, "either entries or a failure").refine(factsNeedDone);
export type MoveQuestion = Omit<z.infer<typeof questionSchema>, "version">;
export type MoveAnswer = Omit<z.infer<typeof answerSchema>, "version">;

/** The move program asks here and the sidecar answers: one question at a time, each with a number of its own. */
export const MOVE_QUESTION_FILE_NAME = "move-question.json";
export const MOVE_ANSWER_FILE_NAME = "move-answer.json";
export const saveMoveQuestion = (question: MoveQuestion, environment: ConfigEnvironment = process.env): Promise<void> =>
  save(MOVE_QUESTION_FILE_NAME, questionSchema, question, environment);
export const readMoveQuestion = (environment: ConfigEnvironment = process.env): Promise<MoveQuestion | undefined> =>
  readHostFile(pathOf(MOVE_QUESTION_FILE_NAME, environment), questionSchema);
export const removeMoveQuestion = (environment: ConfigEnvironment = process.env): Promise<boolean> => removeHostFile(pathOf(MOVE_QUESTION_FILE_NAME, environment));
export const saveMoveAnswer = (answer: MoveAnswer, environment: ConfigEnvironment = process.env): Promise<void> =>
  save(MOVE_ANSWER_FILE_NAME, answerSchema, answer, environment);
export const readMoveAnswer = (environment: ConfigEnvironment = process.env): Promise<MoveAnswer | undefined> =>
  readHostFile(pathOf(MOVE_ANSWER_FILE_NAME, environment), answerSchema);
export const removeMoveAnswer = (environment: ConfigEnvironment = process.env): Promise<boolean> => removeHostFile(pathOf(MOVE_ANSWER_FILE_NAME, environment));

/** A newer entry of the role is a person's word or a later move, so nothing of the run with this id counts any more. */
export const isMoveReplaced = (id: string, entries: readonly HostRecordEntry[]): boolean =>
  entries.some(({ role, number }) => id.startsWith(`${role}-`) && number > Number(id.slice(role.length + 1)));

/**
 * The machines of the open move, from its entry while one is running and else from its plan: before the first entry,
 * and after "done". None without an open journal.
 */
export async function readMoveMachines(environment: ConfigEnvironment = process.env): Promise<readonly string[]> {
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  // A journal that can't be read may be an open move, so it is a fault and not "closed".
  if (reading.kind === "unreadable") throw new Error(`Can't read ${reading.path}: ${reading.cause}`);
  if (reading.kind !== "run" || reading.run.end !== null) return [];
  const entry = await readRunningMove(environment);
  if (entry !== undefined) return [entry.machine, ...entry.previousMachine === null ? [] : [entry.previousMachine]];
  const move = await readHostMove(environment);
  return move === undefined ? [] : [move.plan.from.nodeId, move.plan.to.nodeId];
}
