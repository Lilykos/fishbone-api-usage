// Small shared guards and number helpers for the pure core modules.

/** Money rounding: four decimal places. Observable, so the expression stays exactly this. */
export const round4 = (n: number): number => Math.round(n * 1e4) / 1e4

/** The value itself when it is a plain object, else null. */
export const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null)

/** A non-negative integer from an unknown count; 0 for anything else. */
export const posInt = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
