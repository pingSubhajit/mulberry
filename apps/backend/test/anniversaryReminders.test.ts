import { newDb } from "pg-mem"
import type { Messaging } from "firebase-admin/messaging"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { runMigrations, type Database } from "../src/infra/db/database.js"
import { FirebaseAdminPushSender } from "../src/infra/push/sender.js"
import type { MulberryPushMessage } from "../src/infra/push/types.js"
import { sendDueAnniversaryReminders } from "../src/modules/shareFrames/anniversaryReminders.js"
import { anniversaryInYear, currentOrNextAnniversary, localCalendarDate } from "../src/modules/shareFrames/occasions.js"

type ReminderInput = { userId: string; pairSessionId: string; years: number; partnerDisplayName: string | null }
type Outcome = "sent" | "no-phones" | "failed"

describe("anniversary dates", () => {
  it("falls on 28 February in other years for a 29 February start", () => {
    expect(anniversaryInYear("2024-02-29", 2027)).toBe("2027-02-28")
    expect(anniversaryInYear("2024-02-29", 2028)).toBe("2028-02-29")
  })

  it("picks the window containing today or the next one, from the first anniversary on", () => {
    // The window opens the day before, so on 31 December it's already next year's.
    expect(currentOrNextAnniversary("2020-01-01", "2026-12-31")).toEqual(
      { date: "2027-01-01", years: 7, availableFrom: "2026-12-31", availableUntil: "2027-01-03" })
    expect(currentOrNextAnniversary("2020-01-01", "2026-01-03").date).toBe("2026-01-01")
    expect(currentOrNextAnniversary("2020-01-01", "2026-01-04").date).toBe("2027-01-01")
    expect(currentOrNextAnniversary("2026-12-16", "2026-12-16")).toMatchObject({ date: "2027-12-16", years: 1 })
  })

  it("reads today in the person's own zone, and in UTC for an unknown one", () => {
    const now = new Date("2026-12-16T20:00:00Z")
    expect(localCalendarDate(now, "Asia/Kolkata")).toBe("2026-12-17")
    expect(localCalendarDate(now, "America/New_York")).toBe("2026-12-16")
    expect(localCalendarDate(now, "Not/AZone")).toBe("2026-12-16")
    expect(localCalendarDate(now, null)).toBe("2026-12-16")
  })
})

describe("anniversary reminders", () => {
  let db: Database
  let outcome: Outcome
  let sent: ReminderInput[]
  const sender = {
    sendAnniversaryReminder: async (input: ReminderInput): Promise<Outcome> => {
      sent.push(input)
      return outcome
    },
  }

  beforeEach(async () => {
    const memory = newDb({ noAstCoverageCheck: true })
    const { Pool } = memory.adapters.createPg()
    const pool = new Pool()
    await runMigrations(pool)
    db = {
      query: async <T>(sql: string, values?: unknown[]) => pool.query(sql, values) as Promise<{ rows: T[] }>,
      transaction: async (fn) => fn(db),
      end: async () => pool.end(),
    }
    outcome = "sent"
    sent = []
    for (const [id, zone] of [["user-1", "Asia/Kolkata"], ["user-2", "America/New_York"]]) {
      await db.query("INSERT INTO users (id, google_subject, email, time_zone) VALUES ($1, $1, $2, $3)", [id, `${id}@example.com`, zone])
    }
    await db.query("INSERT INTO pair_sessions (id, user_one_id, user_two_id) VALUES ('pair-1', 'user-1', 'user-2')")
    await db.query(`
      INSERT INTO user_profiles (user_id, display_name, partner_display_name, anniversary_date)
      VALUES ('user-1', 'Mira', 'Aarav', '2023-12-16'), ('user-2', 'Aarav', 'Mira', '2023-12-16')
    `)
    await publishAnniversaryFrame()
  })
  afterEach(async () => { await db.end() })

  async function publishAnniversaryFrame(published = true) {
    await db.query(`
      INSERT INTO share_frames (
        frame_key, frame_version, title, original_path, full_path, thumbnail_path, width, height, layout, published_at, occasion
      ) VALUES ('anniversary', 1, 'Anniversary', 'o', 'f', 't', 1080, 1920, '{}'::jsonb, $1::timestamptz, 'anniversary')
      ON CONFLICT (frame_key, frame_version) DO UPDATE SET published_at = EXCLUDED.published_at
    `, [published ? new Date().toISOString() : null])
  }

  it("wishes each partner once, from 10:00 in their own zone", async () => {
    // 09:30 in Kolkata, still the 15th in New York.
    expect(await sendDueAnniversaryReminders(db, sender, new Date("2026-12-16T04:00:00Z"))).toBe(0)
    // 10:30 in Kolkata.
    expect(await sendDueAnniversaryReminders(db, sender, new Date("2026-12-16T05:00:00Z"))).toBe(1)
    expect(sent).toEqual([{ userId: "user-1", pairSessionId: "pair-1", years: 3, partnerDisplayName: "Aarav" }])
    expect(await sendDueAnniversaryReminders(db, sender, new Date("2026-12-16T07:00:00Z"))).toBe(0)
    // 10:30 in New York.
    expect(await sendDueAnniversaryReminders(db, sender, new Date("2026-12-16T15:30:00Z"))).toBe(1)
    expect(sent.map((input) => input.userId)).toEqual(["user-1", "user-2"])
  })

  it("stays quiet late at night, before the first anniversary, unpaired, or with no frame published", async () => {
    await db.query("UPDATE users SET time_zone = 'Asia/Kolkata'")
    // 23:00 in Kolkata.
    expect(await sendDueAnniversaryReminders(db, sender, new Date("2026-12-16T17:30:00Z"))).toBe(0)
    await db.query("UPDATE user_profiles SET anniversary_date = '2026-12-16'")
    expect(await sendDueAnniversaryReminders(db, sender, new Date("2026-12-16T05:00:00Z"))).toBe(0)
    await db.query("UPDATE user_profiles SET anniversary_date = '2023-12-16'")
    await publishAnniversaryFrame(false)
    expect(await sendDueAnniversaryReminders(db, sender, new Date("2026-12-16T05:00:00Z"))).toBe(0)
    await publishAnniversaryFrame()
    await db.query("DELETE FROM pair_sessions")
    expect(await sendDueAnniversaryReminders(db, sender, new Date("2026-12-16T05:00:00Z"))).toBe(0)
    expect(sent).toEqual([])
  })

  it("retries a failed send but not someone with no phone", async () => {
    outcome = "failed"
    await sendDueAnniversaryReminders(db, sender, new Date("2026-12-16T05:00:00Z"))
    outcome = "sent"
    expect(await sendDueAnniversaryReminders(db, sender, new Date("2026-12-16T05:15:00Z"))).toBe(1)

    outcome = "no-phones"
    await sendDueAnniversaryReminders(db, sender, new Date("2026-12-16T15:30:00Z"))
    outcome = "sent"
    expect(await sendDueAnniversaryReminders(db, sender, new Date("2026-12-16T15:45:00Z"))).toBe(0)
    expect(sent.map((input) => input.userId)).toEqual(["user-1", "user-1", "user-2"])
  })

  it("reminds a 29 February couple on the 28th in other years", async () => {
    await db.query("UPDATE user_profiles SET anniversary_date = '2024-02-29'")
    expect(await sendDueAnniversaryReminders(db, sender, new Date("2027-02-28T05:00:00Z"))).toBe(1)
    expect(sent[0]).toMatchObject({ userId: "user-1", years: 3 })
  })
})

describe("anniversary reminder push", () => {
  const message = (partnerDisplayName: string, years = "3"): MulberryPushMessage => ({
    tokens: ["phone"],
    data: { type: "ANNIVERSARY_REMINDER", pairSessionId: "pair-1", years, partnerDisplayName },
    android: { priority: "high", collapseKey: "anniversary-reminder-pair-1-user-1", ttlMs: 60_000 },
  })

  it("shows the same banner on iPhones and as a system notification on Android", async () => {
    const send = vi.fn().mockResolvedValue({ responses: [{ success: true }] })
    await new FirebaseAdminPushSender({ sendEachForMulticast: send } as unknown as Messaging).send(message("Aarav"))
    const payload = send.mock.calls[0][0]
    const alert = { title: "Happy anniversary", body: "3 years with Aarav today. Share your lock screen in the anniversary frame." }
    expect(payload.apns.payload.aps).toEqual({ alert, threadId: "mulberry-anniversary", "interruption-level": "active" })
    expect(payload.android.notification).toEqual({
      ...alert, channelId: "draw_reminders", icon: "brand_iconmark_white", tag: "anniversary-reminder-pair-1-user-1",
    })
  })

  it("says 1 year, and together when the partner's name is unknown", async () => {
    const send = vi.fn().mockResolvedValue({ responses: [{ success: true }] })
    await new FirebaseAdminPushSender({ sendEachForMulticast: send } as unknown as Messaging).send(message("Your partner", "1"))
    expect(send.mock.calls[0][0].apns.payload.aps.alert.body).toBe("1 year together today. Share your lock screen in the anniversary frame.")
  })
})
