/**
 * The verdict a caller returns at the daemon write boundary. It lives apart from the client and
 * from any one caller because both input and kill fence on the same lease at the same instant,
 * and a type owned by either of them would make the two import each other.
 */
export type DaemonAdmissionVerdict =
  | { readonly kind: "ok" }
  | { readonly kind: "no-lease" }
  | { readonly kind: "stale-owner"; readonly ownerId: string; readonly epoch: number }
  | { readonly kind: "not-found" }
  | { readonly kind: "moved"; readonly paneId: string };

export type DaemonAdmissionValidator = Readonly<{
  admit(): DaemonAdmissionVerdict;
}>;
