import type { LaneCopyActionPayload, LaneCopyActionResult } from "@cairn/contract/fleet";
import { LaneCopyRefusal, type LaneCopies } from "./lane-copies.ts";

type Machine = Readonly<{
  signal: AbortSignal;
  /** Why the folder cannot be removed: an agent may have started, or a terminal is open in it. */
  inUse: (root: string) => Promise<string | undefined>;
  trustCodex: (folder: string) => Promise<boolean>;
  onRefusal: (line: string, cause: unknown) => void;
}>;

export async function runLaneCopyAction(copies: LaneCopies, payload: LaneCopyActionPayload, machine: Machine): Promise<LaneCopyActionResult> {
  try {
    if (payload.op === "remove") {
      const removed = await copies.remove(payload.attemptId, machine.inUse);
      return removed.removed ? { kind: "removed" } : { kind: "kept", line: removed.kept };
    }
    const made = await copies.make({ ...payload, folder: payload.workingDirectory }, machine.signal, machine.inUse);
    if (made.kind === "as-today") return made;
    const { root, startFolder, mainCheckout, branch } = made.copy;
    // Written before the profile check that workspace.create runs on this folder.
    if (payload.kind === "codex" && !await machine.trustCodex(startFolder)) {
      return { kind: "refused", line: "Codex trust for the copy could not be written." };
    }
    return { kind: "copy", root, startFolder, mainCheckout, branch };
  } catch (error) {
    const failed = payload.op === "remove" ? "Could not take the copy away." : "Could not make the lane's own copy.";
    const line = error instanceof LaneCopyRefusal ? error.message : failed;
    machine.onRefusal(line, error);
    return { kind: "refused", line };
  }
}
