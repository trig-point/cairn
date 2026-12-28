/** Files the pull request addresses that come in from the tracker under the first linked name of their repository. */
import type { RefreshResult } from "@cairn/contract/tracked-work";
import { readUnjoined, unjoinedExternalId, type RepositoryNames } from "./repository-names.ts";

type Link = Extract<RefreshResult<"links">, { outcome: "read" }>["snapshot"]["links"][number];
type Ask = (repository: string, presentRepository: string) => Promise<number | undefined>;

/**
 * A former name may have been taken by another repository, so a new address with one joins only when GitHub gives the
 * recorded number under exactly that name. An address the ticket already holds is not asked about again.
 */
export async function joinLinks(links: readonly Link[], held: readonly Link[], names: RepositoryNames, ask: Ask): Promise<Link[]> {
  // With nothing to translate, the tracker's list reaches the store's own checks as it came.
  if (!links.some(({ prRef }) => names.linkOf(prRef.externalId.split("#")[0]!) !== undefined)) return [...links];
  // The addresses as the tracker gave them: a filed id may be a translation, and says nothing about its own spelling.
  const joined = new Set(held.filter(({ prRef }) => readUnjoined(prRef.externalId) === undefined)
    .flatMap(({ prRef, addresses = [prRef.externalId] }) => addresses));
  const refused = new Set(held.flatMap(({ prRef }) => {
    const unjoined = readUnjoined(prRef.externalId);
    return unjoined?.why === "mismatch" ? [unjoined.address] : [];
  }));
  const asked = new Map<string, Promise<number | undefined>>();
  const numberOf = (repository: string) => {
    const key = repository.toLowerCase();
    return asked.get(key) ?? asked.set(key, ask(repository, names.present(repository))).get(key)!;
  };
  const filedUnder = async (address: string): Promise<string> => {
    const [repository = "", number] = address.split("#");
    const link = names.linkOf(repository);
    if (link === undefined) return address;
    const externalId = `${names.first(repository)}#${number}`;
    if (repository.toLowerCase() === link.present.toLowerCase() || joined.has(address)) return externalId;
    const known = refused.has(address) ? null : await numberOf(repository);
    return known === link.githubId ? externalId : unjoinedExternalId(address, known === undefined ? "waiting" : "mismatch");
  };
  const filed = new Map<string, Link>();
  for (const { prRef } of links) {
    const address = prRef.externalId;
    const linked = names.linkOf(address.split("#")[0]!) !== undefined;
    const externalId = await filedUnder(address);
    const addresses = [...filed.get(externalId)?.addresses ?? [], ...linked ? [address] : []];
    filed.set(externalId, { prRef: { connectionId: prRef.connectionId, externalId }, ...addresses.length === 0 ? {} : { addresses } });
  }
  return [...filed.values()];
}
