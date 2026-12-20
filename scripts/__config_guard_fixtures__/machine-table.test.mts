/**
 * A fleet registry written as a literal instead of resolved through the config module. Every row's
 * credential path is a machine-specific fact, so a table like this hardcodes one operator's
 * machines into the source.
 */
export const illegalMachineTable = [
  { nodeId: "node-b", credentialPath: "/Users/config-guard-fixture/.config/cairn/node-b.json" },
] as const;
