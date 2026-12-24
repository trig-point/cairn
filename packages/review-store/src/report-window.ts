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

export function easternMidnight(day: string): number {
  const standard = Date.parse(`${day}T00:00:00.000Z`) + 5 * 60 * 60 * 1000;
  const daylight = standard - 60 * 60 * 1000;
  return easternDay(daylight) === day ? daylight : standard;
}

/** The start is inside a window and the end is not. */
export type Window = Readonly<{ from: number; to: number }>;

export function reportWindows(date: string, now: number) {
  const day = { from: easternMidnight(date), to: easternMidnight(shiftDay(date, 1)) };
  const over = now >= day.to;
  // A week holds full days only, so an unfinished day is left out of it.
  const today = easternDay(now);
  const end = over ? shiftDay(date, 1) : date < today ? date : today;
  const week = { from: easternMidnight(shiftDay(end, -7)), to: easternMidnight(end) };
  const previousWeek = { from: easternMidnight(shiftDay(end, -14)), to: week.from };
  return { day, over, week, previousWeek };
}
