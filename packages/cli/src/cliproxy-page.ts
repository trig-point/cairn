import { configSchema, resolveConfigFilePath } from "@cairn/contract/config";
import { parseMachineCredential } from "@cairn/contract/fleet";
import { probeGeminiFilter } from "@cairn/connector";
import { openInstalledGemini, setPanel, verifyConfig, verifyKeyOnly, VOLUME_FAILURE, volumeCommand } from "@cairn/host-service/cliproxy-install";
import { cliproxyDeadline } from "@cairn/host-service/cliproxy-management";
import { GEMINI_PAGE_DAMAGED, GEMINI_PAGE_SHA256, readGeminiPage } from "@cairn/host-service/cliproxy-page-asset";
import { readFile } from "node:fs/promises";
import { admissionClock } from "./admission-probe.ts";
import type { ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

type VolumeTarget = Parameters<typeof volumeCommand>[1];
/** Resolves only when this machine's running connector refuses management on a relay stream. */
export type FilterProof = (signal?: AbortSignal) => Promise<void>;

const NOT_FILTERED = "The running connector lets other machines reach the Gemini page.";
const NOT_ANSWERED = "The model relay did not answer.";
export const PAGE_PROBLEMS: readonly string[] = [GEMINI_PAGE_DAMAGED, NOT_FILTERED, NOT_ANSWERED];
const PROOF_WAIT_MS = 30_000;
const PROOF_RETRY_MS = 1_000;

// A folder the balancer could write to counts as no page, so it is closed again.
const READ_PAGE = `
set -eu
page=/data/static/management.html
[ ! -L /data/static ] && [ ! -L "$page" ] || exit 1
if [ -f "$page" ] && [ "$(stat -c %a /data/static)" = 555 ]; then sha256sum < "$page"; else echo absent; fi
`;
// The balancer runs without capabilities, so mode 0555 keeps it from storing a page of its own.
// The Docker runner may end its input with a newline, so the size trims it.
const PUBLISH_PAGE = `
set -eu
umask 022
[ ! -L /data/static ] || exit 1
mkdir -p /data/static
temporary=
trap '[ -z "$temporary" ] || rm -f "$temporary"; chmod 0555 /data/static' EXIT
chmod 0755 /data/static
temporary=$(mktemp /data/static/.cairn-XXXXXX)
head -c "$1" > "$temporary"
[ "$(sha256sum < "$temporary" | cut -c1-64)" = "$2" ]
sync "$temporary"
mv -fT "$temporary" /data/static/management.html
sync -f /data
`;

/** Leaves this release's page, checked by its hash, where the balancer serves it from. */
export async function placeGeminiPage(adapter: ModelGatewayDockerAdapter, target: VolumeTarget, signal?: AbortSignal): Promise<void> {
  const found = (await volumeCommand(adapter, target, true, READ_PAGE, [], "", signal)).slice(0, 64).trim();
  if (found === GEMINI_PAGE_SHA256) return;
  if (found !== "absent" && !/^[0-9a-f]{64}$/u.test(found)) throw new Error(VOLUME_FAILURE);
  const page = await readGeminiPage();
  await volumeCommand(adapter, target, false, PUBLISH_PAGE, [String(page.length), GEMINI_PAGE_SHA256], page.toString("utf8"), signal);
}

/** Asks through the relay, as another machine would. A connector that has just started joins the relay a moment later, so it retries on silence. */
export function relayFilterProof(environment: NodeJS.ProcessEnv, clock = admissionClock, probe = probeGeminiFilter): FilterProof {
  return async signal => {
    const connector = configSchema.parse(JSON.parse(await readFile(resolveConfigFilePath(environment), "utf8"))).connector;
    const gateway = connector?.modelGateway;
    if (connector?.uplink === undefined || gateway?.mode !== "gateway") throw new Error(NOT_ANSWERED);
    const { secret } = parseMachineCredential(JSON.parse(await readFile(connector.uplink.credentialPath, "utf8")));
    for (const until = clock.now() + PROOF_WAIT_MS; ;) {
      const reading = await probe({ relayUrl: gateway.relayUrl, secret, waitMs: 5_000, ...(signal === undefined ? {} : { signal }) });
      if (reading === "filtered") return;
      if (reading === "unfiltered") throw new Error(NOT_FILTERED);
      if (clock.now() >= until) throw new Error(NOT_ANSWERED);
      await clock.wait(PROOF_RETRY_MS, signal ?? new AbortController().signal);
    }
  };
}

/**
 * File first, setting last: a balancer told to serve a missing page downloads one itself. Returns the management key.
 * A person who asks passes `verifyKeyOnly`, because the page is where they put another changed setting back.
 */
export async function turnOnGeminiPage(adapter: ModelGatewayDockerAdapter, record: ModelGatewayInstallRecord | undefined, prove: FilterProof,
  signal?: AbortSignal, name?: string, check: typeof verifyConfig = verifyConfig): Promise<string> {
  const { target, secret, manage } = await openInstalledGemini(adapter, record, signal, name, undefined, check);
  await placeGeminiPage(adapter, target, signal);
  await setPanel(manage, "on", () => cliproxyDeadline(signal), () => prove(signal));
  return secret;
}

/** Before a Cairn whose connector does not filter relay streams. */
export async function turnOffGeminiPage(adapter: ModelGatewayDockerAdapter, record: ModelGatewayInstallRecord | undefined, signal?: AbortSignal, name?: string): Promise<void> {
  const { manage } = await openInstalledGemini(adapter, record, signal, name, undefined, verifyKeyOnly);
  await setPanel(manage, "off", () => cliproxyDeadline(signal));
}
