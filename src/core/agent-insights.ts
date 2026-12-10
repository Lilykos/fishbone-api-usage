// Pure harness trends and model breakdowns. The aggregation itself lives in agent-fold.ts, the one engine both
// this module and agentView derive from; this module only publishes its wire shape.
//
// The figures use agents.ts's semantics. OpenCode, OMP and Pi write down the cost of each message, so their
// recorded cost is used as it stands. Claude and Codex have no recorded cost, so their tokens are priced at the
// API list price; tokens of a model with no list price stay visible as `unpriced` and are left out of `cost`.
// Days are UTC days. A day after `today` never counts, and every range includes today.
import type { AgentKind } from './agent-registry'
import { foldAgentDays, type AgentDays } from './agent-fold'
import type { HarnessInsights } from '../protocol'

export { INSIGHT_PERIODS, PERIOD_TO_INSIGHT } from '../protocol'
export type { HarnessInsights, InsightDay, InsightModel, InsightPeriod, InsightTotals, PeriodInsight } from '../protocol'

/**
 * The trends and model breakdown for one harness's retained days.
 *
 * `today` is the UTC date of `now`; later days are ignored everywhere. `today`, `last7d` and `last30d`
 * include today (7 days are today and the six before it; 30 are today and the twenty-nine before it),
 * `month` runs from the first of the current UTC month through today, and `all` runs from
 * `trackedSince` through today. There is no file or transcript access.
 */
export function harnessInsights(days: AgentDays, kind: AgentKind, now: number): HarnessInsights {
  return foldAgentDays(days, kind, now)
}
