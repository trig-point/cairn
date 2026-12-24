import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import {
  requestProviderEndpoints, type ProviderEndpoint, type ProviderEndpointsResult, type ProviderEndpointsUnavailable,
  type ProviderEndpointsWrite,
} from "@cairn/contract";
import { Button } from "../../../shared/ui/button.tsx";
import { Input } from "../../../shared/ui/input.tsx";
import { EditorButtons, RowActions } from "../github-access/credentialSection.tsx";

const reasonText: Record<ProviderEndpointsUnavailable, string> = {
  "not-configured": "Not configured",
  unreachable: "Gateway machine unreachable",
  unsupported: "Gateway machine needs an update",
  "read-failed": "Read failed",
  "container-stopped": "Gateway is stopped",
  "too-large": "Too many to show",
  busy: "Busy",
  conflict: "Gateway busy, nothing changed",
  "name-invalid": "Use lowercase letters, digits, hyphens",
  "name-reserved": "Name is reserved",
  "name-taken": "Name is taken",
  "name-is-model": "Name matches a model",
  "write-refused": "Refused",
  "not-saved": "Not saved",
};

const queryKey = ["settings", "provider-endpoints"];
const doneText: Record<ProviderEndpointsWrite["op"], string> = { rename: "Renamed", on: "Turned on", off: "Turned off", remove: "Removed" };

function notice(request: ProviderEndpointsWrite, result: ProviderEndpointsResult | undefined): string {
  if (result?.status === "done") return doneText[request.op];
  if (result?.status === "changed") return "Not saved. Check the list, then try again";
  return result?.status === "unavailable" ? reasonText[result.reason] : "Not confirmed";
}

/** The list as it was when the question opened, so no row moves or changes under it. */
type Open = Readonly<{ name: string; op: "rename" | "remove"; endpoints: readonly ProviderEndpoint[] }>;

function EndpointActions({ endpoint, open, pending, onOpen, onWrite }: Readonly<{
  endpoint: ProviderEndpoint; open: Open | undefined; pending: boolean;
  onOpen: (op: Open["op"] | undefined) => void; onWrite: (request: ProviderEndpointsWrite) => void;
}>): React.JSX.Element {
  const { name, revision, enabled } = endpoint;
  const target = { balancer: "endpoints", name, revision } as const;
  if (open?.name === name && open.op === "rename") {
    const rename = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const value = new FormData(event.currentTarget).get("name");
      const newName = typeof value === "string" ? value.trim() : "";
      if (newName === name) return onOpen(undefined);
      if (newName !== "") onWrite({ ...target, op: "rename", newName });
    };
    return (
      <form className="grid gap-2" onSubmit={rename}>
        <Input name="name" aria-label={`New name for ${name}`} defaultValue={name} maxLength={63} required />
        <p className="m-0 text-step--1 text-ink-2">Callers must use the new name/model.</p>
        <EditorButtons pending={pending} onCancel={() => onOpen(undefined)} />
      </form>
    );
  }
  const confirming = open?.name === name && open.op === "remove";
  return (
    <>
      {confirming ? <p className="m-0 break-words">Remove {name} and its key?</p> : null}
      <div className="flex flex-wrap gap-2">
        {confirming ? null : (
          <Button type="button" variant="outline" disabled={pending} onClick={() => onWrite({ ...target, op: enabled ? "off" : "on" })}>
            {enabled ? "Turn off" : "Turn on"}
          </Button>
        )}
        <RowActions confirming={confirming} pending={pending} replaceLabel="Rename" onReplace={() => onOpen("rename")}
          onRemove={() => onOpen("remove")} onConfirm={() => onWrite({ ...target, op: "remove" })} onCancel={() => onOpen(undefined)} />
      </div>
    </>
  );
}

function Commands(): React.JSX.Element {
  return (
    <div className="grid gap-1 text-step--1 text-ink-2">
      <p className="m-0">On the gateway machine, to add or set a key:</p>
      <code className="break-all">cairn model-gateway endpoint add &lt;name&gt; --base-url &lt;url&gt; --model &lt;model&gt;</code>
      <code className="break-all">cairn model-gateway endpoint key &lt;name&gt;</code>
    </div>
  );
}

/** The gateway's other OpenAI-compatible endpoints. No key is listed, typed or sent here. */
export function GatewayEndpoints({ operator }: { readonly operator: boolean }): React.JSX.Element | null {
  const [open, setOpen] = useState<Open>();
  // Set at the call, so a second click before the page redraws sends nothing.
  const sending = useRef(false);
  const client = useQueryClient();
  const write = useMutation({
    mutationFn: (request: ProviderEndpointsWrite) => requestProviderEndpoints(request),
    retry: false,
    // A change made offline fails now, and is not sent when the network returns.
    networkMode: "always",
    // The list is read again whatever the change came to.
    onSettled: async () => {
      setOpen(undefined);
      await client.invalidateQueries({ queryKey });
      sending.current = false;
    },
  });
  const send = (request: ProviderEndpointsWrite) => {
    if (sending.current) return;
    sending.current = true;
    write.mutate(request);
  };
  const live = useQuery({
    queryKey,
    queryFn: ({ signal }) => requestProviderEndpoints({ balancer: "endpoints", op: "list" }, signal),
    enabled: operator,
    retry: false,
    gcTime: 0,
    refetchInterval: 60_000,
  });
  const read = live.isError ? undefined : live.data;
  // A gateway that holds no endpoints has nothing to show here.
  if (!operator || (live.data === undefined && !live.isError) || (read?.status === "unavailable" && read.reason === "not-configured")) return null;
  const endpoints = open?.endpoints ?? (read?.status === "available" ? read.endpoints : undefined);
  const failure = read?.status === "unavailable" ? reasonText[read.reason] : "Request refused";
  return (
    <section className="grid gap-2 border-t border-border py-3" aria-labelledby="endpoints-heading">
      <h3 id="endpoints-heading" className="m-0 font-semibold">Endpoints</h3>
      {write.variables === undefined || write.isPending ? null
        : <p role="status" className="m-0 text-step--1 text-ink-2">{notice(write.variables, write.data)}</p>}
      {endpoints === undefined ? <p role="status" className="m-0 text-ink-2">{failure}</p>
        : endpoints.length === 0 ? <p role="status" className="m-0 text-ink-2">No endpoints</p> : (
          <ul aria-label="Endpoints" className="m-0 grid list-none gap-2 p-0">
            {endpoints.map((endpoint) => (
              <li key={endpoint.name} className="grid gap-2 border border-border p-3">
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="min-w-0 break-all font-semibold">{endpoint.name}</span>
                  <span className="text-ink-2">{endpoint.enabled ? "On" : "Off"}</span>
                </div>
                <p className="m-0 break-all text-step--1 text-ink-2">{endpoint.baseUrl}</p>
                <p className="m-0 break-all text-step--1">{endpoint.models.join(", ")}</p>
                <EndpointActions endpoint={endpoint} open={open} pending={write.isPending} onWrite={send}
                  onOpen={(op) => setOpen(op === undefined ? undefined : { name: endpoint.name, op, endpoints })} />
              </li>
            ))}
          </ul>
        )}
      <Commands />
    </section>
  );
}
