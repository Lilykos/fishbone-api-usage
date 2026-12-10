// The one roster of coding agents, in the order their tabs are shown. Pure data: no node or orca imports.
//
// This file owns identity and classification only: the id, display and tab names, the CSS class, how the
// agent's cost is known (priced from the price list, reported by the agent itself, or tokens only), where its
// limits come from, where its sessions live, and whether its old days are pruned. Adding a kind here is what
// makes every derived list (kinds, names, reported agents, settings keys, roots, scan dispatch) follow.
//
// What must stay manual, per agent, because the registry cannot express it:
//   - the transcript/database parsers (parseClaude, parsePi, codexStep, opencodeEvent, antigravityStep);
//   - agentRoots()'s environment-variable and default-folder logic (src/node/agent-scan.ts);
//   - the limits fetchers (src/node/claude-limits.ts, src/node/opencode-login.ts, OpenCode Go);
//   - icons and CSS;
//   - the manifest and panel prose (orca-plugin.json, panel/index.html).

export const AGENTS = [
  { id: 'claude', name: 'Claude Code', tab: 'Claude', cls: 'cl', kind: 'priced', limits: 'anthropic', source: 'jsonl', pruneDays: true },
  { id: 'codex', name: 'Codex', tab: 'Codex', cls: 'cx', kind: 'priced', limits: 'in-stream', source: 'jsonl', pruneDays: true },
  { id: 'opencode', name: 'OpenCode', tab: 'OpenCode', cls: 'oc', kind: 'reported', limits: 'go', source: 'sqlite-db', pruneDays: false },
  { id: 'omp', name: 'OMP', tab: 'OMP', cls: 'om', kind: 'reported', limits: 'none', source: 'jsonl', pruneDays: false },
  { id: 'pi', name: 'Pi', tab: 'Pi', cls: 'pi', kind: 'reported', limits: 'none', source: 'jsonl', pruneDays: false },
  { id: 'antigravity', name: 'Antigravity', tab: 'Antigravity', cls: 'agy', kind: 'tokens-only', limits: 'none', source: 'sqlite-per-conversation', pruneDays: true },
] as const

export type AgentEntry = (typeof AGENTS)[number]
/** The kind is derived from the array, so the union and the array can never diverge. */
export type AgentKind = AgentEntry['id']
export type AgentSource = AgentEntry['source']
/** The settings key that turns one agent on: `claudeUsage`, and so on. */
export type AgentSettingKey = `${AgentKind}Usage`

/** Every kind in canonical order. */
export const AGENT_KINDS: readonly AgentKind[] = AGENTS.map((a) => a.id)
/** Agents that write the cost of each message themselves, so no price list is needed for them. */
export const REPORTED: readonly AgentKind[] = AGENTS.filter((a) => a.kind === 'reported').map((a) => a.id)
/** The name the panel shows for each kind. */
export const NAMES: Record<AgentKind, string> = Object.fromEntries(AGENTS.map((a) => [a.id, a.name])) as Record<AgentKind, string>
/** The kinds whose old day buckets are pruned. */
export const PRUNED_KINDS: readonly AgentKind[] = AGENTS.filter((a) => a.pruneDays).map((a) => a.id)
