/**
 * Frames tied to an occasion in a couple's own life rather than to calendar dates. The catalog
 * gives such a frame the couple's own window, so apps that only understand date windows show it
 * on the right days without knowing about occasions.
 */
export const ShareFrameOccasions = ["anniversary"] as const
export type ShareFrameOccasion = (typeof ShareFrameOccasions)[number]

export function isShareFrameOccasion(value: string): value is ShareFrameOccasion {
  return (ShareFrameOccasions as readonly string[]).includes(value)
}

/** The anniversary frame shows from the day before the anniversary until two days after it. */
export const ANNIVERSARY_DAYS_BEFORE = 1
export const ANNIVERSARY_DAYS_AFTER = 2

/** One year of an anniversary: its date that year, how many years it marks, and its frame window. */
export interface AnniversaryOccurrence {
  /** `YYYY-MM-DD`. */
  date: string
  years: number
  availableFrom: string
  availableUntil: string
}

function parts(date: string): { year: number; month: number; day: number } {
  const [year, month, day] = date.slice(0, 10).split("-").map(Number)
  return { year, month, day }
}

function format(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
}

/** `date` moved by `days` calendar days. */
export function addDays(date: string, days: number): string {
  const { year, month, day } = parts(date)
  const moved = new Date(Date.UTC(year, month - 1, day + days))
  return format(moved.getUTCFullYear(), moved.getUTCMonth() + 1, moved.getUTCDate())
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function knownZone(timeZone: string | null | undefined): string {
  if (!timeZone) return "UTC"
  try {
    new Intl.DateTimeFormat("en-US", { timeZone })
    return timeZone
  } catch {
    return "UTC"
  }
}

/** The calendar date `now` falls on in `timeZone`, or in UTC when the zone is missing or unknown. */
export function localCalendarDate(now: Date, timeZone: string | null | undefined): string {
  const zone = knownZone(timeZone)
  const values = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(now)
  const read = (type: Intl.DateTimeFormatPartTypes) => Number(values.find((part) => part.type === type)?.value)
  return format(read("year"), read("month"), read("day"))
}

/** The hour of the day `now` falls on in `timeZone`, or in UTC when the zone is missing or unknown. */
export function localHour(now: Date, timeZone: string | null | undefined): number {
  const zone = knownZone(timeZone)
  const hour = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "2-digit", hourCycle: "h23" })
    .formatToParts(now)
    .find((part) => part.type === "hour")?.value
  return Number(hour)
}

/** The anniversary of `startDate` in `year`. A 29 February start falls on 28 February in other years. */
export function anniversaryInYear(startDate: string, year: number): string {
  const { month, day } = parts(startDate)
  if (month === 2 && day === 29 && !isLeapYear(year)) return format(year, 2, 28)
  return format(year, month, day)
}

/**
 * The anniversary whose frame window contains `today` or comes next, counting only the first
 * anniversary on. `today` and `startDate` are `YYYY-MM-DD`.
 */
export function currentOrNextAnniversary(startDate: string, today: string): AnniversaryOccurrence {
  const startYear = parts(startDate).year
  const todayYear = parts(today).year
  for (let year = Math.max(startYear + 1, todayYear - 1); ; year += 1) {
    const date = anniversaryInYear(startDate, year)
    const availableUntil = addDays(date, ANNIVERSARY_DAYS_AFTER)
    if (availableUntil >= today) {
      return { date, years: year - startYear, availableFrom: addDays(date, -ANNIVERSARY_DAYS_BEFORE), availableUntil }
    }
  }
}
