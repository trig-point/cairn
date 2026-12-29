/** Refusal codes that say the corpus cannot be reached; their lines name machines, never documents. */
const AVAILABILITY_CODES: readonly string[] = [
  "connector-relay-down",
  "host-corpus-restarting",
  "host-unreachable",
  "input-overloaded",
  "not-canonical-host",
  "read-limit-reached",
];

/** The refusal line of a corpus reply when it is about availability, safe to hand on in full. */
export function corpusAvailabilityLine(text: string): string | undefined {
  // Only the first non-build line: a later one can be text the error quotes.
  const line = text.split("\n").find((candidate) => !candidate.startsWith("build: ") && !candidate.startsWith("reader build: "));
  return AVAILABILITY_CODES.includes(/^\[([\w-]+)\]/u.exec(line ?? "")?.[1] ?? "") ? line : undefined;
}

const UNREACHABLE_CAUSES = {
  "no-connector": "its connector is not connected (stopped, or the machine is off)",
  "connection-lost": "the connection to it was lost during the read",
} as const;

export const corpusHostUnreachableMessage = (host: string, cause: keyof typeof UNREACHABLE_CAUSES): string =>
  `Corpus host ${host} is unreachable: ${UNREACHABLE_CAUSES[cause]}`;
export const corpusOwnLinkLostMessage = (machine: string, host: string): string =>
  `Corpus host ${host} is unreachable: ${machine} lost its link during the read`;
export const corpusConnectorDownMessage = (machine: string): string => `The connector on ${machine} is not running. Nothing was sent.`;
export const corpusConnectorRefusedMessage = (machine: string): string => `The connector on ${machine} did not accept the connection. Nothing was sent.`;
export const corpusConnectorFullMessage = (machine: string): string => `The connector on ${machine} stayed full while the read waited. Nothing was sent.`;
export const corpusConnectorLostMessage = (machine: string): string => `The connection to the connector on ${machine} was lost during the read`;
export const corpusWrongHostMessage = (host: string, asked: string): string => `Corpus reads go to the canonical machine ${host}, not ${asked}`;
export const corpusNoHostMessage = (asked: string): string => `The host has no corpus configured for reads meant for ${asked}`;
export const corpusHostSilentMessage = (host: string): string => `Corpus host ${host} did not answer in time`;
export const corpusLinkNotReadyMessage = (host: string): string => `The link to corpus host ${host} is not ready`;
export const corpusReaderRestartingMessage = (host: string): string => `Corpus reader on ${host} is restarting`;
export const corpusReaderSilentMessage = (host: string): string => `Corpus reader on ${host} did not answer in time`;
export const notCorpusHostMessage = (machine: string): string => `${machine} is not the canonical corpus host`;
export const corpusHostConnectorNeedsRestartMessage = (machine: string): string =>
  `Restart the connector on ${machine}: it started before the corpus was set up.`;
export const corpusReadLimitMessage = (machine: string): string => `Too many corpus reads in flight from ${machine}`;
