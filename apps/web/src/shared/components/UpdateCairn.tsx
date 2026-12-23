import { useState } from "react";

import type { UpdateCommands } from "../fleet/updateCommand.ts";

const SYSTEMS = [["macos", "macOS"], ["windows", "Windows"]] as const;

type CopyResult =
  | Readonly<{ system: keyof UpdateCommands; failed: boolean }>
  | null;

export const DOWNLOAD_MISSING = "Download missing? Update the host, then copy again.";

/** Copy buttons for one machine's update command. */
export function UpdateCairn({ commands }: Readonly<{ commands: UpdateCommands }>): React.JSX.Element {
  const [result, setResult] = useState<CopyResult>(null);
  const copy = async (system: keyof UpdateCommands): Promise<void> => {
    try {
      await navigator.clipboard.writeText(commands[system]);
      setResult({ system, failed: false });
    } catch (error: unknown) {
      console.error("Copying the update command failed", error);
      setResult({ system, failed: true });
    }
  };
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      Copy Cairn update command:
      {SYSTEMS.map(([system, label]) => {
        const shown = result?.system === system ? result : undefined;
        return (
          <button key={system} type="button" data-update-system={system} onClick={() => void copy(system)}>
            {label}{shown === undefined ? "" : shown.failed ? ": Copy failed" : ": Copied"}
          </button>
        );
      })}
    </span>
  );
}
