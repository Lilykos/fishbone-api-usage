// The shared UTC date layer: every date here is 'YYYY-MM-DD' in UTC, and every span is in whole days.

export const DAY_MS = 86_400_000

/** The UTC date of a timestamp. */
export const utcDay = (t: number): string => new Date(t).toISOString().slice(0, 10)

/** The UTC date `n` days before `now`; a negative offset goes forward. */
export const daysAgo = (now: number, n: number): string => utcDay(now - n * DAY_MS)

/** The date `n` days after `day` (string form); a negative offset goes back. */
export const addDays = (day: string, n: number): string =>
  new Date(Date.parse(day + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10)

/** The first day of `day`'s UTC month. */
export const monthStart = (day: string): string => day.slice(0, 8) + '01'

/** How many days `day`'s UTC month has. */
export const daysInMonth = (day: string): number =>
  new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).getUTCDate()

/** Every UTC day from `from` to `to`, both ends included; empty when `from` is after `to`. */
export function dayRange(from: string, to: string): string[] {
  const out: string[] = []
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d)
  return out
}
