/** The names of renamed repositories, from the links the review store last answered with. */
import { REVIEWS_SUBJECT, type ExternalRef, type Observation, type RepositoryLink, type ScopeFor } from "@cairn/contract/tracked-work";

type ReviewObservationReader = Readonly<{
  readObservation(subject: ExternalRef, scope: ScopeFor<"reviews">): Observation<"reviews">;
}>;

export type RepositoryNames = Readonly<{
  links: readonly RepositoryLink[];
  linkOf: (repository: string) => RepositoryLink | undefined;
  /** The name the host files under: the first linked one, or the given one for a repository with no link. */
  first: (repository: string) => string;
  /** GitHub's name now, or the given one for a repository with no link. */
  present: (repository: string) => string;
}>;

export function repositoryNames(links: readonly RepositoryLink[] = []): RepositoryNames {
  const byName = new Map(links.flatMap((link) => link.names.map((name) => [name.toLowerCase(), link] as const)));
  const linkOf = (repository: string) => byName.get(repository.toLowerCase());
  return { links, linkOf, first: (repository) => linkOf(repository)?.first.toLowerCase() ?? repository,
    present: (repository) => linkOf(repository)?.present.toLowerCase() ?? repository };
}

/** A failed read keeps the last answer, so the links survive a restart without the data host. */
export function namesOfReviews(reviews: Observation<"reviews"> | undefined): RepositoryNames {
  return repositoryNames(reviews !== undefined && "latest" in reviews && reviews.confirmed?.outcome === "read" ? reviews.confirmed.snapshot.links : []);
}

export function storedRepositoryNames(store: ReviewObservationReader | undefined): RepositoryNames {
  return namesOfReviews(store?.readObservation(REVIEWS_SUBJECT, { role: "reviews" }));
}

const UNJOINED = /^([^#~]+)~(mismatch|waiting)#(\d+)$/u;

/**
 * The key of an address that must not join: a former name whose number is another repository's, or could not be asked.
 * No GitHub name holds a `~`, so it can never share a row, a review or an approval with the pull request the host files.
 */
export const unjoinedExternalId = (address: string, why: "mismatch" | "waiting"): string => address.replace("#", `~${why}#`);

export function readUnjoined(externalId: string): Readonly<{ address: string; why: "mismatch" | "waiting" }> | undefined {
  const match = UNJOINED.exec(externalId);
  return match === null ? undefined : { address: `${match[1]!}#${match[3]!}`, why: match[2] as "mismatch" | "waiting" };
}

/** A pull request address as a person reads it: under the present name, or as given when it did not join. */
export function presentAddress(externalId: string, names: RepositoryNames): string {
  const unjoined = readUnjoined(externalId);
  if (unjoined !== undefined) return unjoined.address;
  const [repository = "", number] = externalId.split("#");
  return names.linkOf(repository) === undefined ? externalId : `${names.present(repository)}#${number}`;
}

/** The id a pull request is looked up by: the first linked name, whichever name the row holds. */
export function filedAddress(externalId: string, names: RepositoryNames): string {
  const [repository = "", number] = externalId.split("#");
  return names.linkOf(repository) === undefined ? externalId : `${names.first(repository)}#${number}`;
}
