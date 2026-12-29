import { randomUUID } from "node:crypto";
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { PERSON_CHECK_REPAIR } from "@cairn/contract";
import type { IncomingMessage } from "node:http";
import { isLiveOperator, type AccessAssertionVerifier } from "./access/index.ts";
import { openPersonCheckStore, personCheckStatus, personDigest, PERSON_CHECK_WAIT_MS, type PersonState } from "./person-check-store.ts";

const CHALLENGE_MS = 2 * 60_000;
const MAX_CHALLENGES = 128;
const LOCAL_RP = "localhost";
const REFUSED = { outcome: "refused" } as const;
const CLOSED = { outcome: "closed" } as const;
const NO_KEY = { outcome: "no-key" } as const;
const VERIFIED = { outcome: "verified" } as const;
const REQUIRED = { outcome: "required" } as const;
const UNAVAILABLE = { outcome: "unavailable", message: PERSON_CHECK_REPAIR } as const;

type Proof<Response> = Readonly<{ id: string; response: Response }>;
export type PersonCheckProof = Proof<AuthenticationResponseJSON>;
type Intent = Readonly<{ kind: "write" | "enroll" | "cancel-recovery"; action: string; content: string }>;
type LocalCaller = Readonly<{ origin: string; signIn: string; live: () => boolean }>;
type Challenge = LocalCaller & { challenge: string; expiresAt: number; binding: string; generation: number; approved?: boolean };
const registration = "registration";
const enrollmentIntent = (id: string): Intent => ({ kind: "enroll", action: "add-key", content: id });
const cancellationIntent: Intent = { kind: "cancel-recovery", action: "cancel-recovery", content: "" };
class PersonWriteError extends Error {}

const fingerprint = (intent: Intent): string => JSON.stringify([intent.kind, intent.action, personDigest(intent.content)]);

export function openPersonChecks(path: string, now = Date.now, onDiagnostic?: (message: string) => void) {
  const withState = openPersonCheckStore(path, now);
  const challenges = new Map<string, Challenge>();
  let generation = 0;
  const report = (error: unknown): void => onDiagnostic?.(`Person check failed (${error instanceof Error ? error.name : "unknown error"})`);
  function run<Result>(operation: (state: PersonState, save: () => Promise<void>) => Promise<Result>) {
    return withState(operation).catch((error: unknown) => {
      if (error instanceof PersonWriteError) throw error;
      report(error);
      return UNAVAILABLE;
    });
  }
  function remember(caller: LocalCaller, binding: string, challenge: string): string | undefined {
    for (const [id, entry] of challenges) if (now() >= entry.expiresAt) challenges.delete(id);
    if (challenges.size >= MAX_CHALLENGES || !caller.live()) return undefined;
    const id = randomUUID();
    challenges.set(id, { ...caller, binding, challenge, expiresAt: now() + CHALLENGE_MS, generation });
    return id;
  }
  function consume(id: string): Challenge | undefined {
    const entry = challenges.get(id);
    challenges.delete(id);
    return entry;
  }
  function match(entry: Challenge | undefined, caller: LocalCaller, binding: string): Challenge | undefined {
    return entry !== undefined && entry.generation === generation && entry.binding === binding && entry.signIn === caller.signIn &&
      entry.origin === caller.origin && now() < entry.expiresAt && caller.live() ? entry : undefined;
  }
  function activeKeys(state: PersonState, intent: Intent) {
    if (intent.kind === "cancel-recovery" ? state.recoveryAt === undefined : state.recoveryAt !== undefined) return [];
    return state.keys.filter(key => key.rpId === LOCAL_RP);
  }
  async function verify(state: PersonState, caller: LocalCaller, intent: Intent, answer?: { response: AuthenticationResponseJSON; entry: Challenge | undefined }) {
    if (answer === undefined) return REQUIRED;
    const entry = match(answer.entry, caller, fingerprint(intent));
    if (entry === undefined) return REFUSED;
    const key = activeKeys(state, intent).find(key => key.id === answer.response?.id);
    if (key === undefined) return REFUSED;
    try {
      const checked = await verifyAuthenticationResponse({
        response: answer.response, expectedChallenge: entry.challenge, expectedOrigin: entry.origin,
        expectedRPID: key.rpId, requireUserVerification: true,
        credential: { id: key.id, publicKey: Buffer.from(key.publicKey, "base64url"), counter: key.counter },
      });
      if (!checked.verified || !caller.live() || now() >= entry.expiresAt) return REFUSED;
      key.counter = checked.authenticationInfo.newCounter;
      return VERIFIED;
    } catch (error) {
      report(error);
      return REFUSED;
    }
  }
  function authentication(proof: PersonCheckProof | undefined) {
    return proof === undefined ? undefined : { response: proof.response, entry: consume(proof.id) };
  }
  function question(caller: LocalCaller, intent: Intent) {
    return run(async state => {
      if (!caller.live()) return REFUSED;
      if (!state.everActive) return NO_KEY;
      const keys = activeKeys(state, intent);
      if (keys.length === 0) return CLOSED;
      const options = await generateAuthenticationOptions({
        rpID: LOCAL_RP, userVerification: "required", allowCredentials: keys.map(({ id }) => ({ id })), timeout: CHALLENGE_MS,
      });
      const id = remember(caller, fingerprint(intent), options.challenge);
      return id === undefined ? REFUSED : { outcome: "challenge", id, options } as const;
    });
  }

  return {
    status: (caller: LocalCaller) => run(state => Promise.resolve(caller.live() ? personCheckStatus(state, now()) : REFUSED)),
    question: (caller: LocalCaller, action: string, content: string) => question(caller, { kind: "write", action, content }),
    write(caller: LocalCaller, action: string, content: string, proof: PersonCheckProof | undefined, write: () => Promise<void>) {
      const answer = authentication(proof);
      const perform = async () => {
        try { await write(); }
        catch (cause) { throw new PersonWriteError("Guarded write failed", { cause }); }
      };
      return run(async (state, save) => {
        const intent: Intent = { kind: "write", action, content };
        if (!caller.live()) return REFUSED;
        if (!state.everActive) { await perform(); return NO_KEY; }
        if (activeKeys(state, intent).length === 0) return CLOSED;
        const result = await verify(state, caller, intent, answer);
        if (result.outcome !== "verified") return result;
        await save();
        if (!caller.live()) return REFUSED;
        await perform();
        return VERIFIED;
      });
    },
    registration: (caller: LocalCaller) => run(async state => {
      if (!caller.live() || state.pending !== undefined) return REFUSED;
      const options = await generateRegistrationOptions({
        rpName: "Cairn", rpID: LOCAL_RP, userName: "Cairn operator", attestationType: "none", timeout: CHALLENGE_MS,
        authenticatorSelection: { userVerification: "required" }, excludeCredentials: state.keys.map(({ id }) => ({ id })),
      });
      const id = remember(caller, registration, options.challenge);
      return id === undefined ? REFUSED : { outcome: "challenge", id, options } as const;
    }),
    enrollmentQuestion: (caller: LocalCaller, registrationId: string) => question(caller, enrollmentIntent(registrationId)),
    approveEnrollment(caller: LocalCaller, registrationId: string, proof: PersonCheckProof) {
      const answer = authentication(proof);
      return run(async (state, save) => {
        const result = await verify(state, caller, enrollmentIntent(registrationId), answer);
        if (result.outcome !== "verified") return result;
        const entry = challenges.get(registrationId);
        if (entry?.binding !== registration || entry.origin !== caller.origin || now() >= entry.expiresAt) return REFUSED;
        await save();
        if (!caller.live()) return REFUSED;
        entry.approved = true;
        return VERIFIED;
      });
    },
    register(caller: LocalCaller, proof: Proof<RegistrationResponseJSON>, permit?: string) {
      const submitted = consume(proof.id);
      return run(async (state, save) => {
        const entry = match(submitted, caller, registration);
        if (entry === undefined || state.pending !== undefined) return REFUSED;
        const additional = state.everActive && state.recoveryAt === undefined;
        if (additional && entry.approved !== true) return REQUIRED;
        const immediate = !state.everActive && permit !== undefined && state.setup?.hash === personDigest(permit) && now() < state.setup.expiresAt;
        if (immediate) { delete state.setup; await save(); }
        try {
          const checked = await verifyRegistrationResponse({
            response: proof.response, expectedOrigin: entry.origin, expectedChallenge: entry.challenge,
            expectedRPID: LOCAL_RP, requireUserVerification: true,
          });
          if (!checked.verified || !caller.live() || now() >= entry.expiresAt) return REFUSED;
          const credential = checked.registrationInfo.credential;
          if (state.keys.some(key => key.id === credential.id && key.rpId === LOCAL_RP)) return REFUSED;
          const key = { id: credential.id, rpId: LOCAL_RP, publicKey: Buffer.from(credential.publicKey).toString("base64url"), counter: credential.counter };
          const registeredAt = Math.max(now(), state.events.at(-1)?.at ?? 0);
          if (additional || immediate) {
            state.keys.push(key);
            state.everActive = true;
            state.events.push({ kind: "activated", at: registeredAt });
          } else {
            state.pending = { key, activatesAt: registeredAt + PERSON_CHECK_WAIT_MS };
            state.events.push({ kind: "registered", at: registeredAt });
          }
          delete state.setup;
        } catch (error) {
          report(error);
          return REFUSED;
        }
        await save();
        return VERIFIED;
      });
    },
    recover: (caller: LocalCaller) => run(async (state, save) => {
      if (!caller.live() || !state.everActive || state.recoveryAt !== undefined) return REFUSED;
      state.recoveryAt = now();
      state.events.push({ kind: "recovery", at: state.recoveryAt });
      await save();
      generation += 1;
      challenges.clear();
      return VERIFIED;
    }),
    cancellationQuestion: (caller: LocalCaller) => question(caller, cancellationIntent),
    cancel(caller: LocalCaller, proof?: PersonCheckProof) {
      const answer = authentication(proof);
      return run(async (state, save) => {
        if (!caller.live() || (state.recoveryAt === undefined && state.pending === undefined)) return REFUSED;
        if (state.recoveryAt !== undefined) {
          const result = await verify(state, caller, cancellationIntent, answer);
          if (result.outcome !== "verified") return result;
        }
        delete state.pending;
        delete state.recoveryAt;
        state.events.push({ kind: "cancelled", at: now() });
        await save();
        generation += 1;
        challenges.clear();
        return VERIFIED;
      });
    },
  };
}

export type PersonChecks = ReturnType<typeof openPersonChecks>;

export async function localPersonCaller(request: IncomingMessage, verifier: AccessAssertionVerifier | undefined): Promise<LocalCaller | undefined> {
  const origin = request.headers.origin;
  if (request.headers.authorization !== undefined || origin === undefined || verifier?.ownOrigin?.() !== origin) return undefined;
  const identity = await verifier.verify(request.headers);
  const access = identity.kind === "identity" ? identity.operatorAccess : undefined;
  if (access?.localOwnerId === undefined || !isLiveOperator({ operatorAccess: access })) return undefined;
  return { origin, signIn: access.localOwnerId, live: () => verifier.ownOrigin?.() === origin && isLiveOperator({ operatorAccess: access }) };
}

/** Run the guarded write under the caller's domain lock, using the same validated content as the question. */
export async function requirePersonFor(
  request: IncomingMessage, verifier: AccessAssertionVerifier | undefined, action: string, content: string,
  proof: PersonCheckProof | undefined, write: () => Promise<void>,
) {
  if (verifier === undefined || request.headers.authorization !== undefined) return REFUSED;
  if (verifier.localSignIn !== true) {
    const identity = await verifier.verify(request.headers);
    if (identity.kind !== "identity" || identity.operatorAccess?.assertion === undefined ||
      !isLiveOperator({ operatorAccess: identity.operatorAccess })) return REFUSED;
    await write();
    return VERIFIED;
  }
  const caller = await localPersonCaller(request, verifier);
  if (caller === undefined || verifier.personChecks === undefined) return REFUSED;
  return verifier.personChecks.write(caller, action, content, proof, write);
}
