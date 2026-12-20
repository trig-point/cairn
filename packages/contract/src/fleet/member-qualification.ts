import { CONNECTOR_UPLINK_PATH } from "../config-values.ts";

export const MEMBER_QUALIFICATION_PATH = "/connector/qualification/v1";
export const MEMBER_QUALIFICATION_REPLY = "member.qualification";
const MEMBER_RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export type MemberLaunchExpectation = Readonly<{
  incarnation: string;
  previousLegId: string | null;
  launchId: string;
}>;

export function isMemberRunId(value: unknown): value is string {
  return typeof value === "string" && MEMBER_RUN_ID.test(value);
}

export function readMemberQualificationTarget(target: string): MemberLaunchExpectation | null {
  if (target === MEMBER_QUALIFICATION_PATH) return null;
  if (!target.startsWith(MEMBER_QUALIFICATION_PATH + "?")) throw new Error("Invalid member qualification path");
  const query = new URLSearchParams(target.slice(MEMBER_QUALIFICATION_PATH.length + 1));
  const incarnation = query.get("incarnation");
  const previousLegId = query.get("previousLegId");
  const launchId = query.get("launchId");
  if (query.size !== (previousLegId === null ? 2 : 3)
    || !isMemberRunId(incarnation) || !isMemberRunId(launchId)
    || (previousLegId !== null && !isMemberRunId(previousLegId))) {
    throw new Error("Invalid member readiness request");
  }
  return { incarnation, previousLegId, launchId };
}

/** The probe stays on the already qualified TLS host and never falls back to its connector path. */
export function memberQualificationUrl(uplink: string, launch?: MemberLaunchExpectation): URL {
  const url = new URL(uplink);
  if (url.protocol !== "wss:" || url.pathname !== CONNECTOR_UPLINK_PATH
    || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new Error("Invalid member uplink for qualification");
  }
  url.pathname = MEMBER_QUALIFICATION_PATH;
  if (launch !== undefined) {
    const { incarnation, previousLegId, launchId } = launch;
    if (!isMemberRunId(incarnation) || !isMemberRunId(launchId) || (previousLegId !== null && !isMemberRunId(previousLegId))) {
      throw new Error("Invalid member readiness request");
    }
    url.search = new URLSearchParams({
      incarnation, launchId, ...(previousLegId === null ? {} : { previousLegId }),
    }).toString();
  }
  return url;
}
