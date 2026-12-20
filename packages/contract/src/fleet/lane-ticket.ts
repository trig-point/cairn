// Linear ticket keys accepted by `cairn lane start --ticket`, from any team; the lookahead caps the whole key at 32 characters.
export const LANE_TICKET_PATTERN = "^(?=.{1,32}$)[A-Z][A-Z0-9]*-[0-9]+$";
const laneTicket = new RegExp(LANE_TICKET_PATTERN, "u");

/** Managed relay requests drop unusable tickets. Ordinary relay requests refuse them. */
export function isLaneTicketKey(value: unknown): value is string {
  return typeof value === "string" && laneTicket.test(value);
}
