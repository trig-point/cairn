interface SubjectLevelBand {
  readonly rank: number;
  readonly description: string;
}

/** The one subject level scale; every order comparison and every plain meaning comes from here. */
export const SUBJECT_LEVEL_SCALE = Object.freeze({
  new: Object.freeze({rank: 0, description: "never encountered"}),
  encountered: Object.freeze({rank: 1, description: "met it, has not landed"}),
  follows: Object.freeze({
    rank: 2,
    description: "can follow an explanation using the field's normal vocabulary",
  }),
  fluent: Object.freeze({rank: 3, description: "works in it; skip the basics"}),
} as const satisfies Record<string, SubjectLevelBand>);

export type SubjectLevel = keyof typeof SUBJECT_LEVEL_SCALE;

export function isSubjectLevel(value: unknown): value is SubjectLevel {
  return typeof value === "string" && Object.hasOwn(SUBJECT_LEVEL_SCALE, value);
}

/** Negative when `left` is the lower band, zero when they are the same band. */
export function compareSubjectLevels(left: SubjectLevel, right: SubjectLevel): number {
  return SUBJECT_LEVEL_SCALE[left].rank - SUBJECT_LEVEL_SCALE[right].rank;
}
