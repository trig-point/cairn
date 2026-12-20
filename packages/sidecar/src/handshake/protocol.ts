export type ProtocolVersionRange = Readonly<{
  min: number;
  max: number;
}>;

export type VersionNegotiationResult =
  | Readonly<{ ok: true; version: number }>
  | Readonly<{ ok: false }>;

export class VersionMismatchError extends Error {
  public readonly offeredVersions: ProtocolVersionRange;
  public readonly supportedVersions: ProtocolVersionRange;

  public constructor(
    offeredVersions: ProtocolVersionRange,
    supportedVersions: ProtocolVersionRange,
  ) {
    super(
      `Protocol version mismatch: offered ${offeredVersions.min}..${offeredVersions.max}, supported ${supportedVersions.min}..${supportedVersions.max}`,
    );
    this.name = "VersionMismatchError";
    this.offeredVersions = offeredVersions;
    this.supportedVersions = supportedVersions;
  }
}

export function negotiateVersion(
  offeredVersions: ProtocolVersionRange,
  supportedVersions: ProtocolVersionRange,
): VersionNegotiationResult {
  assertValidRange(offeredVersions, "offered");
  assertValidRange(supportedVersions, "supported");
  const lowestCommonVersion = Math.max(offeredVersions.min, supportedVersions.min);
  const highestCommonVersion = Math.min(offeredVersions.max, supportedVersions.max);
  if (highestCommonVersion < lowestCommonVersion) {
    return { ok: false };
  }
  return { ok: true, version: highestCommonVersion };
}

function assertValidRange(versionRange: ProtocolVersionRange, rangeName: string): void {
  if (
    !Number.isInteger(versionRange.min) ||
    !Number.isInteger(versionRange.max) ||
    versionRange.min < 1 ||
    versionRange.max < versionRange.min
  ) {
    throw new RangeError(`${rangeName} protocol version range is invalid`);
  }
}
