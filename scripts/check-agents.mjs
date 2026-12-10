#!/usr/bin/env node
// Sync-check: every hand-copied agent roster and period list must match the canonical ones.
// Canonical agent ids come from src/core/agent-registry.ts (AGENTS, in tab order); canonical periods
// from src/core/periods.ts (PERIODS; moved out of protocol.ts in T19). Dependency-free regex extraction over bounded regions, like
// check-panel.mjs. Run from the repo root: node scripts/check-agents.mjs [repo-root]
// Exit 0 prints one ok line per check; exit 1 lists every divergence found.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(process.argv[2] ?? process.cwd())
const failures = []
const fail = (m) => failures.push(m)
const ok = (m) => console.log(`ok ${m}`)

function read(rel) {
  const p = join(root, rel)
  if (!existsSync(p)) {
    fail(`${rel}: file not found under ${root} — run from the repo root or pass the repo root as argv[2]`)
    return null
  }
  return readFileSync(p, 'utf8')
}

// Substring between two markers (endMarker searched after startMarker), or null when either is absent.
function region(text, startMarker, endMarker) {
  const s = text.indexOf(startMarker)
  if (s < 0) return null
  const e = text.indexOf(endMarker, s)
  return e < 0 ? null : text.slice(s, e + endMarker.length)
}

const idsIn = (text, re) => [...text.matchAll(re)].map((m) => m[1])
const setDiff = (got, want) => ({
  missing: want.filter((x) => !got.includes(x)),
  extra: got.filter((x) => !want.includes(x)),
})
const sameSet = (a, b) => {
  const d = setDiff(a, b)
  return !d.missing.length && !d.extra.length
}
const sameOrder = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
const show = (xs) => (xs.length ? xs.join(', ') : '(none)')

// ---- canonical roster: src/core/agent-registry.ts, between `export const AGENTS` and `] as const` ----
const registrySrc = read('src/core/agent-registry.ts')
const rosterRegion = registrySrc && region(registrySrc, 'export const AGENTS', '] as const')
const canonical = rosterRegion ? idsIn(rosterRegion, /id:\s*'([^']+)'/g) : []
if (!canonical.length) {
  fail(`src/core/agent-registry.ts: could not parse AGENTS ids between "export const AGENTS" and "] as const" — the anchor moved; update scripts/check-agents.mjs`)
  console.log(failures.map((f) => `FAIL ${f}`).join('\n'))
  process.exit(1)
}
const wantUsageKeys = canonical.map((id) => `${id}Usage`)

// ---- 1. manifest: *Usage settings keys == registry ids + Usage (set-compare: manifest order differs) ----
{
  const src = read('orca-plugin.json')
  if (src) {
    let keys = []
    try {
      const manifest = JSON.parse(src)
      keys = (manifest.contributes?.settings ?? []).map((s) => s.key).filter((k) => typeof k === 'string' && k.endsWith('Usage'))
    } catch (e) {
      fail(`orca-plugin.json: invalid JSON (${e.message}) — fix the manifest so it parses`)
    }
    if (keys.length || failures.length === 0) {
      const d = setDiff(keys, wantUsageKeys)
      if (d.missing.length || d.extra.length) {
        fail(`manifest: orca-plugin.json contributes.settings *Usage keys differ from src/core/agent-registry.ts AGENTS ids — missing: ${show(d.missing)}; extra: ${show(d.extra)}. Add/remove the matching "Show ..." boolean in orca-plugin.json (order is free; the check is set-based)`)
      } else ok(`manifest: ${keys.length} *Usage keys match the registry`)
    }
  }
}

// ---- 2. panel: AGENTS keys == registry ids; AGENT_IDS derived or equal; LOGOS covers every agent ----
const panel = read('panel/index.html')
if (panel) {
  const problems = []
  const agentsRegion = region(panel, 'const AGENTS = {', '\n};')
  const panelIds = agentsRegion ? idsIn(agentsRegion, /^\s*([A-Za-z_][\w]*)\s*:/gm) : []
  if (!agentsRegion) problems.push('panel AGENTS anchor "const AGENTS = {" … "\\n};" not found — update scripts/check-agents.mjs')
  else if (!sameSet(panelIds, canonical)) {
    const d = setDiff(panelIds, canonical)
    problems.push(`panel AGENTS keys differ from the registry — missing: ${show(d.missing)}; extra: ${show(d.extra)}. Add/remove the agent in panel/index.html AGENTS (near the top of the script)`)
  }
  // AGENT_IDS is derived from AGENTS today; accept either the derivation or an explicit equal list.
  if (/const AGENT_IDS\s*=\s*Object\.keys\(AGENTS\)/.test(panel)) {
    // derived: follows AGENTS, already compared above
  } else {
    const m = panel.match(/const AGENT_IDS\s*=\s*\[([^\]]*)\]/)
    const explicit = m ? idsIn(m[1], /'([^']+)'/g) : null
    if (!explicit) problems.push('panel AGENT_IDS anchor not found (expected "Object.keys(AGENTS)" or an explicit list) — update scripts/check-agents.mjs')
    else if (!sameSet(explicit, canonical)) problems.push(`panel AGENT_IDS differs from the registry — got: ${show(explicit)}. Make it Object.keys(AGENTS) or match the registry ids`)
  }
  const logosRegion = region(panel, 'const LOGOS = {', '\n};')
  const logoKeys = logosRegion ? idsIn(logosRegion, /^\s*([A-Za-z_][\w]*)\s*:/gm) : []
  if (!logosRegion) problems.push('panel LOGOS anchor "const LOGOS = {" … "\\n};" not found — update scripts/check-agents.mjs')
  else {
    const missing = canonical.filter((id) => !logoKeys.includes(id))
    if (missing.length) problems.push(`panel LOGOS has no mark for: ${show(missing)}. Add a path to LOGOS in panel/index.html (account marks openrouter/deepseek may also be present)`)
  }
  if (problems.length) problems.forEach((p) => fail(`panel: ${p}`))
  else ok(`panel: AGENTS/AGENT_IDS match the registry; LOGOS covers all ${canonical.length} agents`)
}

// ---- 3. check-panel: its AGENTS table ids == registry ids ----
{
  const src = read('scripts/check-panel.mjs')
  if (src) {
    const table = region(src, 'const AGENTS = [', '\n]')
    const ids = table ? idsIn(table, /id:\s*'([^']+)'/g) : []
    if (!table) fail(`check-panel: AGENTS table anchor "const AGENTS = [" … "\\n]" not found in scripts/check-panel.mjs — update scripts/check-agents.mjs`)
    else if (!sameSet(ids, canonical)) {
      const d = setDiff(ids, canonical)
      fail(`check-panel: scripts/check-panel.mjs AGENTS table ids differ from the registry — missing: ${show(d.missing)}; extra: ${show(d.extra)}. Add/remove the row in its AGENTS table`)
    } else ok(`check-panel: AGENTS table ids match the registry`)
  }
}

// ---- 4. periods (order-sensitive: selector order is user-visible): periods PERIODS == panel PERIOD_TABLE == expected ----
{
  const EXPECTED = ['today', '7d', '30d', 'month', 'all']
  const problems = []
  const proto = read('src/core/periods.ts')
  const protoRegion = proto && proto.match(/export const PERIODS\s*=\s*\[([^\]]*)\]/)
  const protoIds = protoRegion ? idsIn(protoRegion[1], /'([^']+)'/g) : null
  if (!protoRegion) problems.push('periods PERIODS anchor "export const PERIODS = […]" not found in src/core/periods.ts — update scripts/check-agents.mjs')
  else if (!sameOrder(protoIds, EXPECTED)) problems.push(`periods PERIODS is [${protoIds.join(', ')}], expected [${EXPECTED.join(', ')}] in src/core/periods.ts`)
  if (panel) {
    const table = region(panel, 'const PERIOD_TABLE = [', '\n];')
    const panelIds = table ? idsIn(table, /id:\s*'([^']+)'/g) : null
    if (!table) problems.push('panel PERIOD_TABLE anchor "const PERIOD_TABLE = [" … "\\n];" not found — update scripts/check-agents.mjs')
    else if (!sameOrder(panelIds, EXPECTED)) problems.push(`panel PERIOD_TABLE ids are [${panelIds.join(', ')}], expected [${EXPECTED.join(', ')}] in panel/index.html`)
    else if (protoIds && !sameOrder(panelIds, protoIds)) problems.push(`panel PERIOD_TABLE [${panelIds.join(', ')}] differs in order from periods PERIODS [${protoIds.join(', ')}]`)
  }
  if (problems.length) problems.forEach((p) => fail(`periods: ${p}`))
  else ok(`periods: periods PERIODS and panel PERIOD_TABLE are [${EXPECTED.join(', ')}] in order`)
}

// ---- 5. panel mock: derive *Usage keys from AGENT_IDS, never hand-list them ----
// Anchored on the derived form in makeMock: `for (const id of AGENT_IDS) settings[AGENTS[id].setting] = …`
// and `const presentMock = Object.fromEntries(AGENT_IDS.map(…))`. Any literal settings.<id>Usage assignment,
// bracket assignment, or <id>Usage object key inside makeMock reintroduces the hand-copied list.
if (panel) {
  const start = panel.indexOf('function makeMock()')
  const end = panel.indexOf('window.orca = makeMock()')
  const problems = []
  if (start < 0) problems.push('mock anchor "function makeMock()" not found in panel/index.html — update scripts/check-agents.mjs')
  else {
    const mock = panel.slice(start, end > start ? end : undefined)
    const handListed = new Set()
    for (const m of mock.matchAll(/settings\.(\w*Usage)\s*=/g)) handListed.add(m[1])
    for (const m of mock.matchAll(/settings\[\s*['"](\w*Usage)['"]\s*\]\s*=/g)) handListed.add(m[1])
    for (const id of canonical) if (new RegExp(`\\b${id}Usage\\s*:`).test(mock)) handListed.add(`${id}Usage`)
    if (handListed.size) {
      problems.push(`panel mock hand-lists settings keys (${[...handListed].join(', ')}) instead of deriving them — derive from AGENT_IDS via settings[AGENTS[id].setting] in makeMock`)
    }
    if (!/for\s*\(\s*const\s+id\s+of\s+AGENT_IDS\s*\)\s*settings\[AGENTS\[id\]\.setting\]\s*=/.test(mock)) {
      problems.push('panel mock derivation anchor "for (const id of AGENT_IDS) settings[AGENTS[id].setting] =" not found — the mock no longer derives *Usage keys from AGENT_IDS; restore the derivation or update scripts/check-agents.mjs')
    }
    if (!/const\s+presentMock\s*=\s*Object\.fromEntries\(AGENT_IDS\.map/.test(mock)) {
      problems.push('panel mock presentMock derivation anchor "Object.fromEntries(AGENT_IDS.map(…))" not found — restore the derivation or update scripts/check-agents.mjs')
    }
  }
  if (problems.length) problems.forEach((p) => fail(`mock: ${p}`))
  else ok('mock: panel mock derives *Usage keys and presentMock from AGENT_IDS (no hand-listed keys)')
}

if (failures.length) {
  console.log(failures.map((f) => `FAIL ${f}`).join('\n'))
  console.log(`${failures.length} divergence(s) found`)
  process.exit(1)
}
console.log(`all agent lists in sync (${canonical.length} agents: ${canonical.join(', ')})`)
