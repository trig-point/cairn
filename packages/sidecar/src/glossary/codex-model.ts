import { readFile } from "node:fs/promises";
import { GlossaryModelUnavailable, type GlossaryModel, type GlossaryModelReply } from "./index.ts";

/** The connector's Codex ingress serves codex-lb under its CODEX_BASE_PATH; responses is the model route below it. */
const CODEX_RESPONSES_PATH = "/backend-api/codex/responses";
const GLOSSARY_CODEX_MODEL = "gpt-6-luna";
export const GLOSSARY_RESPONSE_MAX_BYTES = 64 * 1024;

/** Calls the connector's key-free Codex ingress at the port the connector writes to `portPath`. */
export function codexGlossaryModel(portPath: string): GlossaryModel {
  return {
    async complete(request, signal) {
      const port = await readPort(portPath);
      let response: Response;
      try {
        response = await fetch(`http://127.0.0.1:${String(port)}${CODEX_RESPONSES_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "text/event-stream" },
          body: JSON.stringify({
            model: GLOSSARY_CODEX_MODEL,
            instructions: request.instructions,
            input: [{ type: "message", role: "user", content: [{ type: "input_text", text: request.userText }] }],
            stream: true,
            store: false,
          }),
          signal,
          redirect: "error",
        });
      } catch {
        throw new GlossaryModelUnavailable(signal.aborted ? "timeout" : "refused");
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        throw new GlossaryModelUnavailable(`http-${String(response.status)}`);
      }
      return parseStream(await readCapped(response, signal));
    },
  };
}

async function readPort(portPath: string): Promise<number> {
  const text = await readFile(portPath, "utf8").catch(() => {
    throw new GlossaryModelUnavailable("no-port-file");
  });
  const port = Number(text.trim());
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new GlossaryModelUnavailable("no-port-file");
  return port;
}

async function readCapped(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw new GlossaryModelUnavailable("invalid-reply");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > GLOSSARY_RESPONSE_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new GlossaryModelUnavailable("over-cap");
      }
      chunks.push(value);
    }
  } catch (error: unknown) {
    if (error instanceof GlossaryModelUnavailable) throw error;
    throw new GlossaryModelUnavailable(signal.aborted ? "timeout" : "refused");
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The answer is the final output_text.done event; the served model comes from response.completed. */
function parseStream(body: string): GlossaryModelReply {
  let text: string | undefined;
  let model: string | undefined;
  for (const line of body.split(/\r?\n/u)) {
    if (!line.startsWith("data:")) continue;
    let event: unknown;
    try {
      event = JSON.parse(line.slice("data:".length));
    } catch {
      continue;
    }
    if (typeof event !== "object" || event === null) continue;
    const fields = event as { type?: unknown; text?: unknown; response?: { model?: unknown } };
    if (fields.type === "response.output_text.done" && typeof fields.text === "string") text = fields.text;
    if (fields.type === "response.completed" && typeof fields.response?.model === "string") model = fields.response.model;
  }
  if (text === undefined) throw new GlossaryModelUnavailable("invalid-reply");
  return model === undefined ? { text } : { text, model };
}
