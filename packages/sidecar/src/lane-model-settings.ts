import { createHash, randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import {
  GEMINI_HELIUM_MODELS, LANE_MODEL_SETTINGS_PATH, LANE_MODEL_SETTINGS_UNSET, laneModelSettingsFileSchema,
  laneModelSettingsWriteSchema, type LaneModelSettingsAnswer,
  type LaunchModels,
} from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import { ConfigPublicationError, confirmConfigFileSurvives, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { readSettingsJson, replySettings, savesFromPage, verifySettingsOperator } from "./settings-http.ts";
import type { IncomingMessage, ServerResponse } from "node:http";

export const MAX_SETTINGS_BYTES = 32 * 1024;

export function matchesModelOffer(provider: keyof LaunchModels, model: string, effort: string, offer: string): boolean {
  return offer === model || (provider === "gemini" && offer === `${model}-${effort}`);
}

export function createLaneModelSettings(
  filePath: string, offers: () => readonly LaunchModels[], onError: (error: unknown) => void,
) {
  async function snapshot() {
    const bytes = await readFile(filePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    return { bytes, revision: bytes === undefined
      ? LANE_MODEL_SETTINGS_UNSET : createHash("sha256").update(bytes).digest("hex") };
  }

  async function read(): Promise<LaneModelSettingsAnswer> {
    try {
      const { bytes, revision } = await snapshot();
      const readAt = new Date().toISOString();
      if (bytes === undefined) return { status: "not-set", revision: LANE_MODEL_SETTINGS_UNSET, readAt };
      try {
        const { document, savedAt, savedBy } = laneModelSettingsFileSchema.parse(JSON.parse(bytes.toString("utf8")));
        const reported = offers();
        const notOffered = Object.entries(document.providers).flatMap(([kind, line]) => {
          const provider = kind as keyof typeof document.providers;
          const lists = reported.flatMap(report => report[provider] === undefined ? [] : [report[provider]]);
          if (lists.length === 0) return [];
          return [...new Set(line.steps.map(step => step.model))]
            .filter(model => provider !== "gemini" || !GEMINI_HELIUM_MODELS.some(helium => helium === model))
            .filter(model => !lists.some(list => list.some(offer => line.steps.some(step => step.model === model
              && matchesModelOffer(provider, model, step.effort, offer)))))
            .map(model => ({ provider, model }));
        });
        return { status: "fresh", document, revision, savedAt, savedBy, readAt, notOffered };
      } catch (error) {
        onError(error instanceof Error ? error.name : "Invalid model settings file");
        return { status: "unreadable", error: "Saved model settings are invalid", revision };
      }
    } catch (error) {
      onError(error);
      return { status: "unreadable", error: "Could not read model settings" };
    }
  }

  let pending = Promise.resolve();
  async function write(input: unknown, author: () => string | undefined) {
    if (author() === undefined) return { status: 403, body: { error: "Model settings change refused" } };
    const parsed = laneModelSettingsWriteSchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue === undefined ? "request"
        : [...issue.path, ...(issue.code === "unrecognized_keys" ? issue.keys : [])].map(String).join(".") || "request";
      return { status: 400, body: { error: `Invalid field: ${field}` } };
    }
    const result = pending.then(async () => {
      const { revision } = await snapshot();
      const savedBy = author();
      if (savedBy === undefined) return { status: 403, body: { error: "Model settings change refused" } };
      if (revision !== parsed.data.revision) return { status: 409, body: { error: "Model settings changed" } };
      if (parsed.data.document === null) {
        if (revision !== LANE_MODEL_SETTINGS_UNSET) {
          await unlink(filePath);
          await confirmConfigFileSurvives(filePath);
        }
      } else {
        const saved = { document: parsed.data.document, savedBy, savedAt: new Date().toISOString(), saveId: randomUUID() };
        await writeConfigFileAtomically(filePath, JSON.stringify(saved, null, 2) + "\n", { replaceExisting: true, flushFolder: true });
      }
      return { status: 200, body: await read() };
    }).catch((error: unknown) => {
      onError(error);
      return { status: 503, body: { error: error instanceof ConfigPublicationError && error.outcome === "unconfirmed"
        ? "Model settings change unconfirmed" : "Could not save model settings" } };
    });
    pending = result.then(() => undefined);
    return await result;
  }
  return { read, write, onError };
}

export function laneModelSettingsRoute(
  store: ReturnType<typeof createLaneModelSettings>, config: CairnConfig["sidecar"],
) {
  return (request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined): boolean => {
    if (request.url !== LANE_MODEL_SETTINGS_PATH) return false;
    void (async () => {
      const live = await verifySettingsOperator(request, verifier);
      if (!live()) return replySettings(response, 403, { error: "Operator sign-in required" });
      if (request.method === "GET") {
        const answer = await store.read();
        return live() ? replySettings(response, answer.status === "unreadable" ? 503 : 200, answer)
          : replySettings(response, 403, { error: "Operator sign-in required" });
      }
      if (request.method !== "PUT" && request.method !== "DELETE") return replySettings(response, 405, { error: "Method not allowed" });
      if (!await savesFromPage(request, config.allowedOrigins, verifier)) return replySettings(response, 403, { error: "Model settings change refused" });
      const body = await readSettingsJson(request, MAX_SETTINGS_BYTES);
      const parsed = laneModelSettingsWriteSchema.safeParse(body);
      if (parsed.success && (parsed.data.document === null) !== (request.method === "DELETE")) {
        return replySettings(response, 400, { error: "Invalid field: document" });
      }
      const result = await store.write(body, () => live() ? "Operator" : undefined);
      replySettings(response, result.status, result.body);
    })().catch((error: unknown) => {
      store.onError(error);
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: "Model settings unavailable" });
      else if (!response.destroyed) response.destroy(error instanceof Error ? error : new Error("Model settings unavailable", { cause: error }));
    });
    return true;
  };
}
