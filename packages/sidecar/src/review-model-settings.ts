import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { REVIEW_GATEWAY_MODEL_IDS } from "@cairn/connector/yo-adapter";
import {
  defaultReviewModelSettings, disableRetiredReviewRows, GEMINI_HELIUM_MODELS, REVIEW_MODEL_SETTINGS_UNSET, reviewModelSettingsFileSchema,
  reviewModelSettingsRefusalSchema, reviewModelSettingsSaveSchema, reviewModelSettingsUndoSchema,
  type LaunchModels, type ReviewModelSettings, type ReviewModelSettingsAnswer,
} from "@cairn/contract";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { matchesModelOffer } from "./lane-model-settings.ts";

type Refusal = Extract<ReviewModelSettingsAnswer, { status: "refused" }>;
type Saved = ReturnType<typeof reviewModelSettingsFileSchema.parse>;
type List = keyof ReviewModelSettings;
type Choice = ReviewModelSettings["full"][number];

export const reviewRefusal = (code: Refusal["code"], error: string): Refusal => ({ status: "refused", code, error });
const denied = () => reviewRefusal("denied", "Review model settings change refused");
const statusCodes = { validation: 400, floor: 400, "revision-conflict": 409, denied: 403, unconfirmed: 503 };
const reject = (body: Refusal) => ({ status: statusCodes[body.code], body });
const defaults = defaultReviewModelSettings();

function choices(document: ReviewModelSettings, list: List): Choice[] {
  return list === "conventions" ? [{ ...document.conventions, provider: "claude", on: true }] : document[list];
}

function selections(document: ReviewModelSettings) {
  return (Object.keys(defaults) as List[]).flatMap(list => choices(document, list).map(choice => ({ list, choice })));
}

function sameChoice(left: Choice, right: Choice): boolean {
  return left.provider === right.provider && left.model === right.model && left.effort === right.effort;
}

function offered(choice: Choice, reports: readonly LaunchModels[], gateway: readonly string[] | undefined) {
  const { provider, model, effort } = choice;
  if (provider === "gateway") return REVIEW_GATEWAY_MODEL_IDS.includes(model) ? gateway?.includes(model) : false;
  if (provider === "gemini" && GEMINI_HELIUM_MODELS.some(helium => helium === model)) return true;
  const lists = reports.flatMap(report => report[provider] === undefined ? [] : [report[provider]]);
  return lists.length === 0 ? undefined : lists.some(list => list.some(offer => matchesModelOffer(provider, model, effort, offer)));
}

export function createReviewModelSettings(
  path: string, reports: () => readonly LaunchModels[], gatewayModels: () => Promise<readonly string[] | undefined>,
  onError: (error: unknown) => void,
) {
  async function snapshot() {
    const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (bytes === undefined) return { revision: REVIEW_MODEL_SETTINGS_UNSET, saved: undefined, broken: false };
    const revision = createHash("sha256").update(bytes).digest("hex");
    try {
      return { revision, saved: reviewModelSettingsFileSchema.parse(JSON.parse(bytes.toString("utf8"))), broken: false };
    } catch (error) {
      onError(error instanceof Error ? error.name : "Invalid review settings file");
      return { revision, saved: undefined, broken: true };
    }
  }

  async function availability() {
    const gateway = await gatewayModels().catch((error: unknown) => {
      onError(error instanceof Error ? error.name : "Could not read review gateway models");
      return undefined;
    });
    const current = reports();
    return (choice: Choice) => offered(choice, current, gateway);
  }

  function answer(revision: string, saved: Saved | undefined, offers?: Awaited<ReturnType<typeof availability>>): ReviewModelSettingsAnswer {
    const readAt = new Date().toISOString();
    if (saved === undefined) return { status: "not-set", revision, readAt, previous: null };
    const { document, previous, savedAt, savedBy } = saved;
    if (document === null) return { status: "not-set", revision, readAt, previous, savedAt, savedBy };
    const missing: Omit<Choice, "on">[] = [];
    for (const { choice } of selections(document)) {
      if (offers?.(choice) === false && !missing.some(row =>
        row.provider === choice.provider && row.model === choice.model && row.effort === choice.effort)) {
        missing.push({ provider: choice.provider, model: choice.model, effort: choice.effort });
      }
    }
    return { status: "fresh", revision, readAt, document, previous, savedAt, savedBy, notOffered: missing };
  }

  async function read(): Promise<ReviewModelSettingsAnswer> {
    try {
      const { revision, saved, broken } = await snapshot();
      if (broken) return { status: "unreadable", error: "Saved review model settings are invalid", revision };
      return answer(revision, saved, saved?.document ? await availability() : undefined);
    } catch (error) {
      onError(error);
      return { status: "unreadable", error: "Could not read review model settings" };
    }
  }

  let pending = Promise.resolve();
  async function write(input: unknown, author: () => string | undefined) {
    if (author() === undefined) return reject(denied());
    const schema = typeof input === "object" && input !== null && "undo" in input
      ? reviewModelSettingsUndoSchema : reviewModelSettingsSaveSchema;
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
      const issues = parsed.error.issues.map(issue => ({ path: (issue.path[0] === "document" ? issue.path.slice(1) : issue.path).map(key => typeof key === "symbol" ? String(key) : key), message: issue.message }));
      const floor = parsed.error.issues.find(issue => issue.code === "custom" && issue.params !== undefined);
      const refusal = reviewModelSettingsRefusalSchema.parse({
        ...reviewRefusal(floor ? "floor" : "validation", floor?.message ?? issues[0]?.message ?? "Invalid settings"),
        ...(floor?.code === "custom" ? floor.params : {}), issues,
      });
      return reject(refusal);
    }
    const change = parsed.data;
    const result = pending.then(async () => {
      const { revision, saved, broken } = await snapshot();
      if (author() === undefined) return reject(denied());
      if (revision !== change.revision) return reject(reviewRefusal("revision-conflict", "Review model settings changed"));
      if (broken) return reject(reviewRefusal("validation", "Saved review model settings are unreadable"));
      const restoring = "undo" in change;
      const previousDocument = saved?.previous?.document;
      if (restoring && previousDocument === undefined) return reject(reviewRefusal("validation", "There are no previous review model settings"));
      const document = restoring ? previousDocument == null ? null : disableRetiredReviewRows(previousDocument) : change.document;
      const offers = document === null ? undefined : await availability();
      const savedBy = author();
      if (savedBy === undefined) return reject(denied());
      if (!restoring && document !== null && offers !== undefined) {
        for (const { list, choice } of selections(document)) {
          const available = offers(choice);
          const includes = (candidate: ReviewModelSettings | null | undefined) =>
            candidate != null && choices(candidate, list).some(row => sameChoice(row, choice));
          if (available === true || (!choice.on && includes(saved?.document ?? defaults))
            || (available === undefined && [saved?.document, defaults, saved?.previous?.document].some(includes))) continue;
          const field = { list, field: "model" } as const;
          return reject({ ...reviewRefusal("validation", `${choice.provider} ${choice.model} (${choice.effort}) is not offered`), ...field });
        }
      }
      const previous = saved === undefined ? { document: null, savedBy, savedAt: new Date().toISOString() }
        : { document: saved.document, savedBy: saved.savedBy, savedAt: saved.savedAt };
      const next = { document, previous, savedBy, savedAt: new Date().toISOString(), saveId: randomUUID() };
      const bytes = JSON.stringify(next, null, 2) + "\n";
      await writeConfigFileAtomically(path, bytes, { replaceExisting: true, flushFolder: true });
      return { status: 200, body: answer(createHash("sha256").update(bytes).digest("hex"), next, offers) };
    }).catch((error: unknown) => {
      onError(error);
      return reject(reviewRefusal("unconfirmed", "Could not confirm the review model settings change"));
    });
    pending = result.then(() => undefined);
    return await result;
  }
  return { read, write, onError };
}
