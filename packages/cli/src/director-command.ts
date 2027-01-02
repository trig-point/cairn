import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { parseArgs } from "node:util";
import {
  DIRECTOR_INBOX_PROTOCOL_VERSION_MIN, directorInboxRequestSchema, validateDirectorReport, validateDirectorStatus,
  type DirectorInboxRequestMessage, type DirectorInboxResultMessage,
} from "@cairn/contract";
import { installProgressClock, installWait } from "./install-progress.ts";
import { readBody } from "./body-file.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { CALLER_PANE_REFUSALS, callerPane, createPaneCheck, loadLanePlaneEndpoint, openPlaneConnectionWithRetry, PANE_CHECK_MILLISECONDS, PlaneConnectionError, type PaneCheck } from "@cairn/host-service/plane-client";

export const DIRECTOR_USAGE = [
  "  cairn director post --kind <decision|blocked|named-result> --body-file <json> [--id <uuid>]",
  "  cairn director read",
  "  cairn director ack <id>",
  "  cairn director escalate <id>",
  "  cairn director status --body-file <json>",
  "  cairn director status --read",
  "  cairn director role set|clear <agent> [--machine <node>]",
  "  cairn director crew add|remove <name>",
  "  Run it in the session's own Herdr pane; a Claude background or moved session is refused.",
  "  Retry an unconfirmed post with its --id.",
  "  Exit 2 invalid, 3 not configured, 4 host unreachable, 5 refused, 6 not found.",
].join("\n");

const EXIT = { invalid: 2, "not-configured": 3, "host-unreachable": 4, refused: 5, "not-found": 6 };
const RESPONSE_KIND = { post: "entry", read: "unread", ack: "entry", escalate: "entry", "status-put": "status-saved", "status-read": "status" };
type Operation = DirectorInboxRequestMessage["operation"];
type Result = DirectorInboxResultMessage["result"];

class DirectorError extends Error {
  readonly code: keyof typeof EXIT;
  readonly reason: string | undefined;

  constructor(code: keyof typeof EXIT, message: string, reason?: string) {
    super(message);
    this.code = code;
    this.reason = reason;
  }
}

type DirectorIo = Readonly<{
  environment: NodeJS.ProcessEnv;
  print: (line: string) => Promise<void>;
  warn: (line: string) => void;
  deadline?: (milliseconds: number) => AbortSignal;
  checkPane?: PaneCheck;
  paneRead?: NonNullable<Parameters<typeof createPaneCheck>[1]>["read"];
  progressClock?: typeof installProgressClock;
}>;

async function jsonBody(path: string): Promise<unknown> {
  try { return JSON.parse(await readBody(path)) as unknown; }
  catch { throw new DirectorError("invalid", "Provide a readable JSON body file"); }
}

async function postOperation(kind: string, path: string, id: string): Promise<Operation> {
  const body = await jsonBody(path);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new DirectorError("invalid", "Body must be a JSON object");
  }
  if ("kind" in body && body.kind !== kind) throw new DirectorError("invalid", "Body kind must match --kind");
  const validated = validateDirectorReport({ ...body, kind }, new Date());
  if (!validated.ok) throw new DirectorError("invalid", `Invalid report field: ${validated.field}`);
  return { action: "post", id: id.toLowerCase(), body: validated.entry };
}

export async function parseOperation(args: readonly string[]): Promise<Operation> {
  const [action, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest, strict: true, allowPositionals: true, options: {
      kind: { type: "string" }, "body-file": { type: "string" }, id: { type: "string" }, read: { type: "boolean" },
    },
  });
  const bodyFile = values["body-file"];
  const [entryId] = positionals;
  if (action === "post" && values.kind !== undefined && bodyFile !== undefined && values.read === undefined && positionals.length === 0) {
    return postOperation(values.kind, bodyFile, values.id ?? randomUUID());
  }
  if (action === "status" && values.kind === undefined && values.id === undefined && positionals.length === 0) {
    if (values.read && bodyFile === undefined) return { action: "status-read" };
    if (values.read === undefined && bodyFile !== undefined) {
      const validated = validateDirectorStatus(await jsonBody(bodyFile));
      if (!validated.ok) throw new DirectorError("invalid", `Invalid status field: ${validated.field}`);
      return { action: "status-put", body: validated.entry };
    }
  }
  if (Object.keys(values).length === 0) {
    if (action === "read" && positionals.length === 0) return { action };
    if ((action === "ack" || action === "escalate") && entryId !== undefined && positionals.length === 1) {
      return { action, id: entryId.toLowerCase() };
    }
  }
  throw new DirectorError("invalid", "See cairn director --help");
}

function hostRefused(error: unknown): boolean {
  const cause = error instanceof PlaneConnectionError ? error.connectCause : undefined;
  return (cause !== undefined && "status" in cause && [401, 403].includes(cause.status))
    || (error instanceof Error && error.message.startsWith("plane refused the hello"));
}

async function exchange(request: DirectorInboxRequestMessage, io: DirectorIo, signal: AbortSignal, phase: { current: "host" | "pane" }): Promise<Exclude<Result, { kind: "error" }>> {
  const progress = { elapsed: true, heartbeat: true, signal, progress: {
    isTerminal: false, write: (line: string) => { io.warn(line.replace(/^cairn: /u, "cairn director: ").trimEnd()); },
  } };
  const progressClock = io.progressClock ?? installProgressClock;
  const connection = await installWait(progress, "connecting to the host", progressClock, async () => {
    const endpoint = await loadLanePlaneEndpoint(io.environment, signal, 4 * 1024 * 1024).catch(() => {
      signal.throwIfAborted();
      throw new DirectorError("not-configured", "Could not load the Cairn connection");
    });
    return await openPlaneConnectionWithRetry(endpoint, signal).catch((error: unknown) => {
      if (hostRefused(error)) {
        throw new DirectorError("refused", "The host refused the connection");
      }
      throw error;
    });
  });
  try {
    const ack = connection.history().find(message => message.type === "hello.ack");
    if (ack === undefined || ack.protocolVersion < DIRECTOR_INBOX_PROTOCOL_VERSION_MIN) {
      throw new DirectorError("refused", "Update the host to use the director inbox", "host-too-old");
    }
    // Last before the send, because the pane can change hands while the connection opens.
    phase.current = "pane";
    const check = async () => {
      const checkPane = io.checkPane ?? createPaneCheck(io.environment, {
        limit: () => AbortSignal.any([signal, AbortSignal.timeout(PANE_CHECK_MILLISECONDS)]),
        ...(io.paneRead === undefined ? {} : { read: io.paneRead }),
      });
      const refused = await checkPane(request.paneId);
      signal.throwIfAborted();
      return refused;
    };
    const refused = await installWait(progress, "checking the pane", progressClock, async () => {
      let result = await check();
      if (result?.refusal === "pane-unchecked" && result.cause === "parents-timed-out") result = await check();
      return result;
    });
    if (refused !== undefined) {
      if ("cause" in refused) io.warn(`cairn director: pane not checked: ${refused.cause}`);
      throw new DirectorError("invalid", CALLER_PANE_REFUSALS[refused.refusal], refused.refusal);
    }
    phase.current = "host";
    const from = connection.history().length;
    connection.send(request);
    const result = await installWait(progress, "waiting for the host", progressClock, () => connection.waitFor(message => {
      if (!("requestId" in message) || message.requestId !== request.requestId) return undefined;
      if (message.type === "error") throw new DirectorError("refused", message.message, message.code);
      return message.type === "director.inbox.result" ? message.result : undefined;
    }, signal, from));
    if (result.kind === "error") {
      const code = result.code === "not-found" ? "not-found" : "refused";
      throw new DirectorError(code, result.detail ?? (code === "not-found" ? "Entry not found" : "The host refused the request"), result.code);
    }
    if (result.kind !== RESPONSE_KIND[request.operation.action]) {
      throw new DirectorError("refused", "Unexpected reply from the host");
    }
    return result;
  } finally { connection.close("terminate"); }
}

async function contactHost(request: DirectorInboxRequestMessage, io: DirectorIo) {
  const signal = (io.deadline ?? AbortSignal.timeout)(3_000 + 2 * PANE_CHECK_MILLISECONDS);
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const phase: { current: "host" | "pane" } = { current: "host" };
  const timeout = new Promise<never>((_resolve, reject) => {
    listener = addAbortListener(signal, () => {
      if (phase.current === "pane") {
        io.warn("cairn director: pane not checked: pane-check-timed-out");
        reject(new DirectorError("invalid", CALLER_PANE_REFUSALS["pane-unchecked"], "pane-unchecked"));
      } else reject(new DirectorError("host-unreachable", "Timed out waiting for the host"));
    });
  });
  try { return await Promise.race([timeout, exchange(request, io, signal, phase)]); }
  finally {
    listener?.[Symbol.dispose]();
  }
}

async function runPlaneVerb(verb: "role" | "crew", args: readonly string[], io: DirectorIo): Promise<number> {
  const [{ runDirectorRoleCommand, RoleConnectError }, { runDirectorCrewCommand }, { connectLanePlane, LANE_PLANE_SOURCES }] = await Promise.all([
    import("./director-role-command.ts"), import("./director-crew-command.ts"), import("./lane-set-parent.ts")]);
  const notConfigured = (cause: unknown): never => { throw new RoleConnectError(EXIT["not-configured"], "Could not load the Cairn connection", { cause }); };
  const sources = { ...LANE_PLANE_SOURCES,
    readNodeId: (environment: NodeJS.ProcessEnv) => LANE_PLANE_SOURCES.readNodeId(environment).catch(notConfigured),
    loadEndpoint: (environment: NodeJS.ProcessEnv, signal: AbortSignal) => LANE_PLANE_SOURCES.loadEndpoint(environment, signal).catch(notConfigured),
    open: (...args: Parameters<typeof LANE_PLANE_SOURCES.open>) => LANE_PLANE_SOURCES.open(...args).catch((error: unknown) => {
      if (!hostRefused(error)) throw error;
      throw new RoleConnectError(EXIT.refused, "The host refused the connection", { cause: error });
    }) };
  const started = process.hrtime.bigint();
  const written: Promise<void>[] = [];
  const exitCode = await (verb === "role" ? runDirectorRoleCommand : runDirectorCrewCommand)(args, {
    environment: io.environment, warn: io.warn, checkPane: io.checkPane, print: line => { written.push(io.print(`${line}\n`)); },
    progress: { write: text => { process.stderr.write(text); }, isTerminal: process.stderr.isTTY === true },
    connect: (signal, report) => connectLanePlane(io.environment, signal, report, sources),
  });
  // The process exits on return, so a line still on its way to stdout would be lost.
  await Promise.all(written);
  await emitCommandRun("director", started, exitCode, io.environment);
  return exitCode;
}

export async function runDirectorCommand(args: readonly string[], io: DirectorIo): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    await io.print(`${DIRECTOR_USAGE}\n`);
    return 0;
  }
  if (args[0] === "role" || args[0] === "crew") return await runPlaneVerb(args[0], args.slice(1), io);
  const started = process.hrtime.bigint();
  let exitCode = 0;
  let id: string | undefined;
  let output: unknown;
  try {
    const operation = await parseOperation(args).catch((error: unknown) => {
      if (error instanceof DirectorError) throw error;
      throw new DirectorError("invalid", "See cairn director --help");
    });
    const caller = callerPane(io.environment);
    if ("refusal" in caller) throw new DirectorError("invalid", CALLER_PANE_REFUSALS[caller.refusal], caller.refusal);
    const parsed = directorInboxRequestSchema.safeParse({ type: "director.inbox.request", requestId: randomUUID(), paneId: caller.paneId, operation });
    if (!parsed.success) throw new DirectorError("invalid", "Check the pane ID and entry UUID");
    if (operation.action === "post") id = operation.id;
    output = { ok: true, result: await contactHost(parsed.data, io) };
  } catch (error) {
    const refusal = error instanceof DirectorError ? error : new DirectorError("host-unreachable", "Could not reach the host");
    const { code, message, reason } = refusal;
    exitCode = EXIT[code];
    output = { ok: false, code, message, reason, id };
    io.warn(`cairn director: ${message}`);
  }
  await io.print(`${JSON.stringify(output)}\n`);
  await emitCommandRun("director", started, exitCode, io.environment);
  return exitCode;
}
