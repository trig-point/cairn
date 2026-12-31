import { once } from "node:events";
import { get, type IncomingMessage } from "node:http";
import { readFleetCredential } from "@cairn/critic-harness";
import { normalizeModelListing } from "./request-body-policy.ts";
import { REQUEST_LIMITS } from "./request-policy.ts";

export async function readReviewGatewayModels(port: number, readCredential = readFleetCredential): Promise<string[] | undefined> {
  const request = get({ host: "127.0.0.1", port, path: "/v1/models", agent: false,
    signal: AbortSignal.timeout(REQUEST_LIMITS.headerMilliseconds), headers: { Authorization: `Bearer ${readCredential()}` } });
  request.on("error", () => undefined);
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
}
