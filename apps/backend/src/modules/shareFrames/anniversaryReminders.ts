import type { Database } from "../../infra/db/database.js"
import type { PushDispatchService } from "../../infra/push/dispatchService.js"
import { isUniqueViolation } from "../_shared/dbErrors.js"
import { calendarDate } from "./rows.js"
import { addDays, anniversaryInYear, localCalendarDate, localHour } from "./occasions.js"

/** Reminders go out from 10:00 to 21:59 in each person's own time zone. */
export const ANNIVERSARY_REMINDER_FIRST_HOUR = 10
export const ANNIVERSARY_REMINDER_LAST_HOUR = 21

const DEFAULT_INTERVAL_MS = 15 * 60 * 1000

export interface AnniversaryReminderOptions {
  intervalMs?: number
}

type ReminderSender = Pick<PushDispatchService, "sendAnniversaryReminder">

interface CandidateRow {
  user_id: string
  anniversary_date: string | Date
  partner_display_name: string | null
  time_zone: string | null
  pair_session_id: string
}

/** Month and day pairs, so the query can find anniversaries without date functions pg-mem lacks. */
function candidateMonthDays(now: Date): { month: number; day: number }[] {
  const utcToday = localCalendarDate(now, "UTC")
  // Every time zone's today is within a day of UTC's.
  const days = [addDays(utcToday, -1), utcToday, addDays(utcToday, 1)]
  const monthDays = days.map((date) => ({ month: Number(date.slice(5, 7)), day: Number(date.slice(8, 10)) }))
  // In other years, a 29 February anniversary falls on the 28th.
  if (monthDays.some(({ month, day }) => month === 2 && day === 28)) monthDays.push({ month: 2, day: 29 })
  return monthDays
}

/**
 * Wishes everyone whose anniversary it is in their own time zone a happy anniversary, once per
 * anniversary, from their first anniversary on. Only while an anniversary frame is published,
 * since the reminder points to it. Returns how many were sent.
 */
export async function sendDueAnniversaryReminders(
  db: Pick<Database, "query">,
  sender: ReminderSender,
  now: Date = new Date(),
): Promise<number> {
  const frames = await db.query<{ frame_key: string }>(
    "SELECT frame_key FROM share_frames WHERE occasion = 'anniversary' AND published_at IS NOT NULL LIMIT 1",
  )
  if (frames.rows.length === 0) return 0

  const monthDays = candidateMonthDays(now)
  const values: number[] = []
  const matches = monthDays.map(({ month, day }) => {
    values.push(month, day)
    return `(EXTRACT(MONTH FROM p.anniversary_date) = $${values.length - 1} AND EXTRACT(DAY FROM p.anniversary_date) = $${values.length})`
  })
  const candidates = await db.query<CandidateRow>(
    `
    SELECT p.user_id, p.anniversary_date, p.partner_display_name, u.time_zone, s.id AS pair_session_id
    FROM user_profiles p
    JOIN users u ON u.id = p.user_id
    JOIN pair_sessions s ON s.user_one_id = p.user_id OR s.user_two_id = p.user_id
    WHERE p.anniversary_date IS NOT NULL AND (${matches.join(" OR ")})
    `,
    values,
  )

  let sent = 0
  for (const candidate of candidates.rows) {
    const startDate = calendarDate(candidate.anniversary_date)
    if (!startDate) continue
    const today = localCalendarDate(now, candidate.time_zone)
    const year = Number(today.slice(0, 4))
    const years = year - Number(startDate.slice(0, 4))
    if (years < 1 || anniversaryInYear(startDate, year) !== today) continue
    const hour = localHour(now, candidate.time_zone)
    if (hour < ANNIVERSARY_REMINDER_FIRST_HOUR || hour > ANNIVERSARY_REMINDER_LAST_HOUR) continue

    // Claiming the day first keeps a second server, or the next pass, from sending it again.
    try {
      await db.query(
        "INSERT INTO anniversary_reminders (user_id, anniversary_on, pair_session_id) VALUES ($1, $2::date, $3)",
        [candidate.user_id, today, candidate.pair_session_id],
      )
    } catch (error) {
      if (isUniqueViolation(error)) continue
      throw error
    }

    const outcome = await sender.sendAnniversaryReminder({
      userId: candidate.user_id,
      pairSessionId: candidate.pair_session_id,
      years,
      partnerDisplayName: candidate.partner_display_name,
    })
    if (outcome === "sent") {
      sent += 1
    } else if (outcome === "failed") {
      // Try again on the next pass, while it's still their anniversary. Someone with no phone
      // keeps the claim: there's nothing to retry.
      await db.query("DELETE FROM anniversary_reminders WHERE user_id = $1 AND anniversary_on = $2::date", [candidate.user_id, today])
    }
  }
  return sent
}

/**
 * Runs `sendDueAnniversaryReminders` every 15 minutes, from 15 minutes after start, so starting
 * the server adds no database work of its own.
 */
export class AnniversaryReminderScheduler {
  private timer: ReturnType<typeof setInterval> | null = null
  private inFlight: Promise<void> | null = null

  constructor(
    private readonly db: Pick<Database, "query">,
    private readonly sender: ReminderSender,
    private readonly options: AnniversaryReminderOptions = {},
  ) {}

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.runOnce(), this.options.intervalMs ?? DEFAULT_INTERVAL_MS)
    this.timer.unref()
  }

  /** Stops the timer and waits for a pass under way, so it doesn't outlive the database. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.inFlight
  }

  runOnce(): Promise<void> {
    this.inFlight ??= this.run().finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  private async run(): Promise<void> {
    try {
      const sent = await sendDueAnniversaryReminders(this.db, this.sender)
      if (sent > 0) console.info("[anniversary] reminders sent", { count: sent })
    } catch (error) {
      console.error("[anniversary] reminder pass failed", { error: error instanceof Error ? error.message : String(error) })
    }
  }
}
