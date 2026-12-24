import { providerEndpointsRequestSchema, type ProviderEndpointsRequest, type ProviderEndpointsResult } from "@cairn/contract";
import { CliproxyEndpointRefusal, validateCliproxyEndpoint } from "@cairn/host-service/cliproxy-endpoints";
import type { checkNamedDirector } from "./named-director.ts";
import type { ProviderEndpointsDispatch } from "./provider-endpoints.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";

type Options = Readonly<{
  checkDirector: (context: RouterHandlerContext, paneId: string) => ReturnType<typeof checkNamedDirector>;
  dispatch: ProviderEndpointsDispatch;
  record: (line: string) => void;
  onError: (error: Error) => void;
}>;

/** A caller's text reaches the log only as an endpoint name, so a URL or a key typed there never does. */
function logged(name: string): string {
  try {
    validateCliproxyEndpoint({ name });
  } catch (error: unknown) {
    if (!(error instanceof CliproxyEndpointRefusal)) throw error;
    // A reserved name has passed the name rule.
    if (error.problem !== "reserved") return "(name not valid)";
  }
  return JSON.stringify(name);
}

/** The director's way to the gateway's endpoints. The list is open to any lane socket; a change is the named director's. */
export function directorGatewayDisposition({ checkDirector, dispatch, record, onError }: Options): RouterDispositionTable["director.gateway.request"] {
  const run = async (request: ProviderEndpointsRequest): Promise<ProviderEndpointsResult> => {
    const lost: ProviderEndpointsResult = request.op === "list" ? { status: "unavailable", reason: "read-failed" } : { status: "unconfirmed" };
    try {
      // Nothing can end between the check and the send, so the send is always wanted.
      return await dispatch(request, () => true) ?? lost;
    } catch (error: unknown) {
      onError(new Error("Gateway endpoints request failed", { cause: error }));
      return lost;
    }
  };
  return { kind: "handler", async handle({ requestId, operation }, context) {
    const send = (result: Readonly<{ kind: "answered"; reply: string }> | Readonly<{ kind: "error"; code: Extract<ReturnType<typeof checkNamedDirector>, { refused: string }>["refused"] | "invalid-change" }>) =>
      context.send({ type: "director.gateway.result", requestId, result });
    const answered = (reply: ProviderEndpointsResult) => send({ kind: "answered", reply: JSON.stringify(reply) });
    if (operation.op === "list") return answered(await run({ balancer: "endpoints", op: "list" }));
    const { paneId, ...change } = operation;
    const director = checkDirector(context, paneId);
    if ("refused" in director) return send({ kind: "error", code: director.refused });
    const request = providerEndpointsRequestSchema.safeParse({ balancer: "endpoints", ...change });
    if (!request.success) return send({ kind: "error", code: "invalid-change" });
    const reply = await run(request.data);
    const renamed = change.op === "rename" ? ` to ${logged(change.newName)}` : "";
    const outcome = reply.status === "unavailable" ? `unavailable (${reply.reason})` : reply.status;
    record(`Director ${JSON.stringify(director.name)}: endpoint ${change.op} ${logged(change.name)}${renamed}: ${outcome}`);
    answered(reply);
  } };
}
