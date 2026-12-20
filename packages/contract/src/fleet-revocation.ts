export {
  machineSecretHash,
  joinComparisonValue,
  registryRowUniqueness,
  parseRevocationDocument,
  RevocationStateError,
  RevocationStateUnsupportedVersionError,
  REVOCATION_STATE_VERSION,
  supportsRevocationStateVersion,
  type AdmittedCredential,
  type RegistrySnapshot,
} from "./fleet-revocation-document.ts";
export { qualifyDirectoryPath, readRegistrySnapshot, type RegistrySnapshotRead } from "./fleet-revocation-file.ts";
