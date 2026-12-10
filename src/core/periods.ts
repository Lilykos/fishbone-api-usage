// The shared period vocabulary and window arithmetic: a leaf module importing only the date layer,
// so protocol.ts and the core builders can all depend on it in one direction.
// (Moved out of protocol.ts in T19 to break the protocol <-> core cycle; protocol re-exports these names.)
import { addDays, monthStart } from './dates'

/** The spans every source can be asked about, in display order: today, the last 7 or 30 days (today included), this UTC month, or everything on record. */
export const PERIODS = ['today', '7d', '30d', 'month', 'all'] as const
export type Period = (typeof PERIODS)[number]

/**
 * The first UTC day a period covers, today included: 7d is today and the 6 days before it, 30d today and the
 * 29 before, month from the 1st, today itself for today. `all` has no fixed start, so each caller says what it
 * means there through `allFrom`: insights start at trackedSince, DeepSeek at its first retained day; the report
 * passes nothing, because its `all` is a lifetime lower bound rather than a window. Do not flatten those policies.
 */
export function periodStart(period: Period, today: string, allFrom?: string): string | null {
  if (period === 'today') return today
  if (period === '7d') return addDays(today, -6)
  if (period === '30d') return addDays(today, -29)
  if (period === 'month') return monthStart(today)
  return allFrom ?? null
}

/** Length in days of a rolling period, for comparing it with the one before; null when it has none (today, month, all). */
export const rollingDays = (period: Period): number | null => (period === '7d' ? 7 : period === '30d' ? 30 : null)
