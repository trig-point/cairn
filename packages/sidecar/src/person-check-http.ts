import type { IncomingMessage } from "node:http";
import { isLiveOperator, type AccessAssertionVerifier } from "./access/index.ts";
import type { LocalCaller, PersonCheckProof } from "./person-check.ts";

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
  if (verifier === undefined || request.headers.authorization !== undefined) return { outcome: "refused" } as const;
  if (verifier.localSignIn !== true) {
    const identity = await verifier.verify(request.headers);
    if (identity.kind !== "identity" || identity.operatorAccess?.assertion === undefined ||
      !isLiveOperator({ operatorAccess: identity.operatorAccess })) return { outcome: "refused" } as const;
    await write();
    return { outcome: "verified" } as const;
  }
  const caller = await localPersonCaller(request, verifier);
  if (caller === undefined || verifier.personChecks === undefined) return { outcome: "refused" } as const;
  return verifier.personChecks.write(caller, action, content, proof, write);
}
