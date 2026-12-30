import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { CHANGE_GITHUB_APP, END_DESIGN_DECISION, LIFT_STOP, SWITCH_START_STOPS, PERSON_CHECK_PROOF_HEADER, PERSON_CHECK_UNCHANGED, PERSON_CHECK_PATH, PERSON_CHECK_PROOF_MAX, PERSON_CHECK_REPAIR, LOCAL_SIGN_IN_COMMAND, PERSON_CHECK_RECOVERY_FLAG, SAVE_PROVIDER_KEY, SWITCH_CORPUS_APPROVAL, personCheckContent } from "@cairn/contract";
import { isLiveOperator, type AccessAssertionVerifier, type VerifiedOperatorAccess } from "./access/index.ts";
import { readSettingsJson, replySettings, savesFromPage, verifySettingsOperator } from "./settings-http.ts";
import { directLoopbackRequest } from "./lane-count-http.ts";
import type { LocalCaller, PersonCheckProof, PersonChecks } from "./person-check.ts";

const actions = new Set([SAVE_PROVIDER_KEY, SWITCH_CORPUS_APPROVAL, LIFT_STOP, SWITCH_START_STOPS, CHANGE_GITHUB_APP, END_DESIGN_DECISION]);
export const personWriteRefusal = { error: PERSON_CHECK_UNCHANGED };
export function checkPersonRequest(request: IncomingMessage, verifier: AccessAssertionVerifier | undefined, action: string,
  fields: object, write: Parameters<PersonWriteCheck>[3], allowedOrigins?: readonly string[]) {
  const header = request.headers[PERSON_CHECK_PROOF_HEADER];
  const proof = parsePersonProof(typeof header === "string" ? header : undefined);
  return header !== undefined && proof === undefined ? Promise.resolve({ outcome: "refused" } as const)
    : requirePersonFor(request, verifier, action, personCheckContentDigest(fields), proof, write, allowedOrigins);
}

export function webPersonCaller(origin: string | undefined, access: VerifiedOperatorAccess | undefined,
  verifier: AccessAssertionVerifier | undefined, current = () => true): LocalCaller | undefined {
  if (origin === undefined || verifier?.personWebOrigin !== origin || access?.assertion === undefined) return undefined;
  return { origin, signIn: createHash("sha256").update(access.assertion).digest("hex"),
    live: () => current() && isLiveOperator({ operatorAccess: access }) };
}

async function pagePersonCaller(request: IncomingMessage, verifier: AccessAssertionVerifier | undefined) {
  if (verifier?.localSignIn === true) return localPersonCaller(request, verifier);
  if (request.headers.authorization !== undefined || verifier?.personWebOrigin !== request.headers.origin || verifier === undefined) return undefined;
  const identity = await verifier.verify(request.headers);
  return webPersonCaller(request.headers.origin, identity.kind === "identity" ? identity.operatorAccess : undefined, verifier);
}

type Answer = Readonly<{ id: string; response: object }>;
export const personCheckContentDigest = (fields: object): string => createHash("sha256").update(personCheckContent(fields)).digest("hex");
export type PersonWriteCheck = (action: string, content: string, proof: PersonCheckProof | undefined, write: (live: () => boolean) => Promise<void>)
  => ReturnType<typeof requirePersonForCaller>;
function readAnswer(value: unknown): Answer | undefined {
  const proof = value as Partial<Answer> | null;
  return typeof proof?.id === "string" && typeof proof.response === "object" && proof.response !== null ? proof as Answer : undefined;
}

export function parsePersonProof(value: string | undefined): PersonCheckProof | undefined {
  if (value === undefined || value.length > PERSON_CHECK_PROOF_MAX) return undefined;
  try {
    return readAnswer(JSON.parse(value)) as PersonCheckProof | undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function personCheckCompleted(result: { outcome: string }): boolean {
  return result.outcome === "verified" || result.outcome === "written-unchecked";
}

export function requirePersonForCaller(
  checks: PersonChecks | undefined, caller: LocalCaller | undefined, action: string, content: string,
  proof: PersonCheckProof | undefined, write: (live: () => boolean) => Promise<void>,
) {
  return checks === undefined || caller === undefined ? Promise.resolve({ outcome: "refused" } as const)
    : checks.write(caller, action, content, proof, write);
}

export async function localPersonCaller(request: IncomingMessage, verifier: AccessAssertionVerifier | undefined): Promise<LocalCaller | undefined> {
  const origin = request.headers.origin;
  if (request.headers.authorization !== undefined || origin === undefined || verifier?.ownOrigin?.() !== origin) return undefined;
  const identity = await verifier.verify(request.headers);
  const access = identity.kind === "identity" ? identity.operatorAccess : undefined;
  if (access?.localOwnerId === undefined || !isLiveOperator({ operatorAccess: access })) return undefined;
  const row = verifier.localSignInRow?.(access.localOwnerId);
  return { origin, signIn: access.localOwnerId, ...(row === undefined ? {} : { row }), live: () => verifier.ownOrigin?.() === origin && isLiveOperator({ operatorAccess: access }) };
}

/** Under the caller's write lock, treat verified and written-unchecked as completed writes; surface every other outcome without writing. */
export async function requirePersonFor(
  request: IncomingMessage, verifier: AccessAssertionVerifier | undefined, action: string, content: string,
  proof: PersonCheckProof | undefined, write: (live: () => boolean) => Promise<void>, allowedOrigins: readonly string[] = [],
) {
  if (verifier === undefined || request.headers.authorization !== undefined) return { outcome: "refused" } as const;
  if (verifier.localSignIn !== true && verifier.personWebOrigin === undefined) {
    const live = await verifySettingsOperator(request, verifier);
    const configured = request.headers.origin?.startsWith("https://") === true ? allowedOrigins : [];
    if (!await savesFromPage(request, configured, verifier) || !live()) return { outcome: "refused" } as const;
    await write(live);
    return { outcome: "verified" } as const;
  }
  const caller = await pagePersonCaller(request, verifier);
  return requirePersonForCaller(verifier.personChecks, caller, action, content, proof, write);
}

export function servePersonCheck(
  request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined, local: boolean,
  report: ((message: string) => void) | undefined,
): boolean {
  if (request.url !== PERSON_CHECK_PATH) return false;
  const refused = () => replySettings(response, 403, { outcome: "refused" });
  void (async () => {
    if (request.method !== "POST") return refused();
    if (!local && verifier?.personWebOrigin === undefined) return replySettings(response, 200, { outcome: "not-local" });
    if (local && !directLoopbackRequest(request, { originCheckedSeparately: true })) return refused();
    const caller = await pagePersonCaller(request, verifier);
    const checks = verifier?.personChecks;
    if (caller === undefined || checks === undefined) return refused();
    const body = await readSettingsJson(request, 16 * 1024) as {
      action?: unknown; content?: unknown; permit?: unknown; proof?: unknown;
    } | null | undefined;
    if (!local && body?.action === "register-web-key") {
      const proof = readAnswer(body.proof) as Parameters<PersonChecks["register"]>[1] | undefined;
      if (body.proof !== undefined && proof === undefined) return refused();
      return replySettings(response, 200, proof === undefined
        ? await checks.webRegistration(caller) : await checks.register(caller, proof));
    }
    if (local && typeof body?.permit === "string" && body.permit.length <= 128) {
      const proof = readAnswer(body.proof) as Parameters<PersonChecks["register"]>[1] | undefined;
      if (body.proof !== undefined && proof === undefined) return refused();
      const result = proof === undefined ? await checks.setupRegistration(caller, body.permit)
        : await checks.register(caller, proof, body.permit, undefined, true);
      return replySettings(response, 200, result);
    }
    if ((typeof body?.action !== "string" || !actions.has(body.action))
      || typeof body.content !== "string" || !/^[a-f0-9]{64}$/u.test(body.content)) return refused();
    const question = await checks.question(caller, body.action, body.content);
    replySettings(response, 200, local && question.outcome === "closed"
      ? { ...question, message: `Run ${LOCAL_SIGN_IN_COMMAND} ${PERSON_CHECK_RECOVERY_FLAG} to replace your key.` } : question);
  })().catch((error: unknown) => {
    report?.(`Person check request failed (${error instanceof Error ? error.name : "unknown error"})`);
    if (!response.headersSent && !response.destroyed) replySettings(response, 503, { outcome: "unavailable", message: PERSON_CHECK_REPAIR });
  });
  return true;
}
