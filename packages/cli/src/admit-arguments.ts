import { parseArgs } from "node:util";
import { fleetCrewIdSchema, fleetNodeRoleSchema, validInstallerNodeId, type FleetNodeRole } from "@cairn/contract/fleet";
export { validInstallerNodeId } from "@cairn/contract/fleet";

export type AdmitRequest = Readonly<{ nodeId: string; secret: string; reviewResearchHost: string; runBudgetMilliseconds?: number; role?: FleetNodeRole; crew?: string }>;
const admitInputKeys = new Set(["nodeId", "secret", "reviewResearchHost", "runBudgetMilliseconds", "role", "crew"]);
export class AdmitUsageError extends Error {
  public constructor(message: string) { super(message); this.name = "AdmitUsageError"; }
}

export async function readAdmitInput(input: AsyncIterable<string | Uint8Array>): Promise<AdmitRequest> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of input) {
      const buffer = Buffer.from(chunk);
      bytes += buffer.byteLength;
      if (bytes > 4_096) throw new AdmitUsageError("Invalid admission request");
      chunks.push(buffer);
    }
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (typeof value !== "object" || value === null || Object.keys(value).some((key) => !admitInputKeys.has(key))
      || !("nodeId" in value)
      || !("secret" in value)
      || !("reviewResearchHost" in value)
      || typeof value.nodeId !== "string"
      || typeof value.secret !== "string"
      || typeof value.reviewResearchHost !== "string"
      || ("runBudgetMilliseconds" in value && (typeof value.runBudgetMilliseconds !== "number"
        || !Number.isSafeInteger(value.runBudgetMilliseconds) || value.runBudgetMilliseconds <= 0 || value.runBudgetMilliseconds > 2_147_483_647))) {
      throw new AdmitUsageError("Invalid admission request");
    }
    const request = parseAdmitArguments(["--review-research-host", value.reviewResearchHost, "--", value.nodeId, value.secret]);
    const role = fleetNodeRoleSchema.optional().parse("role" in value ? value.role : undefined);
    const crew = fleetCrewIdSchema.optional().parse("crew" in value ? value.crew : undefined);
    return {
      ...request,
      ...(role === undefined ? {} : { role }),
      ...(crew === undefined ? {} : { crew }),
      ...("runBudgetMilliseconds" in value ? { runBudgetMilliseconds: value.runBudgetMilliseconds as number } : {}),
    };
  } catch {
    throw new AdmitUsageError("Invalid admission request");
  }
}

export function parseAdmitArguments(args: readonly string[]): AdmitRequest {
  const separator = args.indexOf("--");
  if (separator < 0) throw new AdmitUsageError("admit requires flags, --, then exactly a member node and credential");
  const positionals = args.slice(separator + 1);
  if (positionals.length !== 2) throw new AdmitUsageError("admit requires exactly two positions after --: member node and credential");
  let reviewResearchHost: string | undefined;
  try {
    const { values } = parseArgs({ args: [...args.slice(0, separator)], strict: true, allowPositionals: false, options: { "review-research-host": { type: "string" } } });
    reviewResearchHost = values["review-research-host"];
  } catch { throw new AdmitUsageError("admit accepts only --review-research-host before --"); }
  if (reviewResearchHost === undefined || !validInstallerNodeId(reviewResearchHost)) throw new AdmitUsageError("admit requires a valid --review-research-host");
  const [nodeId, secret] = positionals;
  if (nodeId === undefined || !validInstallerNodeId(nodeId)) throw new AdmitUsageError("admit member-node position is invalid");
  if (secret === undefined || Buffer.byteLength(secret, "utf8") < 16 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(secret)) throw new AdmitUsageError("admit credential position is invalid or unprintable");
  return { nodeId, secret, reviewResearchHost };
}
