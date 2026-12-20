export class SigningRefusal extends Error {
  public readonly code: string;
  public readonly detail: string;
  public readonly createdIdentity: Readonly<{ hash: string; keychain: string }> | undefined;
  public readonly signedFileInstalled: boolean;
  public readonly changes: string | undefined;
  public readonly pendingCreation: boolean;
  public constructor(code: string, detail = "", createdIdentity?: Readonly<{ hash: string; keychain: string }>, signedFileInstalled = false, changes?: string, pendingCreation = false) {
    super(detail.length === 0 ? code : `${code} ${detail}`);
    this.name = "SigningRefusal";
    this.code = code;
    this.detail = detail;
    this.createdIdentity = createdIdentity;
    this.signedFileInstalled = signedFileInstalled;
    this.changes = changes;
    this.pendingCreation = pendingCreation;
  }
}

export class SigningInterrupted extends Error {
  readonly signal: "SIGINT" | "SIGTERM" | "SIGHUP";
  constructor(signal: SigningInterrupted["signal"]) { super(signal); this.signal = signal; }
}

export const RESTART_NOTICE = "The Screen Recording grant applies only after the herdr server restarts. Restarting herdr ends every pane, so restart it yourself when no pane is doing work; cairn sign-herdr never restarts herdr.";
export const UPGRADE_NOTICE = "Run after the upgrade finishes. Do not overlap herdr update with this command. The signer lock excludes other signers, not the updater; the final target check is best-effort.";

export function manualSigningSteps(code: string): string {
  if (code === "signing-busy") return "Wait for the named process to exit. Keep the pending files.";
  if (code === "signing-pending") return "Run cairn sign-herdr --discard-pending to clear the pending identity.";
  if (code === "swap-pending") return "Keep the swap marker and files. Signing is blocked pending binary repair.";
  if (code === "signing-interrupted") return "Keep any pending marker for recovery.";
  if (code === "identity-incomplete") return "Keep the named pending state and check that the target and login keychain match the original run.";
  if (code === "identity-key-uncomparable") return "Cairn cannot read RSA-PSS keys. Delete the pending certificate and its private key in Keychain Access, then rerun cairn sign-herdr --discard-pending.";
  if (code === "identity-trust-remains") return "Remove the user trust setting for the named SHA-1 (see Troubleshooting, Herdr signing), then rerun cairn sign-herdr --discard-pending.";
  if (code === "identity-fragment") return "Keep the certificate or key fragment in place. Check its fingerprint and keychain before attempting recovery.";
  if (code === "identity-creation-not-admitted") return "Creation awaits the printed tester-account proofs. In Keychain Access, use Certificate Assistant to create a local code-signing certificate named herdr local code signing in this account's existing login keychain. Inspect its matching private key's access for /usr/bin/codesign; do not authorize all applications or change trust. The login password may be needed. After manual unlock/access repair, list with /usr/bin/security find-identity -p codesigning, then retry cairn sign-herdr --herdr <absolute path>.";
  if (code === "identity-adoption-not-admitted" || code === "identity-discovery-not-admitted") return "Run the tester-account probe kit and resolve the printed missing proof before retrying. Keychain status alone cannot prove that codesign is authorized for this exact key.";
  if (code.includes("locked") || code === "identity-discovery-incomplete") return "Open Keychain Access and manually unlock the named keychain only if its password is known. Otherwise recover access using macOS keychain recovery guidance. Resetting can lose stored secrets and is outside this command. Never replace an unseen identity.";
  if (code === "identity-key-authorization-required" || code === "identity-signing-unusable") return "In Keychain Access inspect the exact certificate/private key and manually confirm access for /usr/bin/codesign, then retry. Do not authorize all applications or change another key's access.";
  if (code.startsWith("keychain-password-")) return "Run interactively as the account owner if the login password is known. Never put a password in argv, environment or shell history. Otherwise complete creation/access manually in Keychain Access.";
  if (code === "identity-ambiguous") return "Inspect the listed keychains and certificate hashes in Keychain Access and choose one deliberately. Changing an identity can require a fresh Screen Recording grant.";
  if (code === "herdr-signature-invalid") return "The installed binary's signature does not verify, so it may be damaged or modified. Reinstall herdr from its normal source and rerun; this command never re-signs it.";
  if (code === "herdr-has-developer-signature" || code === "herdr-signature-unsupported") return "Keep the existing signature. Inspect the unsupported signature metadata or use vendor guidance; never silently strip entitlements.";
  if (code === "tool-hung") return "Inspect and dismiss any unexpected macOS dialog and inspect the named pending operation. Retry only after access is resolved; a timeout is a failure.";
  if (code === "binary-changed-during-signing") return "Finish the upgrade, verify the absolute service path and rerun. The signer lock cannot coordinate an independent updater.";
  if (code === "rollback-preparation-failed" || code === "binary-swap-failed" || code === "signed-cleanup-failed") return "Inspect the printed installed, rollback and pending paths before repair. Remove only recorded leftovers when no signer/updater is active; do not blindly restore or rerun creation.";
  if (code === "unsupported-platform" || code === "signing-account-unusable" || code.startsWith("herdr-path-")) return "Run as the service's account on macOS with its absolute herdr path. Repair ownership and permissions through the normal installer, without sudo signing.";
  return "Inspect the named keychain, exact certificate/key, dates and account access in Keychain Access. Repair deliberately and retry; a renewed certificate can require fresh Screen Recording approval. Failed or unknown reads are never usable state.";
}

export function formatSigningRefusal(refusal: SigningRefusal, changes = refusal.changes ?? (refusal.signedFileInstalled ? "Signed binary installed." : "Installed binary and keychains unchanged.")): string {
  if (refusal.createdIdentity !== undefined) {
    const identity = refusal.createdIdentity;
    // The installed binary needs its signing identity even when cleanup fails.
    const identityChanges = refusal.signedFileInstalled
      ? `Identity now signs herdr: SHA-1=${identity.hash} keychain=${identity.keychain}\nKeep this certificate and its matching private key.`
      : `Identity created and left in place: SHA-1=${identity.hash} keychain=${identity.keychain}\nTo remove it, match this SHA-1 in Keychain Access.\nDelete that certificate and its matching private key.`;
    changes = refusal.changes === undefined ? identityChanges : `${changes}\n${identityChanges}`;
  }
  return `${refusal.message}\n${manualSigningSteps(refusal.pendingCreation ? "signing-pending" : refusal.code)}\n${changes}`;
}
