/** Calendar dates are "YYYY-MM-DD" strings, always meaning a day in Africa/Lagos. */
export type LocalDate = string;

const ZONE = "Africa/Lagos";
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];
const NUMBER_WORDS = [
  "zero", "one", "two", "three", "four", "five", "six",
  "seven", "eight", "nine", "ten", "eleven", "twelve",
];

export function lagosClock(now: Date): { date: LocalDate; hour: number; minute: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

export const toUtc = (date: LocalDate): Date => new Date(`${date}T00:00:00Z`);
export const fromUtc = (date: Date): LocalDate => date.toISOString().slice(0, 10);

export function addDays(date: LocalDate, days: number): LocalDate {
  const d = toUtc(date);
  d.setUTCDate(d.getUTCDate() + days);
  return fromUtc(d);
}

/** "Friday 1 January 2027" */
export function speakDate(date: LocalDate): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  })
    .format(toUtc(date))
    .replace(",", "");
}

function validDate(year: number, month: number, day: number): LocalDate | null {
  const d = new Date(Date.UTC(year, month, day));
  return d.getUTCMonth() === month && d.getUTCDate() === day ? fromUtc(d) : null;
}

/** The next date with this day of month (and month, if given) that is not in the past. */
function upcoming(today: LocalDate, day: number, month?: number): LocalDate | null {
  const year = Number(today.slice(0, 4));
  const thisMonth = Number(today.slice(5, 7)) - 1;
  const candidates =
    month === undefined
      ? [validDate(year, thisMonth, day), validDate(year, thisMonth + 1, day), validDate(year, thisMonth + 2, day)]
      : [validDate(year, month, day), validDate(year + 1, month, day)];
  return candidates.find((c): c is LocalDate => c !== null && c >= today) ?? null;
}

/**
 * Turns the caller's own words ("Friday", "next tomorrow") into a date.
 * Returns null if the phrase is not understood or is in the past.
 */
export function resolveDate(phrase: string, now: Date): LocalDate | null {
  const today = lagosClock(now).date;
  const text = phrase
    .toLowerCase()
    .replace(/[.,!?]/g, " ")
    .replace(/(\d+)(st|nd|rd|th)\b/g, "$1")
    .replace(/\b(on|by|the|of|this|coming|next week on)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [y, m, d] = text.split("-").map(Number) as [number, number, number];
    const date = validDate(y, m - 1, d);
    return date && date >= today ? date : null;
  }
  if (text === "today") return today;
  if (text === "tomorrow") return addDays(today, 1);
  if (text === "next tomorrow" || text === "day after tomorrow") return addDays(today, 2);
  if (text === "next week") return addDays(today, 7);
  if (text === "month end" || text === "end month" || text === "end month end") {
    const [y, m] = today.split("-").map(Number) as [number, number];
    return fromUtc(new Date(Date.UTC(y, m, 0)));
  }

  const weekday = WEEKDAYS.indexOf(text.replace(/^next /, ""));
  if (weekday >= 0) {
    // Always after today: "Friday" said on a Friday means a week from now.
    const ahead = (weekday - toUtc(today).getUTCDay() + 7) % 7 || 7;
    return addDays(today, ahead);
  }

  const relative = text.match(/^(?:in )?(\d+|[a-z]+) (day|week)s?(?: time)?$/);
  if (relative) {
    const [, raw, unit] = relative;
    const count = raw === "a" ? 1 : /^\d+$/.test(raw!) ? Number(raw) : NUMBER_WORDS.indexOf(raw!);
    if (count > 0 && count <= 365) return addDays(today, unit === "week" ? count * 7 : count);
    return null;
  }

  const month = MONTHS.findIndex((m) => text.split(" ").includes(m));
  const day = text.match(/\b(\d{1,2})\b/)?.[1];
  if (day && month >= 0 && /^(\d{1,2} [a-z]+|[a-z]+ \d{1,2})$/.test(text)) {
    return upcoming(today, Number(day), month);
  }
  if (day && text === day) return upcoming(today, Number(day));

  return null;
}
