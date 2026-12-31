import { askSelectionYesNo, askSetupSelection, type AbsentAgentsReader, type InstalledGateways, type InstalledValues, type SetupSelection } from "./setup-selection.ts";
import { parseSetupAnswers, setupHostname, type SetupAnswers, type SetupDestination } from "./setup-answer-schema.ts";
import { decodeSetupJoin, encodeSetupJoin } from "./setup-join.ts";
import { hostname as osHostname } from "node:os";
import { isOperatorEmail } from "@cairn/contract/config";
import { defaultMachineName, machineNameSchema, readJoinDestination } from "@cairn/contract/fleet";
import { scheduledReviewRepositorySchema } from "@cairn/contract/config";

export type SetupPrompt = (question: string, defaultValue: string, signal: AbortSignal) => Promise<string>;
export interface SetupCloudflareQuestions {
  zones(signal: AbortSignal): Promise<readonly { name: string }[]>;
  hostnameDefault(domain: string, label: string, signal: AbortSignal, savedName?: string): Promise<string>;
}
/** Asks until the answer is y, yes, n or no in any case; Enter takes the default, shown as Y/n or y/N. */
export async function askYesNo(prompt: SetupPrompt, question: string, fallback: boolean, signal: AbortSignal): Promise<boolean> {
  return askSelectionYesNo(prompt, question, fallback, signal);
}
function setupAsker(prompt: SetupPrompt, print: (line: string) => void, signal: AbortSignal) {
  const ask = async (question: string, fallback = ""): Promise<string> => {
    signal.throwIfAborted();
    const value = (await prompt(question, fallback, signal)).trim();
    signal.throwIfAborted();
    return value === "" ? fallback : value;
  };
  const askUntil = async <Value>(question: string, fallback: string, check: (answer: string) => { value: Value } | { problem: string }): Promise<Value> => {
    for (;;) {
      const result = check(await ask(question, fallback));
      if ("value" in result) return result.value;
      print(result.problem);
    }
  };
  return { askUntil };
}
type HostnameQuestion = Readonly<{ askUntil: ReturnType<typeof setupAsker>["askUntil"]; cloudflare: SetupCloudflareQuestions | undefined; signal: AbortSignal; domain: string; taken: Map<string, string> }>;
// A bare label is completed with the domain; anything else must be one name directly under it, as the DNS step requires.
async function askHostname({ askUntil, cloudflare, signal, domain, taken }: HostnameQuestion, question: string, savedName: string | undefined, use: string, label: string): Promise<string> {
  const check = (answer: string): { value: string } | { problem: string } => {
    const typed = answer.toLowerCase();
    const candidate = typed.includes(".") ? typed : `${typed}.${domain}`;
    if (!setupHostname(candidate)) return { problem: "That is not one hostname." };
    if (!candidate.endsWith(`.${domain}`) || candidate.slice(0, -domain.length - 1).includes(".")) return { problem: `That is not directly under ${domain}.` };
    const owner = taken.get(candidate);
    return owner === undefined ? { value: candidate } : { problem: `Choose another ${use} hostname.` };
  };
  const savedDefault = savedName !== undefined && "value" in check(savedName) ? savedName : undefined;
  const suggested = await cloudflare?.hostnameDefault(domain, label, signal, savedDefault) ?? savedDefault ?? "";
  const fallback = "value" in check(suggested) ? suggested : "";
  const name = await askUntil(question, fallback, check);
  taken.set(name, use);
  return name;
}
/** Saved host answers plus a gateway: only the relay hostname is asked, and every other answer stays as saved (`cairn setup --add-gateway`). */
export async function askAddedGatewayAnswers(prompt: SetupPrompt, print: (line: string) => void, signal: AbortSignal, saved: SetupAnswers, selection: SetupSelection, cloudflare?: SetupCloudflareQuestions, relayDefault?: string): Promise<SetupAnswers> {
  const names = saved.cloudflare!;
  await cloudflare?.zones(signal);
  const taken = new Map([[names.browserHostname, "browser"], [names.uplinkHostname, "uplink"]]);
  const relayHostname = await askHostname({ askUntil: setupAsker(prompt, print, signal).askUntil, cloudflare, signal, domain: names.domain, taken },
    "Gateway relay hostname?", relayDefault ?? names.relayHostname, "relay", "cairn-relay");
  return parseSetupAnswers({ ...saved, gatewayKinds: selection.gatewayKinds, destination: { ...saved.destination, modelGatewayMachine: selection.modelGatewayMachine },
    cloudflare: { ...names, relayHostname } });
}
function selectionDefaults(previous: SetupAnswers | undefined): SetupSelection | undefined {
  if (previous === undefined) return undefined;
  const { role, nodeId, agents, hostMode, gatewayKinds, destination } = previous;
  return { role, nodeId, agents, gatewayKinds, modelGatewayMachine: destination.modelGatewayMachine,
    ...(hostMode !== undefined || previous.cloudflare !== undefined ? { hostMode: hostMode ?? "web-address" } : {}),
    ...(previous.role === "member" ? { join: encodeSetupJoin(previous.destination) } : {}) };
}
export function askConnectWebAddressAnswers(prompt: SetupPrompt, print: (line: string) => void, signal: AbortSignal, saved: Extract<SetupAnswers, { hostMode: "local" }>, cloudflare?: SetupCloudflareQuestions): Promise<SetupAnswers> {
  const { nodeId, agents } = saved;
  return askSetupQuestions(prompt, print, nodeId, signal, undefined, saved, {
    role: "host", hostMode: "web-address", nodeId, agents, gatewayKinds: [], modelGatewayMachine: null,
  }, cloudflare);
}

export async function askSetupQuestions(prompt: SetupPrompt, print: (line: string) => void, defaultNodeId: string, signal: AbortSignal, joined?: SetupDestination, previous?: SetupAnswers, initial?: SetupSelection, cloudflare?: SetupCloudflareQuestions, skipScheduledReviews = false, installed?: InstalledGateways, kept: InstalledValues = {}, readAbsent?: AbsentAgentsReader): Promise<SetupAnswers> {
  const { askUntil } = setupAsker(prompt, print, signal);
  const selection = initial ?? await askSetupSelection(prompt, defaultNodeId, signal, joined,
    selectionDefaults(previous),
    undefined, undefined, readJoinDestination, installed, readAbsent, kept.hostMode);
  const { nodeId, agents, modelGatewayMachine } = selection;
  const saved = previous?.role === selection.role ? previous : undefined;
  if (selection.role === "member") {
    const destination = joined ?? decodeSetupJoin(selection.join!);
    const scheduledReviewRepository = skipScheduledReviews ? undefined : await askUntil("Repository for scheduled reviews (owner/repo, Enter to skip)?", saved?.scheduledReviewRepository ?? "", answer => {
      if (answer === "") return { value: undefined };
      const repository = scheduledReviewRepositorySchema.safeParse(answer);
      return repository.success ? { value: repository.data } : { problem: "Use owner/repo." };
    });
    return parseSetupAnswers({ version: 1, role: "member", nodeId, agents, gatewayKinds: [], destination,
      ...savedClientPorts(saved, nodeId, destination.modelGatewayMachine),
      ...(scheduledReviewRepository === undefined ? {} : { scheduledReviewRepository }) });
  }
  const savedReviewHost = saved?.destination.reviewResearchHost ?? kept.reviewResearchHost;
  const reviewResearchHost = savedReviewHost === undefined || savedReviewHost === saved?.nodeId ? nodeId : savedReviewHost;
  if (selection.hostMode === "local") return parseSetupAnswers({
    version: 1, role: "host", hostMode: "local", nodeId, agents, gatewayKinds: [],
    destination: { hostNodeId: nodeId, reviewResearchHost, modelGatewayMachine: null },
    ...(saved?.corpus === undefined ? {} : { corpus: saved.corpus }),
  });
  const gatewayKinds: SetupAnswers["gatewayKinds"] = modelGatewayMachine === null ? [] : selection.gatewayKinds!;
  const zones = await cloudflare?.zones(signal);
  if (zones !== undefined) {
    print("Cairn's addresses go under your domain.");
    zones.forEach((zone, index) => print(`${index + 1}. ${zone.name}`));
  }
  // An IP address parses as a host, but no hostname can sit under it.
  const domain = await askUntil("Your domain on Cloudflare?", saved?.cloudflare?.domain ?? (zones?.length === 1 ? zones[0]!.name : ""), (answer) => {
    const name = zones?.find((zone, index) => zone.name === answer.toLowerCase() || String(index + 1) === answer)?.name ?? answer.toLowerCase();
    if (zones !== undefined && !zones.some(zone => zone.name === name)) return { problem: "Choose a domain from the list." };
    return setupHostname(name) && !/^\d+$/u.test(name.split(".").at(-1)!) ? { value: name } : { problem: "That is not a domain name." };
  });
  const savedNames = saved?.cloudflare?.domain === domain ? saved.cloudflare : undefined;
  const webhookHostname = saved === undefined ? kept.webhookHostname : savedNames?.webhookHostname;
  const webhook = webhookHostname === undefined ? {} : { webhookHostname };
  const hostnames = { askUntil, cloudflare, signal, domain, taken: new Map<string, string>(webhookHostname === undefined ? [] : [[webhookHostname, "webhook"]]) };
  const hostname = (question: string, savedName: string | undefined, use: string, label: string) => askHostname(hostnames, question, savedName, use, label);
  const browserHostname = await hostname("Browser hostname?", savedNames?.browserHostname, "browser", "cairn");
  const uplinkHostname = await hostname("Uplink hostname?", savedNames?.uplinkHostname, "uplink", "cairn-uplink");
  const relay = modelGatewayMachine === null ? {} : { relayHostname: await hostname("Gateway relay hostname?", installed?.relayHostname ?? savedNames?.relayHostname, "relay", "cairn-relay") };
  const allowedEmail = await askUntil("Allowed sign-in email?", saved?.cloudflare?.allowedEmail ?? "",
    (answer) => isOperatorEmail(answer) ? { value: answer } : { problem: "That is not an email address." });
  return parseSetupAnswers({ version: 1, role: "host", hostMode: "web-address", nodeId, agents, gatewayKinds,
    ...savedClientPorts(saved, nodeId, modelGatewayMachine),
    ...(saved?.corpus === undefined ? {} : { corpus: saved.corpus }),
    destination: { hostNodeId: nodeId, browserOrigin: `https://${browserHostname}`, uplinkUrl: `wss://${uplinkHostname}/connector`, reviewResearchHost, modelGatewayMachine },
    cloudflare: { domain, browserHostname, uplinkHostname, ...relay, ...webhook, allowedEmail } });
}
function savedClientPorts(saved: SetupAnswers | undefined, nodeId: string, gateway: string | null): Pick<SetupAnswers, "gatewayClientPorts"> {
  return saved?.gatewayClientPorts !== undefined && gateway !== null && gateway !== nodeId
    ? { gatewayClientPorts: saved.gatewayClientPorts } : {};
}

export async function askMachineName(prompt: SetupPrompt, print: (line: string) => void, signal: AbortSignal, nodeId: string, previousName?: string): Promise<string> {
  return setupAsker(prompt, print, signal).askUntil("Machine name?", previousName ?? defaultMachineName(osHostname(), nodeId), answer =>
    machineNameSchema.safeParse(answer).success ? { value: answer } : { problem: "Invalid machine name." });
}

export function setupSummary(answers: SetupAnswers, machineName = defaultMachineName(osHostname(), answers.nodeId), scheduledReviews = true): string[] {
  const destination = answers.destination;
  return [
    `Machine: ${answers.nodeId} (${answers.role})`, `Machine name: ${machineName}`, `Agents here: ${answers.agents.join(", ")}`,
    `Destination host: ${destination.hostNodeId}`, ...(answers.hostMode === "local" ? [] : [`Uplink: ${answers.destination.uplinkUrl}`]), `Review and research host: ${destination.reviewResearchHost}`,
    `Gateway machine: ${destination.modelGatewayMachine ?? "none"}`,
    ...(answers.role === "member" && scheduledReviews ? [`Scheduled reviews: ${answers.scheduledReviewRepository ?? "none"}`] : []),
    ...Object.entries(answers.gatewayClientPorts ?? {}).map(([kind, port]) => `${kind === "claude" ? "Claude Code" : kind === "gemini" ? "Gemini" : "Codex"} gateway client port: ${port}`),
    ...(answers.corpus === undefined ? [] : [`Corpus folder: ${answers.corpus.authoringRoot}`, `Corpus database: ${answers.corpus.databasePath}`]),
    ...(answers.cloudflare !== undefined ? [`Gateway kinds: ${answers.gatewayKinds.join(", ") || "none"}`, `Domain: ${answers.cloudflare.domain}`,
      `Browser: ${answers.cloudflare.browserHostname}`, `Relay: ${answers.cloudflare.relayHostname ?? "none"}`,
      ...(answers.cloudflare.webhookHostname === undefined ? [] : [`Webhooks: ${answers.cloudflare.webhookHostname}`]), `Allowed email: ${answers.cloudflare.allowedEmail}`] : []),
  ];
}
