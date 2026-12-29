import { createHash, randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import {
  LANE_MODEL_SETTINGS_PATH, LANE_MODEL_SETTINGS_UNSET, laneModelSettingsFileSchema,
  laneModelSettingsWriteSchema, type LaneModelSettingsAnswer,
  type LaunchModels,
} from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { readSettingsJson, replySettings, savesFromPage, verifySettingsOperator } from "./settings-http.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { checkNamedDirector } from "./named-director.ts";
import { isCurrentLane } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";

const MAX_SETTINGS_BYTES = 32 * 1024;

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
          return [...new Set(line.steps.map(step => step.model))]
            .filter(model => !reported.some(report => report[provider]?.some(offer => offer === model
              || (provider === "gemini" && line.steps.some(step => step.model === model && offer === `${model}-${step.effort}`)))))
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
        if (revision !== LANE_MODEL_SETTINGS_UNSET) await unlink(filePath);
      } else {
        const saved = { document: parsed.data.document, savedBy, savedAt: new Date().toISOString(), saveId: randomUUID() };
        await writeConfigFileAtomically(filePath, JSON.stringify(saved, null, 2) + "\n", { replaceExisting: true });
      }
      return { status: 200, body: await read() };
    }).catch((error: unknown) => {
      onError(error);
      return { status: 503, body: { error: "Could not save model settings" } };
    });
    pending = result.then(() => undefined);
    return await result;
  }
  return { read, write };
}

export function laneModelSettingsRoute(
  store: ReturnType<typeof createLaneModelSettings>, config: CairnConfig["sidecar"],
) {
  return (request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined): boolean => {
    if (request.url !== LANE_MODEL_SETTINGS_PATH) return false;
    void (async () => {
      const live = await verifySettingsOperator(request, config, verifier);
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
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: "Model settings unavailable" });
      else if (!response.destroyed) response.destroy(error instanceof Error ? error : new Error("Model settings unavailable", { cause: error }));
    });
    return true;
  };
}

export function laneModelSettingsDisposition(
  store: ReturnType<typeof createLaneModelSettings> | undefined,
  director: (context: RouterHandlerContext, paneId: string) => ReturnType<typeof checkNamedDirector>,
): RouterDispositionTable["lane-model-settings.request"] {
  return { kind: "handler", async handle({ requestId, operation }, context) {
    const refused = { status: "unreadable", error: "Model settings request refused" };
    const reply = (answer: object) => context.send({ type: "lane-model-settings.result", requestId, answer: JSON.stringify(answer) });
    if (store === undefined || !isCurrentLane(context)) return reply(refused);
    if (operation.op === "read") {
      const answer = await store.read();
      return reply(isCurrentLane(context) ? answer : refused);
    }
    const author = () => {
      const identity = director(context, operation.paneId);
      return "refused" in identity ? undefined : identity.name ?? "Director";
    };
    if (author() === undefined) return reply(refused);
    if (Buffer.byteLength(operation.change) > MAX_SETTINGS_BYTES) {
      return reply({ status: "unreadable", error: "Invalid field: request" });
    }
    let change: unknown;
    try { change = JSON.parse(operation.change); }
    catch (error) {
      console.error("Model settings change could not be parsed:", error instanceof Error ? error.name : typeof error);
      return reply({ status: "unreadable", error: error instanceof SyntaxError ? "Invalid field: request" : "Could not read change" });
    }
    const result = await store.write(change, author);
    return reply("error" in result.body ? { status: "unreadable", error: result.body.error } : result.body);
  } };
}
