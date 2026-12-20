import { ATOMIC_DIRECTORY_SOURCE } from "./windows-atomic-directory.ts";
import { ATOMIC_STAGING_SOURCE } from "./windows-atomic-staging.ts";

export const ATOMIC_LAUNCHER_SOURCE = String.raw`public static class CairnAtomicLauncher {
  public static int Main(string[] arguments) {
    if (arguments.Length == 7 && arguments[0] == "guardian") return CairnAtomicSession.GuardianMain(arguments);
    if (arguments.Length == 9 && arguments[0] == "supervisor") return CairnAtomicSession.SupervisorMain(arguments);
    return CairnAtomicGuardian.Main(arguments);
  }
}
${ATOMIC_DIRECTORY_SOURCE}
${ATOMIC_STAGING_SOURCE}`;
