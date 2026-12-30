import type { IncomingMessage } from "node:http";
import { isLiveOperator, type AccessAssertionVerifier } from "./access/index.ts";
import { savesFromPage, verifySettingsOperator } from "./settings-http.ts";
import type { LocalCaller, PersonCheckProof } from "./person-check.ts";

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
  proof: PersonCheckProof | undefined, write: () => Promise<void>, allowedOrigins: readonly string[] = [],
) {
  if (verifier === undefined || request.headers.authorization !== undefined) return { outcome: "refused" } as const;
  if (verifier.localSignIn !== true) {
    const live = await verifySettingsOperator(request, verifier);
    const configured = request.headers.origin?.startsWith("https://") === true ? allowedOrigins : [];
    if (!await savesFromPage(request, configured, verifier) || !live()) return { outcome: "refused" } as const;
    await write();
    return { outcome: "verified" } as const;
  }
  const caller = await localPersonCaller(request, verifier);
  if (caller === undefined || verifier.personChecks === undefined) return { outcome: "refused" } as const;
  return verifier.personChecks.write(caller, action, content, proof, write);
}
