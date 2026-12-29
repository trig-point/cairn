/** Formats a time the way the operator reads it: US Eastern, month, day, hour and minute. */
export const easternTime = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

const easternDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });

/** An ISO timestamp's Eastern date as "Nov 26". */
export const formatEasternDate = (timestamp: string): string => easternDay.format(new Date(timestamp));

/** An ISO timestamp as "Dec 5, 6:50 PM ET". */
export function formatEastern(timestamp: string): string {
  return `${easternTime.format(new Date(timestamp))} ET`;
}

const EASTERN = "America/New_York";
const easternClock = new Intl.DateTimeFormat("en-US", { timeZone: EASTERN, hour: "numeric", minute: "2-digit" });
const easternMonthDay = new Intl.DateTimeFormat("en-US", { timeZone: EASTERN, month: "numeric", day: "numeric" });
const easternFullDay = new Intl.DateTimeFormat("en-US", { timeZone: EASTERN, year: "numeric", month: "numeric", day: "numeric" });

/** A time ahead as "3:10 PM ET" on the same Eastern day as now, otherwise with its date as `formatEastern` writes it. */
export function formatEasternUntil(timestamp: string, now: Date = new Date()): string {
  const at = new Date(timestamp);
  return easternFullDay.format(at) === easternFullDay.format(now) ? `${easternClock.format(at)} ET` : formatEastern(timestamp);
}

/** An ISO timestamp as "4:43 PM" on the same Eastern day as now, otherwise as the Eastern date "12/7". */
export function formatEasternSince(timestamp: string, now: Date = new Date()): string {
  const at = new Date(timestamp);
  return easternFullDay.format(at) === easternFullDay.format(now) ? easternClock.format(at) : easternMonthDay.format(at);
}
