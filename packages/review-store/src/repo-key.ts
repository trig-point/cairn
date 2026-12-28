import type { DatabaseSync } from "node:sqlite";

export class AmbiguousRepoError extends Error {
  readonly basename: string;
  readonly owners: readonly string[];

  constructor(basename: string, owners: readonly string[]) {
    super(
      `repo "${basename}" is ambiguous: it is recorded under ${owners.length} owners (${owners.join(", ")}); ` +
        "pass the owner-qualified name",
    );
    this.name = "AmbiguousRepoError";
    this.basename = basename;
    this.owners = owners;
  }
}

export type RepoSpellingResolution =
  | {readonly ok: true; readonly spellings: readonly string[]}
  | {readonly ok: false; readonly basename: string; readonly owners: readonly string[]};

interface OwnerQualified {
  readonly owner: string;
  readonly name: string;
}

type RepoShape = {readonly kind: "qualified"; readonly parts: OwnerQualified} | {readonly kind: "bare"} | {readonly kind: "other"};

function repoMatchKey(value: string): string {
  return value.trim().toLowerCase();
}

function repoShape(key: string): RepoShape {
  const segments = key.split("/");
  if (segments.length === 1) return key.length > 0 ? {kind: "bare"} : {kind: "other"};
  const [owner, name] = segments;
  if (segments.length === 2 && owner !== undefined && name !== undefined && owner.length > 0 && name.length > 0) {
    return {kind: "qualified", parts: {owner, name}};
  }
  return {kind: "other"};
}

/** One repository under the names it has had. `present` is GitHub's name now, `first` the first one linked. */
export type RepoLink = Readonly<{ present: string; first: string; names: readonly string[] }>;
export type RepoLinks = readonly RepoLink[];

function linkOfKey(key: string, links: RepoLinks): RepoLink | undefined {
  return links.find((link) => link.names.some((name) => repoMatchKey(name) === key));
}

/** The link of the repository a name means; a short name means one only when no other repository has it. */
export function repoLinkOf(name: string, stored: readonly string[], links: RepoLinks): RepoLink | undefined {
  const key = repoMatchKey(name);
  if (repoShape(key).kind !== "bare") return linkOfKey(key, links);
  const repositories = [...repositoriesOfBasename(key, stored.map(repoMatchKey), links).keys()];
  return repositories.length === 1 ? linkOfKey(repositories[0]!, links) : undefined;
}

/** The owner-qualified key every linked name of a repository stands for. */
function presentKey(key: string, links: RepoLinks): string {
  const link = linkOfKey(key, links);
  return link === undefined ? key : repoMatchKey(link.present);
}

/** The repositories a short name can mean, among the stored and the linked names. Linked owners count as one. */
function repositoriesOfBasename(basename: string, storedKeys: readonly string[], links: RepoLinks): Map<string, string> {
  const ownerByRepository = new Map<string, string>();
  for (const key of [...storedKeys, ...links.flatMap((link) => link.names.map(repoMatchKey))]) {
    const shape = repoShape(key);
    if (shape.kind === "qualified" && shape.parts.name === basename) ownerByRepository.set(presentKey(key, links), shape.parts.owner);
  }
  return ownerByRepository;
}

const sortedOwners = (repositories: ReadonlyMap<string, string>): string[] => [...new Set(repositories.values())].sort();

/** Every name of one repository, and each short name that can only mean it. */
function namesOfRepository(repository: string, storedKeys: readonly string[], links: RepoLinks): string[] {
  const names = linkOfKey(repository, links)?.names.map(repoMatchKey) ?? [repository];
  const shortNames = names.flatMap((name) => {
    const shape = repoShape(name);
    if (shape.kind !== "qualified") return [];
    const repositories = [...repositoriesOfBasename(shape.parts.name, storedKeys, links).keys()];
    return repositories.every((other) => other === repository) ? [shape.parts.name] : [];
  });
  return [...names, ...shortNames];
}

export function resolveRepoSpellings(query: string, stored: readonly string[], links: RepoLinks): RepoSpellingResolution {
  const queryKey = repoMatchKey(query);
  const queryShape = repoShape(queryKey);
  const storedKeys = stored.map(repoMatchKey);
  const matchingKeys = new Set<string>([queryKey]);

  if (queryShape.kind === "qualified") {
    for (const name of namesOfRepository(presentKey(queryKey, links), storedKeys, links)) matchingKeys.add(name);
  } else if (queryShape.kind === "bare") {
    const repositories = repositoriesOfBasename(queryKey, storedKeys, links);
    if (repositories.size > 1) return {ok: false, basename: queryKey, owners: sortedOwners(repositories)};
    for (const repository of repositories.keys()) {
      for (const name of namesOfRepository(repository, storedKeys, links)) matchingKeys.add(name);
    }
  }

  const spellings = [...new Set(stored.filter((spelling) => matchingKeys.has(repoMatchKey(spelling))))].sort();
  return {ok: true, spellings};
}

/** A round is filed under the name it was given; only a short name is completed, to the present full name. */
export function repoSpellingForWrite(given: string, storedCounts: ReadonlyMap<string, number>, links: RepoLinks): string {
  const trimmed = given.trim();
  const givenKey = repoMatchKey(trimmed);
  if (repoShape(givenKey).kind !== "bare") return trimmed;

  const storedKeys = [...storedCounts.keys()].map(repoMatchKey);
  const repositories = repositoriesOfBasename(givenKey, storedKeys, links);
  if (repositories.size > 1) throw new AmbiguousRepoError(givenKey, sortedOwners(repositories));
  const [repository] = repositories.keys();
  if (repository === undefined) return trimmed;
  const link = linkOfKey(repository, links);
  if (link !== undefined) return link.present;
  const candidates = [...storedCounts].flatMap(([spelling, count]) =>
    repoMatchKey(spelling) === repository ? [{spelling, count}] : []);
  return mostUsedSpelling(candidates) ?? trimmed;
}

function mostUsedSpelling(candidates: ReadonlyArray<{spelling: string; count: number}>): string | undefined {
  const ranked = [...candidates].sort((left, right) =>
    right.count !== left.count ? right.count - left.count : left.spelling < right.spelling ? -1 : 1,
  );
  return ranked[0]?.spelling;
}

export function storedRepoCounts(database: DatabaseSync): Map<string, number> {
  const rows = database.prepare(`SELECT repo, COUNT(*) AS count
    FROM (SELECT repo FROM review_round
          UNION ALL SELECT repo FROM review_cluster_disposition
          UNION ALL SELECT repo FROM review_legacy_row)
    GROUP BY repo`).all() as Array<{ repo: string; count: number }>;
  return new Map(rows.map(({ repo, count }) => [repo, count]));
}

export function repoDisplaySpellings(storedCounts: ReadonlyMap<string, number>, links: RepoLinks): Map<string, string> {
  const storedKeys = [...storedCounts.keys()].map(repoMatchKey);
  const classOf = (spelling: string): string => {
    const key = repoMatchKey(spelling);
    if (repoShape(key).kind !== "bare") return presentKey(key, links);
    const repositories = [...repositoriesOfBasename(key, storedKeys, links).keys()];
    return repositories.length === 1 ? repositories[0]! : key;
  };

  const membersByClass = new Map<string, Array<{spelling: string; count: number; qualified: boolean}>>();
  for (const [spelling, count] of storedCounts) {
    const classKey = classOf(spelling);
    const members = membersByClass.get(classKey) ?? [];
    members.push({spelling, count, qualified: repoShape(repoMatchKey(spelling)).kind === "qualified"});
    membersByClass.set(classKey, members);
  }

  const displayBySpelling = new Map<string, string>();
  for (const [classKey, members] of membersByClass) {
    const qualified = members.filter((member) => member.qualified);
    const display = linkOfKey(classKey, links)?.present ?? mostUsedSpelling(qualified.length > 0 ? qualified : members);
    if (display !== undefined) for (const member of members) displayBySpelling.set(member.spelling, display);
  }
  return displayBySpelling;
}
