/** The review report's calendar: every report day is an Eastern day. */
export const reportTimeZone = "America/New_York";

const easternDate = new Intl.DateTimeFormat("en-CA", { timeZone: reportTimeZone, year: "numeric", month: "2-digit", day: "2-digit" });

export function easternDay(instant: number): string {
  return easternDate.format(instant);
}

export function shiftDay(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
