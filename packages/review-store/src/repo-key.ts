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

function ownersOfBasename(basename: string, storedKeys: readonly string[]): string[] {
  const owners = new Set<string>();
  for (const storedKey of storedKeys) {
    const shape = repoShape(storedKey);
    if (shape.kind === "qualified" && shape.parts.name === basename) owners.add(shape.parts.owner);
  }
  return [...owners].sort();
}

export function resolveRepoSpellings(query: string, stored: readonly string[]): RepoSpellingResolution {
  const queryKey = repoMatchKey(query);
  const queryShape = repoShape(queryKey);
  const storedKeys = stored.map(repoMatchKey);
  const matchingKeys = new Set<string>([queryKey]);

  if (queryShape.kind === "qualified") {
    const owners = ownersOfBasename(queryShape.parts.name, storedKeys);
    if (owners.every((owner) => owner === queryShape.parts.owner)) matchingKeys.add(queryShape.parts.name);
  } else if (queryShape.kind === "bare") {
    const owners = ownersOfBasename(queryKey, storedKeys);
    if (owners.length > 1) return {ok: false, basename: queryKey, owners};
    for (const owner of owners) matchingKeys.add(`${owner}/${queryKey}`);
  }

  const spellings = [...new Set(stored.filter((spelling) => matchingKeys.has(repoMatchKey(spelling))))].sort();
  return {ok: true, spellings};
}

export function repoSpellingForWrite(given: string, storedCounts: ReadonlyMap<string, number>): string {
  const trimmed = given.trim();
  const givenKey = repoMatchKey(trimmed);
  if (repoShape(givenKey).kind !== "bare") return trimmed;

  const candidates: Array<{spelling: string; count: number; owner: string}> = [];
  for (const [spelling, count] of storedCounts) {
    const shape = repoShape(repoMatchKey(spelling));
    if (shape.kind === "qualified" && shape.parts.name === givenKey) {
      candidates.push({spelling, count, owner: shape.parts.owner});
    }
  }
  const owners = [...new Set(candidates.map((candidate) => candidate.owner))].sort();
  if (owners.length > 1) throw new AmbiguousRepoError(givenKey, owners);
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

export function repoDisplaySpellings(storedCounts: ReadonlyMap<string, number>): Map<string, string> {
  const ownersByBasename = new Map<string, Set<string>>();
  for (const spelling of storedCounts.keys()) {
    const shape = repoShape(repoMatchKey(spelling));
    if (shape.kind !== "qualified") continue;
    const owners = ownersByBasename.get(shape.parts.name) ?? new Set<string>();
    owners.add(shape.parts.owner);
    ownersByBasename.set(shape.parts.name, owners);
  }

  const classOf = (spelling: string): string => {
    const key = repoMatchKey(spelling);
    if (repoShape(key).kind !== "bare") return key;
    const owners = ownersByBasename.get(key);
    return owners?.size === 1 ? `${[...owners][0]}/${key}` : key;
  };

  const membersByClass = new Map<string, Array<{spelling: string; count: number; qualified: boolean}>>();
  for (const [spelling, count] of storedCounts) {
    const classKey = classOf(spelling);
    const members = membersByClass.get(classKey) ?? [];
    members.push({spelling, count, qualified: repoShape(repoMatchKey(spelling)).kind === "qualified"});
    membersByClass.set(classKey, members);
  }

  const displayBySpelling = new Map<string, string>();
  for (const members of membersByClass.values()) {
    const qualified = members.filter((member) => member.qualified);
    const display = mostUsedSpelling(qualified.length > 0 ? qualified : members);
    if (display !== undefined) for (const member of members) displayBySpelling.set(member.spelling, display);
  }
  return displayBySpelling;
}
