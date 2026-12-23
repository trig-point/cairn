export { ancestry, boxById, drawLevel, MAX_BOXES_PER_SCREEN, type Box, type DrawnLevel } from "./architecture/level-rule.ts";
export {
  architecturePointerPaths, checkArchitectureModel, judgeArchitectureModel, CONNECTION_KINDS, describeCheckedModel, MAX_BOXES, MAX_CONNECTIONS, MAX_DESCRIPTION_LENGTH,
  MAX_DETAILS_LENGTH, MAX_LABEL_LENGTH, MAX_POINTERS, PARENT_KIND_BY_BOX_KIND,
  type ArchitectureFileReader, type OutdatedLink,
} from "./architecture/model-check.ts";
export { MAP_FILE_LIMITS, REPOSITORY_MAP_BRANCH, REPOSITORY_MAP_FILE } from "./architecture/map-files.ts";
export type { ArchitectureModel, BoxKind, ConnectionKind, GroupedArchitectureModel } from "./architecture/model.ts";
