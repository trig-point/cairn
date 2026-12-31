import { once } from "node:events";
import { get, type IncomingMessage } from "node:http";
import { ASK_COMMAND_DEADLINE_MILLISECONDS } from "@cairn/contract/connect-retry";
import { normalizeModelListing } from "./request-body-policy.ts";
import { createYoCredential } from "./yo-credential.ts";

export async function readReviewGatewayModels(port: number, secret = process.env.YO_PROXY_SECRET): Promise<string[] | undefined> {
  const credentials = createYoCredential({ after(milliseconds, run) {
    const timer = setTimeout(run, milliseconds);
    return () => clearTimeout(timer);
  } });
  try {
    if (secret === undefined) {
      await credentials.warm();
      secret = credentials.get().secret;
    }
    const request = get({ host: "127.0.0.1", port, path: "/v1/models", agent: false,
      signal: AbortSignal.timeout(ASK_COMMAND_DEADLINE_MILLISECONDS), headers: { Authorization: `Bearer ${secret}` } });
    const [response] = await once(request, "response") as [IncomingMessage];
    try {
      if (response.statusCode !== 200) return undefined;
      let body = "";
      response.setEncoding("utf8");
      for await (const chunk of response as AsyncIterable<string>) {
        body += chunk;
        if (body.length > 32_768) return undefined;
      }
      return normalizeModelListing(JSON.parse(body))?.data.map(({ id }) => id);
    } finally {
      response.destroy();
    }
  } finally {
    await credentials.stop();
  }
}
