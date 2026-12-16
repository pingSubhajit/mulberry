import { COUNTRY_NAMES, TIME_ZONE_COUNTRIES } from "./timeZoneCountries.js"

/** A country a frame can be limited to, with its name for the admin. */
export interface ShareFrameCountry {
  code: string
  name: string
}

export function isKnownCountry(code: string): boolean {
  return Object.hasOwn(COUNTRY_NAMES, code)
}

/** Every country, by name, for the admin's picker. */
export function shareFrameCountries(): ShareFrameCountry[] {
  return Object.entries(COUNTRY_NAMES)
    .map(([code, name]) => ({ code, name }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** The country an IANA time zone belongs to, or null for UTC, unknown or missing zones. */
export function countryOfTimeZone(timeZone: string | null | undefined): string | null {
  if (!timeZone) return null
  return Object.hasOwn(TIME_ZONE_COUNTRIES, timeZone) ? TIME_ZONE_COUNTRIES[timeZone] : null
}

/**
 * Whether a frame limited to `regions` goes to a couple in `countries`, the countries either
 * partner is in. A frame with no regions goes to everyone; one with regions only to couples
 * where at least one partner is in one of them.
 */
export function frameReachesCountries(regions: readonly string[] | null, countries: ReadonlySet<string>): boolean {
  if (!regions || regions.length === 0) return true
  return regions.some((region) => countries.has(region))
}
