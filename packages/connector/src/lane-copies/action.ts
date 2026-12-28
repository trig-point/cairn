import type { LaneCopyActionPayload, LaneCopyActionResult } from "@cairn/contract/fleet";
import { LaneCopyRefusal, type LaneCopies } from "./lane-copies.ts";

type Machine = Readonly<{
  signal: AbortSignal;
  /** Why the folder cannot be removed: an agent may have started, or a terminal is open in it. */
  inUse: (root: string) => Promise<string | undefined>;
  trustCodex: (folder: string) => Promise<boolean>;
  onRefusal: (line: string, cause: unknown) => void;
}>;

// A reason ending in a colon is a whole line that only needs the folder.
const keptLine = (kept: string, root: string): string => ` ${kept.endsWith(":") ? "" : "Own copy kept: "}${kept} ${root}`;

export async function runLaneCopyAction(copies: LaneCopies, payload: LaneCopyActionPayload, machine: Machine): Promise<LaneCopyActionResult> {
  // Once the last look has passed a folder may be gone, so no later answer may read as "nothing happened".
  let cleared = false;
  const inUse = async (root: string) => {
    const reason = await machine.inUse(root);
    cleared ||= reason === undefined;
    return reason;
  };
  try {
    if (payload.op === "remove") {
      const removed = await copies.remove(payload.attemptId, inUse, machine.signal);
      return removed.removed ? { kind: "removed" } : { kind: "kept", line: removed.kept, folder: removed.root };
    }
    const made = await copies.make({ ...payload, folder: payload.workingDirectory }, machine.signal, inUse);
    if (made.kind === "as-today") return made;
    const { root, startFolder, mainCheckout, branch } = made.copy;
    // Written before the profile check that workspace.create runs on this folder.
    if (payload.kind === "codex" && !await machine.trustCodex(startFolder)) {
      // Nothing will start in it, so it goes before the start is refused.
      // A removal that fails must not take the reason's place.
      let stayed = ` Own copy may remain: ${root}`;
      try {
        const removed = await copies.remove(payload.attemptId, inUse, machine.signal);
        stayed = removed.removed ? "" : keptLine(removed.kept, root);
      } catch (error) { machine.onRefusal("Could not take the copy away.", error); }
      return { kind: "refused", line: `Codex trust for the copy could not be written.${stayed}` };
    }
    // The list is only for the answer, so one that cannot be read does not refuse the start.
    let others: readonly string[] = [];
    try { others = await copies.others(made.copy, machine.signal, machine.onRefusal); }
    catch (error) { machine.onRefusal("Could not list the other copies.", error); }
    return { kind: "copy", root, startFolder, mainCheckout, branch, others };
  } catch (error) {
    const failed = payload.op === "remove" ? "Could not take the copy away." : "Could not make the lane's own copy.";
    const line = error instanceof LaneCopyRefusal ? error.message : failed;
    machine.onRefusal(line, error);
    if (cleared) throw error;
    return { kind: "refused", line };
  }
}
