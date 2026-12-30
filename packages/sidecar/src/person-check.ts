import { randomUUID } from "node:crypto";
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { PERSON_CHECK_CHALLENGE_MS, PERSON_CHECK_DAMAGED, PERSON_CHECK_REPAIR, PERSON_CHECK_WAIT_MS, type LocalSignInRow } from "@cairn/contract";
import { cancelWithRecoveryPermitRevoked, DamagedPersonCheckFile, openPersonCheckStore, personCheckLatchName, personCheckStatus, personDigest, PersonCheckLatchError, type PersonState } from "./person-check-store.ts";

const CHALLENGE_MS = PERSON_CHECK_CHALLENGE_MS;
const MAX_CHALLENGES_PER_SIGN_IN = 16;
const LOCAL_RP = "localhost";
const REFUSED = { outcome: "refused" } as const;
const WAITING = { outcome: "waiting" } as const;
const CLOSED = { outcome: "closed" } as const;
const NO_KEY = { outcome: "no-key" } as const;
const WRITTEN_UNCHECKED = { outcome: "written-unchecked" } as const;
const VERIFIED = { outcome: "verified" } as const;
const FIRST_KEY_SAVED = { outcome: "first-key-saved" } as const;
const REQUIRED = { outcome: "required" } as const;
// Restoring a valid copy uses the keys recorded in that copy.
const DAMAGED = { outcome: "damaged", message: PERSON_CHECK_DAMAGED } as const;
const UNAVAILABLE = { outcome: "unavailable", message: PERSON_CHECK_REPAIR } as const;

type Proof<Response> = Readonly<{ id: string; response: Response }>;
type SaveReplacement = (save: () => Promise<void>, challengeIsLive: () => boolean) => Promise<boolean>;
export type PersonCheckProof = Proof<AuthenticationResponseJSON>;
type Intent = Readonly<{ kind: "write" | "enroll" | "cancel-recovery"; action: string; content: string }>;
export type LocalCaller = Readonly<{ origin: string; signIn: string; row?: LocalSignInRow; live: () => boolean }>;
type Challenge = LocalCaller & { challenge: string; expiresAt: number; binding: string; generation: number; approved?: string };
const registration = "registration";
const replacement = "replacement";
const terminalSetup = "terminal-setup";
const enrollmentIntent = (id: string): Intent => ({ kind: "enroll", action: "add-key", content: id });
const cancellationIntent: Intent = { kind: "cancel-recovery", action: "cancel-recovery", content: "" };
const signInIntent: Intent = { kind: "write", action: "local-sign-in", content: "" };
const eventSignIn = ({ row }: LocalCaller) => row === undefined ? {} : {
  signIn: { ownerId: row.ownerId, browser: row.browser, createdAt: row.createdAt, usedAt: row.usedAt },
};

const fingerprint = (intent: Intent): string => JSON.stringify([intent.kind, intent.action, personDigest(intent.content)]);

export function openPersonChecks(path: string, now = Date.now, onDiagnostic?: (message: string) => void, withoutAuthenticator = false, webOrigin?: string) {
  const rpId = webOrigin === undefined ? LOCAL_RP : new URL(webOrigin).hostname;
  const withState = openPersonCheckStore(path, now, undefined, webOrigin === undefined ? undefined : rpId);
  const challenges = new Map<string, Challenge>();
  let generation = 0;
  const report = (error: unknown): void => onDiagnostic?.(`Person check failed (${error instanceof Error ? error.name : "unknown error"})`);
  function run<Result>(operation: (state: PersonState, save: () => Promise<void>, latchDeadline?: number) => Promise<Result>) {
    return withState(operation).catch((error: unknown) => {
      report(error);
      if (error instanceof PersonCheckLatchError) return { outcome: "unavailable", message: `Restore access to ${personCheckLatchName(webOrigin === undefined ? undefined : rpId)}, then try again.` } as const;
      return error instanceof DamagedPersonCheckFile ? { ...DAMAGED, message: error.repair ?? DAMAGED.message } : UNAVAILABLE;
    });
  }
  function remember(caller: LocalCaller, binding: string, challenge: string): string | undefined {
    for (const [id, entry] of challenges) if (now() >= entry.expiresAt) challenges.delete(id);
    if ([...challenges.values()].filter(entry => entry.signIn === caller.signIn).length >= MAX_CHALLENGES_PER_SIGN_IN || !caller.live()) return undefined;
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
    return state.keys.filter(key => key.rpId === rpId);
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
  async function ask(state: PersonState, caller: LocalCaller, intent: Intent) {
    if (!caller.live()) return REFUSED;
    if (!state.everActive) return NO_KEY;
    const keys = activeKeys(state, intent);
    if (keys.length === 0) return CLOSED;
    const options = await generateAuthenticationOptions({
      rpID: rpId, userVerification: "required", allowCredentials: keys.map(({ id }) => ({ id })), timeout: CHALLENGE_MS,
    });
    const id = remember(caller, fingerprint(intent), options.challenge);
    return id === undefined ? REFUSED : { outcome: "challenge", id, options } as const;
  }
  const question = (caller: LocalCaller, intent: Intent) => run(state => ask(state, caller, intent));
  const setupAllowed = (state: PersonState, permit: string): boolean =>
    !state.everActive && state.setup?.hash === personDigest(permit) && now() < state.setup.expiresAt;
  async function askRegistration(state: PersonState, caller: LocalCaller, binding = registration, platform = false) {
    if (!caller.live() || (state.pending !== undefined && (state.setup === undefined || now() >= state.setup.expiresAt))) return REFUSED;
    const options = await generateRegistrationOptions({
      rpName: "Cairn", rpID: rpId, userName: "Cairn operator", attestationType: "none", timeout: CHALLENGE_MS,
      authenticatorSelection: { userVerification: "required", ...(platform ? { authenticatorAttachment: "platform" as const } : {}) },
      excludeCredentials: state.keys.map(({ id }) => ({ id })),
    });
    const id = remember(caller, binding, options.challenge);
    return id === undefined ? REFUSED : { outcome: "challenge", id, options } as const;
  }
  function invalidateQuestions() {
    generation += 1;
    challenges.clear();
  }
  function markRecovery(state: PersonState, caller: LocalCaller, at: number) {
    if (state.recoveryAt !== undefined) return;
    state.recoveryAt = at;
    state.events.push({ kind: "recovery", at, ...eventSignIn(caller) });
  }
  function pendingRegistration(state: PersonState, caller: LocalCaller, key: PersonState["keys"][number], at: number, replacing: boolean) {
    if (replacing) markRecovery(state, caller, at);
    invalidateQuestions();
    state.pending = { key, activatesAt: at + PERSON_CHECK_WAIT_MS, ...eventSignIn(caller) };
    state.events.push({ kind: "registered", at, ...eventSignIn(caller) });
  }
  async function saveRegistration(save: () => Promise<void>, entry: Challenge, saveReplacement?: SaveReplacement) {
    if (saveReplacement === undefined) {
      await save();
      return VERIFIED;
    }
    if (!await saveReplacement(save, () => now() < entry.expiresAt)) return REFUSED;
    invalidateQuestions();
    return VERIFIED;
  }

  function markActive(state: PersonState, caller: LocalCaller, key: PersonState["keys"][number], at: number) {
    if (state.pending !== undefined) state.events.push({ kind: "cancelled", at, ...eventSignIn(caller) });
    if (!state.everActive) invalidateQuestions();
    state.keys.push(key);
    state.everActive = true;
    delete state.pending;
    delete state.setup;
    state.events.push({ kind: "activated", at, ...eventSignIn(caller) });
  }

  function registrationBinding(replacing: boolean, firstByTerminal: boolean): string {
    if (firstByTerminal) return terminalSetup;
    return replacing ? replacement : registration;
  }

  return {
    async signIn(caller: LocalCaller, proof: PersonCheckProof | undefined, issue: (keepHeld: boolean) => Promise<string | undefined>, hasHeld: boolean, recoveryPermitted: boolean) {
      const answer = authentication(proof);
      const allowed = await run(async (state, save) => {
        if (!caller.live()) return REFUSED;
        if (!state.everActive) return recoveryPermitted ? NO_KEY : WRITTEN_UNCHECKED;
        if (recoveryPermitted && state.pending === undefined) return CLOSED;
        if (hasHeld && answer === undefined && !recoveryPermitted) return { outcome: "held" } as const;
        if (state.pending !== undefined) return WAITING;
        if (answer === undefined) return ask(state, caller, signInIntent);
        const checked = await verify(state, caller, signInIntent, answer);
        if (checked.outcome !== "verified") return checked;
        await save();
        return VERIFIED;
      });
      if (allowed.outcome !== "held" && allowed.outcome !== "verified" && allowed.outcome !== "written-unchecked") return allowed;
      if (!caller.live() || (allowed.outcome === "verified" && (answer?.entry === undefined ||
        now() >= answer.entry.expiresAt || answer.entry.generation !== generation))) return REFUSED;
      const signIn = await issue(allowed.outcome === "held");
      return signIn === undefined ? REFUSED : { signIn };
    },
    status: (caller: LocalCaller) => run(state => Promise.resolve(caller.live() ? personCheckStatus(state, now()) : REFUSED)),
    question: (caller: LocalCaller, action: string, content: string) => run(async state => {
      if (!caller.live()) return REFUSED;
      if (!state.everActive && webOrigin !== undefined) return { outcome: "no-web-key", pending: state.pending === undefined ? undefined : { activatesAt: state.pending.activatesAt } } as const;
      if (!state.everActive && withoutAuthenticator) return { outcome: "no-authenticator" } as const;
      return ask(state, caller, { kind: "write", action, content });
    }),
    async write(caller: LocalCaller, action: string, content: string, proof: PersonCheckProof | undefined, write: (live: () => boolean) => Promise<void>) {
      const answer = authentication(proof);
      let checkedGeneration = generation;
      let activationAt: number | undefined;
      const allowed = await run(async (state, save, latchDeadline) => {
        const intent: Intent = { kind: "write", action, content };
        if (!caller.live()) return REFUSED;
        if (!state.everActive) {
          checkedGeneration = generation;
          activationAt = latchDeadline ?? state.pending?.activatesAt;
          return (withoutAuthenticator || webOrigin !== undefined) && proof === undefined ? WRITTEN_UNCHECKED : NO_KEY;
        }
        if (activeKeys(state, intent).length === 0) return CLOSED;
        const result = await verify(state, caller, intent, answer);
        if (result.outcome !== "verified") return result;
        await save();
        return VERIFIED;
      });
      if (allowed.outcome !== "verified" && allowed.outcome !== "written-unchecked") return allowed;
      const live = () => caller.live() && (allowed.outcome === "verified"
        ? answer?.entry !== undefined && now() < answer.entry.expiresAt && answer.entry.generation === generation
        : checkedGeneration === generation && (activationAt === undefined || now() < activationAt));
      if (!live()) return REFUSED;
      await write(live);
      return allowed;
    },
    webRegistration: (caller: LocalCaller) => run(state => webOrigin !== undefined && !state.everActive && state.pending === undefined
      ? askRegistration(state, caller, registration, true) : Promise.resolve(REFUSED)),
    registration: (caller: LocalCaller) => run(state => askRegistration(state, caller)),
    setupRegistration: (caller: LocalCaller, permit: string) => run(state => setupAllowed(state, permit)
      ? askRegistration(state, caller, registration, true) : Promise.resolve(REFUSED)),
    recoveryRegistration: (caller: LocalCaller, permitted: boolean) => run(async state => {
      if (!caller.live() || !permitted) return REFUSED;
      if (!state.everActive) return askRegistration(state, caller, terminalSetup, true);
      if (state.pending !== undefined) return WAITING;
      return askRegistration(state, caller, replacement);
    }),
    enrollmentQuestion: (caller: LocalCaller, registrationId: string) => question(caller, enrollmentIntent(registrationId)),
    approveEnrollment(caller: LocalCaller, registrationId: string, proof: PersonCheckProof) {
      const answer = authentication(proof);
      return run(async (state, save) => {
        const result = await verify(state, caller, enrollmentIntent(registrationId), answer);
        if (result.outcome !== "verified") return result;
        const entry = challenges.get(registrationId);
        if (entry?.binding !== registration || entry.origin !== caller.origin || entry.signIn !== caller.signIn || now() >= entry.expiresAt) return REFUSED;
        await save();
        if (!caller.live() || now() >= entry.expiresAt || answer?.entry === undefined || now() >= answer.entry.expiresAt) return REFUSED;
        entry.approved = caller.signIn;
        return VERIFIED;
      });
    },
    register(caller: LocalCaller, proof: Proof<RegistrationResponseJSON>, permit?: string, saveReplacement?: SaveReplacement, setupOnly = false) {
      const submitted = consume(proof.id);
      return run(async (state, save, latchDeadline) => {
        const replacing = saveReplacement !== undefined;
        const firstByTerminal = replacing && !state.everActive;
        const entry = match(submitted, caller, registrationBinding(replacing, firstByTerminal));
        if (entry === undefined) return REFUSED;
        const additional = state.everActive && state.recoveryAt === undefined && !replacing;
        if (additional && entry.approved !== caller.signIn) return REQUIRED;
        const immediate = webOrigin === undefined && permit !== undefined && setupAllowed(state, permit);
        if (setupOnly && !immediate) return REFUSED;
        if (state.pending !== undefined && !immediate) return REFUSED;
        const checked = await verifyRegistrationResponse({
          response: proof.response, expectedOrigin: entry.origin, expectedChallenge: entry.challenge,
          expectedRPID: rpId, requireUserVerification: true,
        }).catch((error: unknown) => {
          report(error);
          return undefined;
        });
        if (checked?.verified !== true || !caller.live() || now() >= entry.expiresAt) return REFUSED;
        if (latchDeadline !== undefined && now() >= latchDeadline) return REFUSED;
        const credential = checked.registrationInfo.credential;
        if (state.keys.some(key => key.id === credential.id && key.rpId === rpId)) return REFUSED;
        const key = { id: credential.id, rpId, publicKey: Buffer.from(credential.publicKey).toString("base64url"), counter: credential.counter };
        if (immediate && state.setup !== undefined && now() >= state.setup.expiresAt) return REFUSED;
        const registeredAt = Math.max(now(), state.events.at(-1)?.at ?? 0);
        if (additional || immediate || firstByTerminal) markActive(state, caller, key, registeredAt);
        else pendingRegistration(state, caller, key, registeredAt, replacing);
        const result = await saveRegistration(save, entry, saveReplacement);
        return firstByTerminal && result.outcome === "verified" ? FIRST_KEY_SAVED : result;
      });
    },
    recover: (caller: LocalCaller) => run(async (state, save) => {
      if (!caller.live() || !state.everActive || state.recoveryAt !== undefined) return REFUSED;
      markRecovery(state, caller, now());
      invalidateQuestions();
      await save();
      return VERIFIED;
    }),
    cancellationQuestion: (caller: LocalCaller) => question(caller, cancellationIntent),
    cancel(caller: LocalCaller, proof?: PersonCheckProof) {
      const answer = authentication(proof);
      return run(async (state, save) => {
        if (!caller.live() || (state.recoveryAt === undefined && (answer !== undefined || state.pending === undefined))) return REFUSED;
        const endingRecovery = state.recoveryAt !== undefined && (answer !== undefined || state.pending === undefined);
        if (endingRecovery) {
          const result = await verify(state, caller, cancellationIntent, answer);
          if (result.outcome !== "verified") return result;
          delete state.recoveryAt;
        }
        delete state.pending;
        state.events.push({ kind: "cancelled", at: now(), ...eventSignIn(caller) });
        if (endingRecovery) {
          await cancelWithRecoveryPermitRevoked(path, save);
          invalidateQuestions();
        } else await save();
        return VERIFIED;
      });
    },
  };
}

export type PersonChecks = ReturnType<typeof openPersonChecks>;
