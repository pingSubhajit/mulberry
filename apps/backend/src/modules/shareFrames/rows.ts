import type { Database } from "../../infra/db/database.js"
import type { ShareFrameLayout } from "./layout.js"
import { isShareFrameOccasion, type ShareFrameOccasion } from "./occasions.js"

/** A `share_frames` row, with its dates as `YYYY-MM-DD` strings (see `normalizeShareFrameRow`). */
export interface ShareFrameRow {
  frame_key: string
  frame_version: number
  title: string
  sort_order: number
  available_from: string | null
  available_until: string | null
  /** Set for a frame shown on a couple's own date instead of between fixed dates. */
  occasion: ShareFrameOccasion | null
  /** ISO country codes the frame is limited to; null for everywhere. */
  regions: string[] | null
  original_path: string
  full_path: string
  thumbnail_path: string
  width: number
  height: number
  layout: ShareFrameLayout
  published_at: string | null
  content_locked: boolean
  created_at: string
  updated_at: string
}

type RawShareFrameRow = Omit<ShareFrameRow, "available_from" | "available_until" | "occasion" | "regions"> & {
  available_from: string | Date | null
  available_until: string | Date | null
  /** Missing from history snapshots taken before occasions existed. */
  occasion?: string | null
  /** JSONB: a parsed array, or its text; missing from snapshots taken before regions existed. */
  regions?: unknown
}

function regionList(value: unknown): string[] | null {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value
  if (!Array.isArray(parsed)) return null
  const codes = parsed.filter((code): code is string => typeof code === "string")
  return codes.length ? codes : null
}

/**
 * node-postgres reads a DATE as local midnight and pg-mem as UTC midnight. Either way the
 * calendar date is what was stored, so history snapshots and API responses carry plain strings.
 */
export function calendarDate(value: string | Date | null): string | null {
  if (value === null) return null
  if (typeof value === "string") return value.slice(0, 10)
  const utcMidnight = value.getUTCHours() === 0 && value.getUTCMinutes() === 0 && value.getUTCSeconds() === 0
  const [year, month, day] = utcMidnight
    ? [value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate()]
    : [value.getFullYear(), value.getMonth() + 1, value.getDate()]
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
}

export function normalizeShareFrameRow(row: RawShareFrameRow): ShareFrameRow {
  return {
    ...row,
    frame_version: Number(row.frame_version),
    sort_order: Number(row.sort_order),
    width: Number(row.width),
    height: Number(row.height),
    content_locked: Boolean(row.content_locked),
    available_from: calendarDate(row.available_from),
    available_until: calendarDate(row.available_until),
    occasion: row.occasion && isShareFrameOccasion(row.occasion) ? row.occasion : null,
    regions: regionList(row.regions),
  }
}

/** Reads one version for a history snapshot, locking its row when it exists. */
export async function shareFrameSnapshot(
  db: Pick<Database, "query">,
  key: string,
  version: number,
  forUpdate = false,
): Promise<ShareFrameRow | null> {
  const rows = await db.query<RawShareFrameRow>(
    `SELECT * FROM share_frames WHERE frame_key = $1 AND frame_version = $2${forUpdate ? " FOR UPDATE" : ""}`,
    [key, version],
  )
  const row = rows.rows[0]
  return row ? normalizeShareFrameRow(row) : null
}
