import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

import { createReviewAdapter } from "../../../src/yo-adapter/adapter.ts";

export const REVIEW_TOKEN = "synthetic-review-fixture";
export const YO_SECRET = "synthetic-yo-fixture";
export const SYNTHETIC_REPLY = "synthetic reply";
export const MODEL = "ember-1";
export const COMPLETION_BODY = { model: MODEL, messages: [{ role: "user", content: "synthetic prompt" }] };
export const tokenSha256 = createHash("sha256").update(REVIEW_TOKEN).digest();
export const commandFor = (port: number, role = "credential") => ({ file: process.execPath, args: [import.meta.filename, role, String(port)] });

async function runClient(role: string, base: string, root: string) {
  const source = (file: string) => pathToFileURL(join(root, "packages", file)).href;
  if (role === "readiness") {
    const { createGatewayProbe } = await import(source("review/src/gateway-probe.ts"));
    const probe = createGatewayProbe({ readSecret: () => ({ ok: true, secret: REVIEW_TOKEN }) });
    const result = probe({ baseUrl: base, keyEnv: "FIXTURE" });
    process.send?.({ reachable: result.reachable });
    return;
  }
  const { requestProvider } = await import(source("critic-harness/src/core/provider.ts"));
  const { assembleStreamedResponse } = await import(source("critic-harness/src/core/stream-response.ts"));
  const stream = role === "stream" || role === "retry";
  let attempts = 0;
  let retry;
  if (role === "retry") {
    const { RateLimitLedger } = await import(source("critic-harness/src/core/rate-limit-retry.ts"));
    retry = { ledger: new RateLimitLedger(), now: Date.now, sleeper: { random: () => 0, sleep: async () => {} } };
  }
  const messages = stream ? COMPLETION_BODY.messages : [
    ...COMPLETION_BODY.messages,
    { role: "assistant", content: null, reasoning_content: "synthetic", tool_calls: [
      { id: "call_fixture", type: "function", function: { name: "read_file", arguments: "{}" } },
    ] },
    { role: "tool", tool_call_id: "call_fixture", content: "synthetic" },
  ];
  let details: Promise<{ detail?: string; transportError?: boolean }> | undefined;
  const result = await requestProvider({
    apiKey: REVIEW_TOKEN, baseUrl: base, finalRound: false, maxCompletionTokens: 100,
    model: MODEL, messages, provider: "fixture", reasoningField: "reasoning_effort", reasoningEffort: "default",
    stream, temperature: null, tools: [],
  }, async (url: string, init: RequestInit) => {
    attempts += 1;
    const response = await fetch(url, init);
    if (stream && response.ok) {
      details = response.clone().text().then((body) => {
        const assembled = assembleStreamedResponse(body);
        return assembled.ok ? {} : { detail: assembled.detail };
      }, (error: Error) => ({ transportError: error.message === "terminated" }));
    }
    return response;
  }, retry).catch(async (error: unknown) => {
    process.send?.({ ok: false, ...await details });
    throw error;
  });
  if (!result.ok) {
    const { channel, exitCode, message } = result.terminal;
    process[channel as "stdout" | "stderr"].write(message + "\n");
    process.exitCode = exitCode;
  }
  process.send?.({ ok: result.ok, contentMatched: result.response?.choices?.[0]?.message?.content === SYNTHETIC_REPLY,
    attempts, retries: retry?.ledger.retries, ...await details });
}

if (import.meta.main) {
  const [role, first, second] = process.argv.slice(2);
  if (role === "credential" || role === "credential-escape" || role === "credential-holder") {
    if (role === "credential-escape") {
      const holder = commandFor(Number(first), "credential-holder");
      spawn(holder.file, holder.args, { detached: true, stdio: ["ignore", "inherit", "ignore"] }).unref();
    }
    const prefix = role === "credential-holder" ? "holder/" : "";
    const response = await fetch(`http://127.0.0.1:${first}/${prefix}${process.pid}`);
    if (response.ok) process.stdout.write(await response.text());
    else process.exitCode = 1;
  } else if (role === "adapter") {
    const adapter = createReviewAdapter({ listenPort: 0, tokenSha256 }, {
      upstreamPort: Number(first), command: commandFor(Number(second)),
    });
    await adapter.start();
    process.once("message", () => { void adapter.stop().then(() => process.disconnect?.()); });
    process.send?.({ port: (adapter.server.address() as { port: number }).port });
  } else {
    await runClient(role!, first!, second!);
  }
}
